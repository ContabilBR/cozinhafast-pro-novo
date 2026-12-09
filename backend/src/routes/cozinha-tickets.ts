import { and, eq, gte, inArray, isNull, isNotNull, lt, or, sql } from "drizzle-orm";
import type { FastifyRequest, FastifyReply } from "fastify";
import type { App } from "../index.js";
import * as schema from "../db/schema/schema.js";
import { requireAuth as customRequireAuth, requireTenant, requireRole } from "../utils/auth.js";
import { formatarNumeroPedido } from "../services/numero-pedido.js";
import { ROLES_COZINHA } from "../services/transicao-pedidos.js";

// Estação de impressão da cozinha: um aparelho Android do restaurante consulta o backend, imprime
// os tickets de produção (itens novos) e de CANCELADO, e depois avisa quais já saíram.
// O restaurante vem SEMPRE da sessão, nunca do corpo ou da URL. Ids de outro restaurante são ignorados.

const PAPEIS_TICKETS = [...ROLES_COZINHA, "gerente", "administrador", "admin", "manager"];
// Reservar, confirmar e liberar também são permitidos ao garçom (a consulta de pendentes continua só da cozinha e gestão)
const PAPEIS_RESERVA = [...PAPEIS_TICKETS, "garcom"];
const JANELA_MS = 6 * 60 * 60 * 1000;
const MAX_IDS = 200;
const RESERVA_MS = 60 * 1000;
const MAX_RESERVA = 50;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TEXTO_MOTIVO: Record<string, string> = {
  erro_lancamento: "Erro de lançamento",
  cliente_desistiu: "Cliente desistiu",
  item_em_falta: "Item em falta",
  demora: "Demora no preparo",
  qualidade: "Problema de qualidade",
  cliente_nao_atendeu: "Cliente não atendeu",
  endereco_fora_area: "Endereço fora da área",
  outro: "Outro",
};

function textoDoMotivo(codigo: string): string {
  const conhecido = TEXTO_MOTIVO[codigo];
  if (conhecido) return conhecido;
  const t = codigo.replace(/_/g, " ").trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : "";
}

function motivoLegivel(motivo: string | null, detalhe: string | null): string | null {
  const codigo = (motivo ?? "").trim();
  const det = (detalhe ?? "").trim();
  if (codigo === "outro" && det) return det;
  const texto = codigo ? textoDoMotivo(codigo) : "";
  if (det) return texto ? `${texto}: ${det}` : det;
  return texto || null;
}

type ImpressosBody = {
  itens?: unknown;
  cancelamentos?: unknown;
};

function linhasDe(resultado: any): any[] {
  if (Array.isArray(resultado)) return resultado;
  return resultado?.rows ?? [];
}

// Lista de ids opcional: aceita ausente (vira vazia), recusa o que não for lista de textos em formato de uuid
function lerIds(valor: unknown): string[] | null {
  if (valor === undefined || valor === null) return [];
  if (!Array.isArray(valor)) return null;
  const ids: string[] = [];
  for (const v of valor) {
    if (typeof v !== "string" || !UUID_RE.test(v)) return null;
    ids.push(v.toLowerCase());
  }
  return Array.from(new Set(ids));
}


const RESPOSTA_COMANDAS = {
  type: "object",
  properties: {
    comandas: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          tipo: { type: "string" },
          mesa_numero: { type: ["number", "null"] },
          rotulo: { type: ["string", "null"] },
          garcom_nome: { type: ["string", "null"] },
          numero_comanda: { type: "string" },
          cliente_nome: { type: ["string", "null"] },
          itens_novos: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string", format: "uuid" },
                quantidade: { type: "number" },
                prato_nome: { type: "string" },
                observacao: { type: ["string", "null"] },
                lancado_por_nome: { type: ["string", "null"] },
                created_at: { type: "string", format: "date-time" },
                ticket_alterado: { type: "boolean" },
              },
            },
          },
          cancelamentos: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string", format: "uuid" },
                quantidade: { type: "number" },
                prato_nome: { type: "string" },
                motivo: { type: ["string", "null"] },
                cancelado_por_nome: { type: ["string", "null"] },
              },
            },
          },
        },
      },
    },
  },
};

const UUID_NULO = "00000000-0000-0000-0000-000000000000";

// Monta as comandas com itens novos e cancelamentos. Com `filtro`, só os ids informados entram.
async function listarTickets(
  app: App,
  restauranteId: string,
  filtro?: { novos: string[]; cancelamentos: string[] }
) {
  const desde = new Date(Date.now() - JANELA_MS);
  const soNovos = filtro ? filtro.novos : null;
  const soCancelados = filtro ? filtro.cancelamentos : null;

  // Itens novos: ticket ainda não saiu, ainda na cozinha, criados nas últimas 6 horas
  const novos = await app.db
    .select({
      id: schema.pedidos.id,
      comandaId: schema.pedidos.comandaId,
      quantidade: schema.pedidos.quantidade,
      pratoNome: schema.pratos.nome,
      observacao: schema.pedidos.observacao,
      lancadoPorNome: schema.pedidos.lancadoPorNome,
      createdAt: schema.pedidos.createdAt,
      alterado: schema.pedidos.ticketAlterado,
    })
    .from(schema.pedidos)
    .leftJoin(schema.pratos, eq(schema.pratos.id, schema.pedidos.pratoId))
    .where(
      and(
        eq(schema.pedidos.restauranteId, restauranteId),
        isNull(schema.pedidos.ticketImpressoEm),
        inArray(schema.pedidos.status, ["pendente", "em_preparo"]),
        gte(schema.pedidos.createdAt, desde),
        ...(soNovos ? [inArray(schema.pedidos.id, soNovos.length ? soNovos : [UUID_NULO])] : [])
      )
    )
    .orderBy(schema.pedidos.createdAt);

  // Cancelamentos: a cozinha recebeu o ticket do item e o de CANCELADO ainda não saiu
  const cancelados = await app.db
    .select({
      id: schema.pedidos.id,
      comandaId: schema.pedidos.comandaId,
      quantidade: schema.pedidos.quantidade,
      pratoNome: schema.pratos.nome,
      motivo: schema.pedidos.motivoCancelamento,
      detalhe: schema.pedidos.motivoCancelamentoDetalhe,
      canceladoEm: schema.pedidos.canceladoEm,
      canceladoPorNome: schema.pedidos.canceladoPorNome,
    })
    .from(schema.pedidos)
    .leftJoin(schema.pratos, eq(schema.pratos.id, schema.pedidos.pratoId))
    .where(
      and(
        eq(schema.pedidos.restauranteId, restauranteId),
        eq(schema.pedidos.status, "cancelado"),
        isNotNull(schema.pedidos.ticketImpressoEm),
        isNull(schema.pedidos.ticketCancelamentoImpressoEm),
        gte(schema.pedidos.canceladoEm, desde),
        ...(soCancelados ? [inArray(schema.pedidos.id, soCancelados.length ? soCancelados : [UUID_NULO])] : [])
      )
    )
    .orderBy(schema.pedidos.canceladoEm);

  const comandaIds = Array.from(new Set([...novos.map((p) => p.comandaId), ...cancelados.map((p) => p.comandaId)]));
  if (comandaIds.length === 0) {
    return [];
  }

  const comandas = await app.db
    .select({
      id: schema.comandas.id,
      tipo: schema.comandas.tipo,
      mesaNumero: schema.comandas.mesaNumero,
      rotulo: schema.comandas.rotulo,
      numeroPedido: schema.comandas.numeroPedido,
      garcomId: schema.comandas.garcomId,
      createdAt: schema.comandas.createdAt,
    })
    .from(schema.comandas)
    .where(and(eq(schema.comandas.restauranteId, restauranteId), inArray(schema.comandas.id, comandaIds)));

  // Nome do garçom (mesmo critério da tela da cozinha) e nome do cliente do delivery
  const garcomIds = Array.from(new Set(comandas.map((c) => c.garcomId).filter((g): g is string => !!g)));
  const garcomNomes = new Map<string, string>();
  if (garcomIds.length > 0) {
    const res = linhasDe(
      await (app.db as any).execute(sql`
        SELECT u.id::text AS id, u.nome
        FROM usuarios u
        WHERE u.restaurante_id = ${restauranteId}
          AND u.id::text IN (${sql.join(garcomIds.map((g) => sql`${g}`), sql`, `)})
      `)
    );
    for (const r of res) garcomNomes.set(String(r.id), r.nome);
  }

  const clientes = new Map<string, string>();
  const idsDelivery = comandas.filter((c) => c.tipo === "delivery").map((c) => c.id);
  if (idsDelivery.length > 0) {
    const entregas = await app.db
      .select({ comandaId: schema.entregas.comandaId, clienteNome: schema.entregas.clienteNome, createdAt: schema.entregas.createdAt })
      .from(schema.entregas)
      .where(and(eq(schema.entregas.restauranteId, restauranteId), inArray(schema.entregas.comandaId, idsDelivery)))
      .orderBy(schema.entregas.createdAt);
    // A mais recente de cada comanda vence (a lista vem em ordem crescente)
    for (const e of entregas) clientes.set(e.comandaId, e.clienteNome);
  }

  const resposta = comandas
    .map((c) => {
      const ehDelivery = c.tipo === "delivery";
      return {
        id: c.id,
        tipo: ehDelivery ? "delivery" : "mesa",
        mesa_numero: c.mesaNumero ?? null,
        rotulo: c.rotulo ?? null,
        garcom_nome: c.garcomId ? garcomNomes.get(c.garcomId) ?? null : null,
        // Código do pedido: mesmos 8 últimos caracteres do id que a tela da cozinha mostra
        numero_comanda: formatarNumeroPedido(c.numeroPedido, String(c.id)),
        cliente_nome: ehDelivery ? clientes.get(c.id) ?? null : null,
        _criadaEm: c.createdAt.getTime(),
        itens_novos: novos
          .filter((p) => p.comandaId === c.id)
          .map((p) => ({
            id: p.id,
            quantidade: Number(p.quantidade) || 0,
            prato_nome: p.pratoNome || "Prato",
            observacao: p.observacao || null,
            lancado_por_nome: p.lancadoPorNome || null,
            created_at: p.createdAt.toISOString(),
            ticket_alterado: p.alterado === true,
          })),
        cancelamentos: cancelados
          .filter((p) => p.comandaId === c.id)
          .map((p) => ({
            id: p.id,
            quantidade: Number(p.quantidade) || 0,
            prato_nome: p.pratoNome || "Prato",
            motivo: motivoLegivel(p.motivo ?? null, p.detalhe ?? null),
            cancelado_por_nome: p.canceladoPorNome || null,
          })),
      };
    })
    .filter((c) => c.itens_novos.length > 0 || c.cancelamentos.length > 0)
    .sort((a, b) => a._criadaEm - b._criadaEm)
    .map(({ _criadaEm, ...resto }) => resto);

  return resposta;
}

export function registerCozinhaTicketsRoutes(app: App) {
  // GET /api/cozinha/tickets-pendentes - o que a estação de impressão ainda precisa imprimir
  app.fastify.get(
    "/api/cozinha/tickets-pendentes",
    {
      schema: {
        description: "Tickets de produção e de cancelamento ainda não impressos (cozinheiro, gerente e administrador)",
        tags: ["cozinha"],
        response: {
          200: RESPOSTA_COMANDAS,
          401: { type: "object", properties: { error: { type: "string" } } },
          403: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
          500: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const session = await customRequireAuth(app, request, reply);
      if (!session) return;
      if (!(await requireRole(session, PAPEIS_TICKETS, reply))) return;

      try {
        const restauranteId = requireTenant(session);
        if (!restauranteId) {
          return await reply.code(404).send({ error: "Nenhum restaurante associado" });
        }

        const resposta = await listarTickets(app, restauranteId);
        app.logger.info({ restauranteId, comandas: resposta.length }, "Pending kitchen tickets listed");
        return await reply.code(200).send({ comandas: resposta });
      } catch (error) {
        app.logger.error({ err: error }, "Failed to list pending kitchen tickets");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  // POST /api/cozinha/tickets-impressos - a estação avisa o que já imprimiu
  app.fastify.post(
    "/api/cozinha/tickets-impressos",
    {
      schema: {
        description: "Marca itens e cancelamentos como impressos (cozinheiro, gerente e administrador)",
        tags: ["cozinha"],
        body: {
          type: "object",
          properties: {
            itens: { type: "array", items: { type: "string" } },
            cancelamentos: { type: "array", items: { type: "string" } },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              itens_marcados: { type: "number" },
              cancelamentos_marcados: { type: "number" },
              total_marcados: { type: "number" },
            },
          },
          400: { type: "object", properties: { error: { type: "string" } } },
          401: { type: "object", properties: { error: { type: "string" } } },
          403: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
          500: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (request: FastifyRequest<{ Body: ImpressosBody }>, reply: FastifyReply) => {
      const session = await customRequireAuth(app, request, reply);
      if (!session) return;
      if (!(await requireRole(session, PAPEIS_RESERVA, reply))) return;

      const itens = lerIds(request.body?.itens);
      const cancelamentos = lerIds(request.body?.cancelamentos);
      if (itens === null || cancelamentos === null) {
        return await reply.code(400).send({ error: "Envie listas de ids de itens válidos em 'itens' e 'cancelamentos'." });
      }
      if (itens.length + cancelamentos.length > MAX_IDS) {
        return await reply.code(400).send({ error: `Envie no máximo ${MAX_IDS} ids por vez.` });
      }

      try {
        const restauranteId = requireTenant(session);
        if (!restauranteId) {
          return await reply.code(404).send({ error: "Nenhum restaurante associado" });
        }

        const agora = new Date();
        let itensMarcados = 0;
        let cancelamentosMarcados = 0;

        if (itens.length > 0) {
          const marcados = await app.db
            .update(schema.pedidos)
            .set({ ticketImpressoEm: agora, ticketReservaEm: null, ticketReservaDispositivo: null, ticketAlterado: false })
            .where(
              and(
                eq(schema.pedidos.restauranteId, restauranteId),
                inArray(schema.pedidos.id, itens),
                isNull(schema.pedidos.ticketImpressoEm)
              )
            )
            .returning({ id: schema.pedidos.id });
          itensMarcados = marcados.length;
        }

        if (cancelamentos.length > 0) {
          const marcados = await app.db
            .update(schema.pedidos)
            .set({ ticketCancelamentoImpressoEm: agora, ticketReservaEm: null, ticketReservaDispositivo: null })
            .where(
              and(
                eq(schema.pedidos.restauranteId, restauranteId),
                inArray(schema.pedidos.id, cancelamentos),
                isNull(schema.pedidos.ticketCancelamentoImpressoEm)
              )
            )
            .returning({ id: schema.pedidos.id });
          cancelamentosMarcados = marcados.length;
        }

        app.logger.info({ restauranteId, itensMarcados, cancelamentosMarcados }, "Kitchen tickets marked as printed");
        return await reply.code(200).send({
          itens_marcados: itensMarcados,
          cancelamentos_marcados: cancelamentosMarcados,
          total_marcados: itensMarcados + cancelamentosMarcados,
        });
      } catch (error) {
        app.logger.error({ err: error }, "Failed to mark kitchen tickets as printed");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  // POST /api/cozinha/tickets-reservar - reserva tickets para um único aparelho (nunca o mesmo item para dois)
  app.fastify.post(
    "/api/cozinha/tickets-reservar",
    {
      schema: {
        description: "Reserva para o aparelho os tickets ainda não impressos e sem reserva válida (cozinheiro, gerente e administrador)",
        tags: ["cozinha"],
        body: {
          type: "object",
          required: ["dispositivo"],
          properties: {
            dispositivo: { type: "string", minLength: 1, maxLength: 64 },
            comanda_id: { type: "string" },
          },
        },
        response: {
          200: RESPOSTA_COMANDAS,
          400: { type: "object", properties: { error: { type: "string" } } },
          401: { type: "object", properties: { error: { type: "string" } } },
          403: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
          500: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (request: FastifyRequest<{ Body: { dispositivo?: unknown; comanda_id?: unknown } }>, reply: FastifyReply) => {
      const session = await customRequireAuth(app, request, reply);
      if (!session) return;
      if (!(await requireRole(session, PAPEIS_RESERVA, reply))) return;

      const dispositivo = typeof request.body?.dispositivo === "string" ? request.body.dispositivo.trim() : "";
      if (!dispositivo || dispositivo.length > 64) {
        return await reply.code(400).send({ error: "Informe o identificador do aparelho (até 64 caracteres)." });
      }
      // Opcional: reserva só os itens desta comanda (sempre dentro do restaurante da sessão)
      const comandaBruta = request.body?.comanda_id;
      let comandaId: string | null = null;
      if (comandaBruta !== undefined && comandaBruta !== null && comandaBruta !== "") {
        if (typeof comandaBruta !== "string" || !UUID_RE.test(comandaBruta.trim())) {
          return await reply.code(400).send({ error: "comanda_id inválido." });
        }
        comandaId = comandaBruta.trim().toLowerCase();
      }

      try {
        const restauranteId = requireTenant(session);
        if (!restauranteId) {
          return await reply.code(404).send({ error: "Nenhum restaurante associado" });
        }

        const agora = new Date();
        const desde = new Date(agora.getTime() - JANELA_MS);
        const reservaVencida = new Date(agora.getTime() - RESERVA_MS);
        const daComanda = comandaId ? eq(schema.pedidos.comandaId, comandaId) : undefined;
        const semReserva = or(isNull(schema.pedidos.ticketReservaEm), lt(schema.pedidos.ticketReservaEm, reservaVencida));

        // Numa única transação: trava as linhas (pulando as já travadas por outro aparelho) e grava a reserva
        const reservados = await (app.db as any).transaction(async (tx: any) => {
          const novos: Array<{ id: string }> = await tx
            .select({ id: schema.pedidos.id })
            .from(schema.pedidos)
            .where(
              and(
                eq(schema.pedidos.restauranteId, restauranteId),
                isNull(schema.pedidos.ticketImpressoEm),
                inArray(schema.pedidos.status, ["pendente", "em_preparo"]),
                gte(schema.pedidos.createdAt, desde),
                semReserva,
                daComanda
              )
            )
            .orderBy(schema.pedidos.createdAt)
            .limit(MAX_RESERVA)
            .for("update", { skipLocked: true });

          const sobra = MAX_RESERVA - novos.length;
          const cancelados: Array<{ id: string }> =
            sobra > 0
              ? await tx
                  .select({ id: schema.pedidos.id })
                  .from(schema.pedidos)
                  .where(
                    and(
                      eq(schema.pedidos.restauranteId, restauranteId),
                      eq(schema.pedidos.status, "cancelado"),
                      isNotNull(schema.pedidos.ticketImpressoEm),
                      isNull(schema.pedidos.ticketCancelamentoImpressoEm),
                      gte(schema.pedidos.canceladoEm, desde),
                      semReserva,
                      daComanda
                    )
                  )
                  .orderBy(schema.pedidos.canceladoEm)
                  .limit(sobra)
                  .for("update", { skipLocked: true })
              : [];

          const ids = [...novos, ...cancelados].map((r) => r.id);
          if (ids.length > 0) {
            await tx
              .update(schema.pedidos)
              .set({ ticketReservaEm: agora, ticketReservaDispositivo: dispositivo })
              .where(and(eq(schema.pedidos.restauranteId, restauranteId), inArray(schema.pedidos.id, ids)));
          }
          return { novos: novos.map((r) => r.id), cancelamentos: cancelados.map((r) => r.id) };
        });

        if (reservados.novos.length + reservados.cancelamentos.length === 0) {
          return await reply.code(200).send({ comandas: [] });
        }

        const resposta = await listarTickets(app, restauranteId, reservados);
        app.logger.info(
          { restauranteId, novos: reservados.novos.length, cancelamentos: reservados.cancelamentos.length },
          "Kitchen tickets reserved"
        );
        return await reply.code(200).send({ comandas: resposta });
      } catch (error) {
        app.logger.error({ err: error }, "Failed to reserve kitchen tickets");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  // POST /api/cozinha/tickets-liberar - o aparelho devolve a reserva do que não conseguiu imprimir
  app.fastify.post(
    "/api/cozinha/tickets-liberar",
    {
      schema: {
        description: "Libera a reserva de tickets que o aparelho não imprimiu (cozinheiro, gerente e administrador)",
        tags: ["cozinha"],
        body: {
          type: "object",
          required: ["dispositivo"],
          properties: {
            dispositivo: { type: "string", minLength: 1, maxLength: 64 },
            ids: { type: "array", items: { type: "string" } },
          },
        },
        response: {
          200: { type: "object", properties: { liberados: { type: "number" } } },
          400: { type: "object", properties: { error: { type: "string" } } },
          401: { type: "object", properties: { error: { type: "string" } } },
          403: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
          500: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (request: FastifyRequest<{ Body: { dispositivo?: unknown; ids?: unknown } }>, reply: FastifyReply) => {
      const session = await customRequireAuth(app, request, reply);
      if (!session) return;
      if (!(await requireRole(session, PAPEIS_RESERVA, reply))) return;

      const dispositivo = typeof request.body?.dispositivo === "string" ? request.body.dispositivo.trim() : "";
      const ids = lerIds(request.body?.ids);
      if (!dispositivo || dispositivo.length > 64 || ids === null) {
        return await reply.code(400).send({ error: "Envie o identificador do aparelho e uma lista de ids válidos." });
      }
      if (ids.length > MAX_IDS) {
        return await reply.code(400).send({ error: `Envie no máximo ${MAX_IDS} ids por vez.` });
      }

      try {
        const restauranteId = requireTenant(session);
        if (!restauranteId) {
          return await reply.code(404).send({ error: "Nenhum restaurante associado" });
        }
        if (ids.length === 0) return await reply.code(200).send({ liberados: 0 });

        const liberados = await app.db
          .update(schema.pedidos)
          .set({ ticketReservaEm: null, ticketReservaDispositivo: null })
          .where(
            and(
              eq(schema.pedidos.restauranteId, restauranteId),
              inArray(schema.pedidos.id, ids),
              eq(schema.pedidos.ticketReservaDispositivo, dispositivo)
            )
          )
          .returning({ id: schema.pedidos.id });

        app.logger.info({ restauranteId, liberados: liberados.length }, "Kitchen ticket reservations released");
        return await reply.code(200).send({ liberados: liberados.length });
      } catch (error) {
        app.logger.error({ err: error }, "Failed to release kitchen ticket reservations");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );
}
