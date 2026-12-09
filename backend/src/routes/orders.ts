import type { FastifyRequest, FastifyReply } from "fastify";
import { eq, sql, inArray, or, and } from "drizzle-orm";
import * as schema from "../db/schema/schema.js";
import { user } from "../db/schema/auth-schema.js";
import type { App } from "../index.js";
import { requireAuth as customRequireAuth, requireTenant, requireRole } from "../utils/auth.js";
import { resolveGarcomId } from "../utils/garcom.js";
import { realtimeHub } from "../realtime/hub.js";
import { fecharComanda } from "../services/fechamento-comanda.js";
import { liberarMesaSeVazia } from "../services/liberar-mesa.js";
import { abrirComandaNaMesa, TAMANHO_MAXIMO_NOME_COMANDA } from "../services/abrir-comanda.js";
import { calcularTotalComandaMesa, calcularTotalComandaMesaComDesconto, subtotalDaComanda } from "../services/total-comanda.js";
import { cancelarComanda, MOTIVOS_CANCELAMENTO_REEXPORT } from "../services/cancelamento-comanda.js";
import { validarAutorizacaoGerente } from "../services/autorizacao-gerente.js";
import { MOTIVOS_CANCELAMENTO, ehGestor } from "../services/cancelamento-pedido.js";
import { compare } from "bcryptjs";
import { increment, getCount, resetKey } from "../utils/rate-limit.js";
import { urlImagemDoPrato } from "../utils/imagem-assinada.js";
import { camposNumeroPedido, formatarNumeroPedido } from "../services/numero-pedido.js";

interface CreateComandaBody {
  mesaId?: string;
  mesa_id?: string;
  garcomId?: string;
  garcom_id?: string;
  /** Nome da comanda (obrigatório no modo "individual"; ignorado no modo "mesa"). */
  rotulo?: string;
  nome?: string;
  itens?: Array<{
    prato_id: string;
    quantidade: number;
    preco_unitario: number;
    observacao?: string;
  }>;
}

interface CreatePedidosBody {
  items: Array<{
    prato_id: string;
    quantidade: number;
    observacao?: string;
    preco_unitario: number;
  }>;
}

interface FecharComandaBody {
  gorjeta?: number;
  num_pessoas?: number;
}

// Helper for manager authorization (garcom requesting discount/cortesia via manager credentials)
async function validateManagerAuthorization(
  app: App,
  db: any,
  restauranteId: string,
  sessionId: string,
  sessionEmail: string,
  autorizacao: any
): Promise<{ valid: boolean; managerName?: string; managerId?: string; error?: string }> {
  // Rate limit check - shared between PUT and DELETE
  const rateLimitKey = `desconto-auth:${restauranteId}:${sessionId}`;
  const windowMs = 15 * 60 * 1000; // 15 minutes
  const maxAttempts = 5;

  const currentCount = getCount(rateLimitKey);
  if (currentCount >= maxAttempts) {
    return { valid: false, error: "rate-limited" };
  }

  // Validate autorizacao structure - must be plain object with email and senha strings
  if (!autorizacao || typeof autorizacao !== "object" || Array.isArray(autorizacao)) {
    increment(rateLimitKey, windowMs);
    return { valid: false, error: "invalid-format" };
  }

  const { email: managerEmail, senha: senhaRaw } = autorizacao;

  if (typeof managerEmail !== "string" || typeof senhaRaw !== "string") {
    increment(rateLimitKey, windowMs);
    return { valid: false, error: "invalid-format" };
  }

  // Trim email and check length; check password length (bytes)
  const emailTrimmed = managerEmail.trim();
  const passwordBytes = Buffer.byteLength(senhaRaw, "utf8");

  if (emailTrimmed.length === 0 || emailTrimmed.length > 254 || passwordBytes > 200) {
    increment(rateLimitKey, windowMs);
    return { valid: false, error: "invalid-format" };
  }

  // Normalize email and check against session email to prevent self-authorization
  const emailNormalized = emailTrimmed.toLowerCase();
  if (emailNormalized === sessionEmail.toLowerCase()) {
    increment(rateLimitKey, windowMs);
    return { valid: false, error: "unauthorized" };
  }

  // Query usuario table with normalized email (using SQL lower/trim for case-insensitive comparison)
  const managers = await db
    .select({
      id: schema.usuarios.id,
      nome: schema.usuarios.nome,
      senhaHash: schema.usuarios.senhaHash,
      role: schema.usuarios.role,
      ativo: schema.usuarios.ativo,
    })
    .from(schema.usuarios)
    .where(
      and(
        eq(schema.usuarios.restauranteId, restauranteId),
        sql`LOWER(TRIM(${schema.usuarios.email})) = ${emailNormalized}`
      )
    )
    .limit(1);

  // Always perform bcrypt compare, even if user not found (timing-safe)
  // Use a realistic dummy hash if user not found
  const manager = managers.length > 0 ? managers[0] : null;
  const hashToCompare = manager?.senhaHash || "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcg7b3XeKeUxWdeS86E36DvDPyE";

  const passwordValid = await compare(senhaRaw, hashToCompare);

  // Verify manager eligibility (only if password matched, for early exit)
  if (passwordValid) {
    if (!manager || !manager.ativo || !["gerente", "administrador", "admin"].includes(manager.role?.toLowerCase() ?? "")) {
      increment(rateLimitKey, windowMs);
      return { valid: false, error: "unauthorized" };
    }

    // Reset rate limit on success
    resetKey(rateLimitKey);
    return { valid: true, managerName: manager.nome, managerId: manager.id };
  }

  // Password mismatch or user not eligible
  increment(rateLimitKey, windowMs);
  return { valid: false, error: "unauthorized" };
}

export function registerOrderRoutes(app: App) {
  // GET /api/comandas - List all comandas for authenticated user
  app.fastify.get<{ Querystring: { status?: string } }>(
    "/api/comandas",
    {
      schema: {
        description: "List all comandas for authenticated user (requires authentication)",
        tags: ["comandas"],
        querystring: {
          type: "object",
          properties: {
            status: { type: "string", enum: ["aberta", "fechada", "cancelada"] },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              comandas: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", format: "uuid" },
                    mesa_id: { type: "string", format: "uuid" },
                    mesa_numero: { type: "number" },
                    garcom_id: { type: "string" },
                    garcom_nome: { type: "string" },
                    rotulo: { type: ["string", "null"] },
                    status: { type: "string" },
                    total: { type: "number" },
                    created_at: { type: "string", format: "date-time" },
                    closed_at: { type: "string", format: "date-time" },
                    item_count: { type: "number" },
                    desconto_valor: { type: "number" },
                    desconto_tipo: { type: ["string", "null"] },
                    desconto_motivo: { type: ["string", "null"] },
                  },
                  additionalProperties: true,
                },
              },
            },
          },
          401: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (request: FastifyRequest<{ Querystring: { status?: string } }>, reply: FastifyReply) => {
      const authUser = await customRequireAuth(app, request, reply);
      if (!authUser) return;

      try {
        const authUserId = authUser.id;
        const userRole = authUser.role?.toLowerCase() ?? "";
        const isManager = ["gerente", "admin", "administrador"].includes(userRole);

        app.logger.info(
          { authUserId, status: request.query.status, userRole, isManager },
          "Listing comandas for user"
        );

        // Build SQL query with GROUP BY and COUNT, calculating total from pedidos
        let sqlQuery = sql`
          SELECT
            c.id,
            c.mesa_id,
            m.numero AS mesa_numero,
            c.garcom_id,
            c.rotulo,
            c.numero_pedido,
            c.status,
            c.created_at,
            c.closed_at,
            c.desconto_valor,
            c.desconto_tipo,
            c.desconto_motivo,
            COALESCE(u.name, us.nome, 'Garçom') AS garcom_nome,
            COUNT(p.id) FILTER (WHERE p.status <> 'cancelado')::integer AS item_count,
            COALESCE(SUM(p.quantidade * p.preco_unitario) FILTER (WHERE p.status <> 'cancelado'), 0) as total
          FROM comandas c
          LEFT JOIN mesas m ON m.id = c.mesa_id
          LEFT JOIN "user" u ON u.id = c.garcom_id
          LEFT JOIN usuarios us ON us.id::text = c.garcom_id
          LEFT JOIN pedidos p ON p.comanda_id = c.id
        `;

        const restauranteId = requireTenant(authUser);

        // Add WHERE clause conditionally based on role — always filter by tenant and exclude delivery
        if (!isManager) {
          // Garçom: todas as abertas do restaurante; fechadas e canceladas só as próprias.
          sqlQuery = sql`${sqlQuery} WHERE c.restaurante_id = ${restauranteId} AND c.tipo <> 'delivery'`;
          const statusPedido = request.query.status;
          if (statusPedido === "aberta") {
            sqlQuery = sql`${sqlQuery} AND c.status = 'aberta'`;
          } else if (statusPedido) {
            sqlQuery = sql`${sqlQuery} AND c.status = ${statusPedido} AND c.garcom_id = ${authUserId}`;
          } else {
            sqlQuery = sql`${sqlQuery} AND (c.status = 'aberta' OR c.garcom_id = ${authUserId})`;
          }
        } else {
          sqlQuery = sql`${sqlQuery} WHERE c.restaurante_id = ${restauranteId} AND c.tipo <> 'delivery'`;
          if (request.query.status) {
            sqlQuery = sql`${sqlQuery} AND c.status = ${request.query.status}`;
          }
        }

        sqlQuery = sql`${sqlQuery}
          GROUP BY c.id, c.mesa_id, m.numero, c.garcom_id, c.rotulo, c.numero_pedido, c.status, c.created_at, c.closed_at, c.desconto_valor, c.desconto_tipo, c.desconto_motivo, u.name, us.nome
          ORDER BY c.created_at DESC
        `;

        const comandas = await (app.db as any).execute(sqlQuery) as any[];

        app.logger.info({ count: comandas.length }, "Comandas retrieved");

        return await reply.code(200).send({
          comandas: comandas.map((c: any) => ({
            id: c.id,
            mesa_id: c.mesa_id,
            mesa_numero: Number(c.mesa_numero),
            garcom_id: c.garcom_id,
            garcom_nome: c.garcom_nome ?? "Garçom",
            rotulo: c.rotulo ?? null,
            ...camposNumeroPedido({ id: c.id, numeroPedido: c.numero_pedido }),
            status: c.status,
            total: Number(c.total),
            created_at: c.created_at ? new Date(c.created_at).toISOString() : null,
            closed_at: c.closed_at ? new Date(c.closed_at).toISOString() : null,
            item_count: Number(c.item_count),
            desconto_valor: Number(c.desconto_valor || 0),
            desconto_tipo: c.desconto_tipo ?? null,
            desconto_motivo: c.desconto_motivo ?? null,
          })),
        });
      } catch (error) {
        app.logger.error({ err: error }, "Failed to list comandas");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  // POST /api/comandas - Open a new comanda for a table
  app.fastify.post<{ Body: CreateComandaBody }>(
    "/api/comandas",
    {
      schema: {
        description: "Open a new comanda for a table with optional items (requires authentication)",
        tags: ["comandas"],
        body: {
          type: "object",
          properties: {
            mesa_id: { type: "string", format: "uuid" },
            mesaId: { type: "string", format: "uuid" },
            garcom_id: { type: "string" },
            garcomId: { type: "string" },
            rotulo: { type: "string" },
            nome: { type: "string" },
            itens: {
              type: "array",
              items: {
                type: "object",
                required: ["prato_id", "quantidade", "preco_unitario"],
                properties: {
                  prato_id: { type: "string", format: "uuid" },
                  quantidade: { type: "number" },
                  preco_unitario: { type: "number" },
                  observacao: { type: "string" },
                },
              },
            },
          },
        },
        response: {
          201: {
            type: "object",
            properties: {
              comanda: {
                type: "object",
                properties: {
                  id: { type: "string", format: "uuid" },
                  mesa_id: { type: "string", format: "uuid" },
                  mesa_numero: { type: "number" },
                  garcom_id: { type: "string" },
                  rotulo: { type: ["string", "null"] },
                  numero_pedido: { type: ["integer", "null"] },
                  numero_pedido_exibicao: { type: "string" },
                  status: { type: "string" },
                  total: { type: "string" },
                  created_at: { type: "string", format: "date-time" },
                },
              },
            },
          },
          400: { type: "object", properties: { error: { type: "string" } } },
          401: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
          409: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (request: FastifyRequest<{ Body: CreateComandaBody }>, reply: FastifyReply) => {
      const authUser = await customRequireAuth(app, request, reply);
      if (!authUser) return;

      try {
        const mesaId = request.body.mesa_id || request.body.mesaId;

        if (!mesaId) {
          return await reply.code(400).send({ error: "mesa_id is required" });
        }

        const restauranteId = requireTenant(authUser);
        if (!restauranteId) {
          return await reply.code(404).send({ error: "Nenhum restaurante associado" });
        }

        // Check if mesa exists and belongs to tenant
        const mesaRecords = await app.db
          .select()
          .from(schema.mesas)
          .where(and(eq(schema.mesas.id, mesaId), eq(schema.mesas.restauranteId, restauranteId)))
          .limit(1);

        if (!mesaRecords.length) {
          return await reply.code(404).send({ error: "Mesa não encontrada" });
        }

        const mesa = mesaRecords[0];

        // A conferência de comanda já aberta (modo "mesa") e do nome (modo "individual") acontece
        // dentro da transação, com a mesa travada (services/abrir-comanda.ts).

        // Store garcom_id as the authenticated user's id (text, stable across deploys)
        const garcomId = authUser.id;

        app.logger.info(
          {
            mesaId,
            garcomId,
            restauranteId,
            authUserEmail: authUser.email,
          },
          "Creating comanda with auth user id as garcom_id"
        );

        // Items validation and prato price map
        let initialTotal = "0";
        let pratoPriceMap: Map<string, string> = new Map();

        if (request.body.itens && request.body.itens.length > 0) {
          // Validate quantities
          for (const item of request.body.itens) {
            if (!Number.isInteger(item.quantidade) || item.quantidade < 1 || item.quantidade > 99) {
              return await reply.code(400).send({ error: "Quantidade inválida: deve ser um número inteiro entre 1 e 99." });
            }
          }

          // Fetch and validate pratos (ownership + availability)
          const uniquePratoIds = Array.from(new Set(request.body.itens.map((i) => i.prato_id)));
          const pratosResult = await app.db
            .select({ id: schema.pratos.id, preco: schema.pratos.preco })
            .from(schema.pratos)
            .where(and(
              inArray(schema.pratos.id, uniquePratoIds),
              eq(schema.pratos.restauranteId, restauranteId),
              eq(schema.pratos.disponivel, true)
            ));

          if (pratosResult.length !== uniquePratoIds.length) {
            return await reply.code(400).send({ error: "Prato indisponível ou não encontrado." });
          }

          for (const p of pratosResult) {
            pratoPriceMap.set(p.id, p.preco);
          }

          const calculatedTotal = request.body.itens.reduce((sum, item) => {
            const preco = parseFloat(pratoPriceMap.get(item.prato_id) ?? "0");
            return sum + (item.quantidade * preco);
          }, 0);
          initialTotal = calculatedTotal.toString();
        }

        // Use transaction to ensure all operations succeed together
        const aberturaResult = await (app.db as any).transaction(async (tx: any) => {
          // Trava a mesa, confere modo/nome e grava a comanda (services/abrir-comanda.ts)
          const abertura = await abrirComandaNaMesa(tx, {
            restauranteId,
            mesaId,
            mesaNumero: mesa.numero,
            garcomId,
            total: initialTotal,
            rotulo: request.body.rotulo ?? request.body.nome,
          });
          if (abertura.tipo !== "criada") return abertura;
          const newComanda = abertura.comanda;

          // Insert pedido items if provided
          if (request.body.itens && request.body.itens.length > 0) {
            app.logger.info({ itemCount: request.body.itens.length }, "Inserting pedido items");

            const itemsToInsert = request.body.itens.map((item) => ({
              comandaId: newComanda.id,
              pratoId: item.prato_id,
              quantidade: item.quantidade,
              precoUnitario: pratoPriceMap.get(item.prato_id) ?? "0",
              observacao: item.observacao || null,
              status: "pendente" as any,
              restauranteId,
              lancadoPorId: authUser.id,
              lancadoPorNome: authUser.name || null,
            }));

            await tx
              .insert(schema.pedidos)
              .values(itemsToInsert);

            app.logger.info({ itemCount: request.body.itens.length }, "Pedido items inserted");

            // Update comanda total to ensure consistency with pedidos
            await tx
              .execute(sql`UPDATE comandas SET total = (
                SELECT COALESCE(SUM(quantidade * preco_unitario) FILTER (WHERE status <> 'cancelado'), 0) FROM pedidos WHERE comanda_id = ${newComanda.id}
              ) WHERE id = ${newComanda.id}`);
          }

          // Update mesa status to ocupada
          await tx
            .update(schema.mesas)
            .set({ status: "ocupada" })
            .where(and(eq(schema.mesas.id, mesaId), eq(schema.mesas.restauranteId, restauranteId)));

          return abertura;
        });

        if (aberturaResult.tipo !== "criada") {
          switch (aberturaResult.tipo) {
            case "mesa_nao_encontrada":
              return await reply.code(404).send({ error: "Mesa não encontrada" });
            case "mesa_ja_tem_comanda":
              return await reply.code(409).send({ error: "Esta mesa já tem uma comanda aberta." });
            case "nome_obrigatorio":
              return await reply.code(400).send({ error: "Informe o nome da comanda." });
            case "nome_muito_longo":
              return await reply.code(400).send({ error: `O nome da comanda deve ter no máximo ${TAMANHO_MAXIMO_NOME_COMANDA} caracteres.` });
            case "nome_repetido":
              return await reply.code(409).send({ error: "Já existe uma comanda com esse nome nesta mesa." });
          }
        }
        const comanda = aberturaResult.comanda;

        app.logger.info({ comandaId: comanda.id, mesaId }, "Comanda created successfully");

        // Publish realtime event
        try {
          const restauranteId = requireTenant(authUser);
          realtimeHub.publish(restauranteId, {
            type: "comanda.created",
            entityId: comanda.id,
            occurredAt: new Date().toISOString(),
          });
        } catch (err) {
          app.logger.error({ err }, "Failed to publish comanda.created event");
        }

        return await reply.code(201).send({
          comanda: {
            id: comanda.id,
            mesa_id: comanda.mesaId,
            mesa_numero: comanda.mesaNumero,
            garcom_id: comanda.garcomId,
            rotulo: comanda.rotulo ?? null,
            ...camposNumeroPedido({ id: comanda.id, numeroPedido: comanda.numeroPedido }),
            status: comanda.status,
            total: comanda.total,
            created_at: comanda.createdAt ? new Date(comanda.createdAt).toISOString() : null,
          },
        });
      } catch (error) {
        app.logger.error({ err: error, body: request.body }, "Failed to create comanda");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  // GET /api/comandas/:id - Get a comanda by ID with pedidos and mesa info
  app.fastify.get<{ Params: { id: string } }>(
    "/api/comandas/:id",
    {
      schema: {
        description: "Get a comanda by ID with pedidos and mesa info (requires authentication)",
        tags: ["comandas"],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
        },
        response: {
          200: {
            type: "object",
            properties: {
              id: { type: "string", format: "uuid" },
              mesa_id: { type: "string", format: "uuid" },
              mesa_numero: { type: "number", nullable: true },
              rotulo: { type: ["string", "null"] },
              numero_pedido: { type: ["integer", "null"] },
              numero_pedido_exibicao: { type: "string" },
              garcom_id: { type: ["string", "null"] },
              status: { type: "string" },
              total: { type: "string" },
              gorjeta: { type: "number" },
              created_at: { type: "string", format: "date-time" },
              desconto_valor: { type: "number" },
              desconto_tipo: { type: ["string", "null"] },
              desconto_motivo: { type: ["string", "null"] },
              mesa: {
                type: "object",
                properties: {
                  numero: { type: "number" },
                },
              },
              pedidos: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", format: "uuid" },
                    prato_id: { type: "string", format: "uuid" },
                    quantidade: { type: "number" },
                    preco_unitario: { type: "string" },
                    observacao: { type: "string" },
                    status: { type: "string" },
                    created_at: { type: "string", format: "date-time" },
                    prato: {
                      type: "object",
                      properties: {
                        nome: { type: "string" },
                        imagem_url: { type: "string" },
                      },
                      additionalProperties: true,
                    },
                    additionalProperties: true,
                  },
                },
              },
            },
          },
          401: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const session = await customRequireAuth(app, request, reply);
      if (!session) return;

      try {
        const restauranteId = requireTenant(session);
        app.logger.info({ comandaId: request.params.id }, "Getting comanda");

        // Get comanda with mesa_numero from JOIN with mesas
        const comandas = await app.db
          .select({
            id: schema.comandas.id,
            mesaId: schema.comandas.mesaId,
            mesaNumero: schema.mesas.numero,
            rotulo: schema.comandas.rotulo,
            numeroPedido: schema.comandas.numeroPedido,
            garcomId: schema.comandas.garcomId,
            status: schema.comandas.status,
            total: schema.comandas.total,
            gorjeta: schema.comandas.gorjeta,
            createdAt: schema.comandas.createdAt,
            tipo: schema.comandas.tipo,
            descontoValor: schema.comandas.descontoValor,
            descontoTipo: schema.comandas.descontoTipo,
            descontoMotivo: schema.comandas.descontoMotivo,
          })
          .from(schema.comandas)
          .leftJoin(schema.mesas, eq(schema.mesas.id, schema.comandas.mesaId))
          .where(and(eq(schema.comandas.id, request.params.id), eq(schema.comandas.restauranteId, restauranteId)));

        if (!comandas.length) {
          return await reply.code(404).send({ error: "Comanda not found" });
        }

        const c = comandas[0];

        if (c.tipo === 'delivery') {
          return await reply.code(400).send({ error: "Este é um pedido de delivery. Use a tela de Delivery." });
        }

        // Get pedidos with prato details
        const pedidos_data = await app.db
          .select({
            id: schema.pedidos.id,
            pratoId: schema.pedidos.pratoId,
            pratoNome: schema.pratos.nome,
            imagemUrl: schema.pratos.imagemUrl,
            imagemChave: schema.pratos.imagemChave,
            quantidade: schema.pedidos.quantidade,
            precoUnitario: schema.pedidos.precoUnitario,
            observacao: schema.pedidos.observacao,
            status: schema.pedidos.status,
            createdAt: schema.pedidos.createdAt,
          })
          .from(schema.pedidos)
          .leftJoin(schema.pratos, eq(schema.pedidos.pratoId, schema.pratos.id))
          .where(eq(schema.pedidos.comandaId, request.params.id));

        app.logger.info({ comandaId: request.params.id, itemsCount: pedidos_data.length }, "Comanda retrieved successfully");
        const urlsImagem = await Promise.all(pedidos_data.map((p) => urlImagemDoPrato(app, p.imagemUrl, p.imagemChave)));

        return await reply.code(200).send({
          id: c.id,
          mesa_id: c.mesaId,
          mesa_numero: c.mesaNumero,
          rotulo: c.rotulo ?? null,
          ...camposNumeroPedido({ id: c.id, numeroPedido: c.numeroPedido }),
          garcom_id: c.garcomId,
          status: c.status,
          total: c.total,
          gorjeta: Number(c.gorjeta || 0),
          created_at: c.createdAt.toISOString(),
          desconto_valor: Number(c.descontoValor || 0),
          desconto_tipo: c.descontoTipo ?? null,
          desconto_motivo: c.descontoMotivo ?? null,
          mesa: {
            numero: c.mesaNumero,
          },
          pedidos: pedidos_data.map((p, idx) => ({
            id: p.id,
            prato_id: p.pratoId,
            quantidade: p.quantidade,
            preco_unitario: p.precoUnitario,
            observacao: p.observacao,
            status: p.status,
            created_at: p.createdAt.toISOString(),
            prato: {
              nome: p.pratoNome,
              imagem_url: urlsImagem[idx],
            },
          })),
        });
      } catch (error) {
        app.logger.error({ err: error }, "Failed to get comanda");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  // POST /api/comandas/:id/pedidos - Add multiple pedidos to a comanda
  app.fastify.post<{ Params: { id: string }; Body: CreatePedidosBody }>(
    "/api/comandas/:id/pedidos",
    {
      schema: {
        description: "Add multiple pedidos to a comanda (requires authentication)",
        tags: ["comandas"],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
        },
        body: {
          type: "object",
          required: ["items"],
          properties: {
            items: {
              type: "array",
              items: {
                type: "object",
                required: ["prato_id", "quantidade", "preco_unitario"],
                properties: {
                  prato_id: { type: "string", format: "uuid" },
                  quantidade: { type: "number" },
                  observacao: { type: "string" },
                  preco_unitario: { type: "number" },
                },
                additionalProperties: true,
              },
            },
          },
        },
        response: {
          201: {
            type: "object",
            properties: {
              pedidos: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", format: "uuid" },
                    comanda_id: { type: "string", format: "uuid" },
                    prato_id: { type: "string", format: "uuid" },
                    quantidade: { type: "number" },
                    preco_unitario: { type: "string" },
                    observacao: { type: ["string", "null"] },
                    status: { type: "string" },
                    created_at: { type: "string", format: "date-time" },
                  },
                },
              },
            },
          },
          400: { type: "object", properties: { error: { type: "string" } } },
          401: { type: "object", properties: { error: { type: "string" } } },
          403: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: CreatePedidosBody }>,
      reply: FastifyReply
    ) => {
      const authUser = await customRequireAuth(app, request, reply);
      if (!authUser) return;

      try {
        const comandaId = request.params.id;
        const restauranteId = requireTenant(authUser);

        if (!request.body.items || !Array.isArray(request.body.items) || request.body.items.length === 0) {
          return await reply.code(400).send({ error: "items array is required and must not be empty" });
        }

        // Verify comanda exists and belongs to tenant
        const comandas = await app.db
          .select()
          .from(schema.comandas)
          .where(and(eq(schema.comandas.id, comandaId), eq(schema.comandas.restauranteId, restauranteId)))
          .limit(1);

        if (!comandas.length) {
          return await reply.code(404).send({ error: "Comanda não encontrada" });
        }

        const comanda = comandas[0];

        // Delivery guard
        if (comanda.tipo === 'delivery') {
          return await reply.code(409).send({ error: "Pedido de delivery: use a tela de Delivery." });
        }

        // Status check
        if (comanda.status !== 'aberta') {
          return await reply.code(409).send({ error: "Esta comanda não está aberta." });
        }

        // Role check: cozinheiro blocked. Garçom, gerente e administrador lançam itens em qualquer
        // comanda aberta do restaurante (o cliente pode pedir a qualquer garçom; o dono da comanda não muda).
        const userRole = authUser.role?.toLowerCase() ?? "";
        if (userRole === "cozinheiro" || userRole === "kitchen") {
          return await reply.code(403).send({ error: "Sem permissão para adicionar itens a esta comanda." });
        }

        // Validate quantities
        for (const item of request.body.items) {
          if (!Number.isInteger(item.quantidade) || item.quantidade < 1 || item.quantidade > 99) {
            return await reply.code(400).send({ error: "Quantidade inválida: deve ser um número inteiro entre 1 e 99." });
          }
        }

        // Fetch and validate pratos (ownership + availability)
        const uniquePratoIds = Array.from(new Set(request.body.items.map((item) => item.prato_id)));
        const pratosResult = await app.db
          .select({ id: schema.pratos.id, preco: schema.pratos.preco })
          .from(schema.pratos)
          .where(and(
            inArray(schema.pratos.id, uniquePratoIds),
            eq(schema.pratos.restauranteId, restauranteId),
            eq(schema.pratos.disponivel, true)
          ));

        if (pratosResult.length !== uniquePratoIds.length) {
          return await reply.code(400).send({ error: "Prato indisponível ou não encontrado." });
        }

        const pratoPriceMap = new Map<string, string>();
        for (const p of pratosResult) {
          pratoPriceMap.set(p.id, p.preco);
        }

        app.logger.info({ comandaId, itemsCount: request.body.items.length }, "Adding pedidos to comanda");

        // Insert all items using real prato prices
        const insertedPedidos = await app.db
          .insert(schema.pedidos)
          .values(
            request.body.items.map((item) => ({
              comandaId,
              pratoId: item.prato_id,
              quantidade: item.quantidade,
              precoUnitario: pratoPriceMap.get(item.prato_id) ?? "0",
              observacao: item.observacao || null,
              status: "pendente" as any,
              restauranteId,
              lancadoPorId: authUser.id,
              lancadoPorNome: authUser.name || null,
            }))
          )
          .returning();

        // Recalculate total: SUM(quantidade * preco_unitario)
        const subtotalResult = await app.db
          .select({
            subtotal: sql<string>`COALESCE(SUM(quantidade * preco_unitario) FILTER (WHERE status <> 'cancelado'), 0)`,
          })
          .from(schema.pedidos)
          .where(eq(schema.pedidos.comandaId, comandaId));

        const subtotalValue = subtotalResult[0]?.subtotal || "0";
        const subtotal = parseFloat(String(subtotalValue));

        const comandaResult = await app.db
          .select({
            gorjeta: schema.comandas.gorjeta,
            descontoValor: schema.comandas.descontoValor,
            descontoTipo: schema.comandas.descontoTipo,
          })
          .from(schema.comandas)
          .where(eq(schema.comandas.id, comandaId));

        const gorjeta = parseFloat(String(comandaResult[0]?.gorjeta || "0"));
        const { total: totalValue, descontoEfetivo } = calcularTotalComandaMesaComDesconto(subtotal, gorjeta, comandaResult[0]?.descontoTipo, comandaResult[0]?.descontoValor);
        const total = totalValue.toFixed(2);

        // Update comanda subtotal and total
        await app.db
          .update(schema.comandas)
          .set({
            subtotal: subtotal.toString(),
            total,
            ...(descontoEfetivo !== undefined && { descontoValor: descontoEfetivo.toFixed(2) })
          })
          .where(and(eq(schema.comandas.id, comandaId), eq(schema.comandas.restauranteId, restauranteId)));

        app.logger.info(
          { comandaId, insertedCount: insertedPedidos.length, newTotal: total },
          "Pedidos added successfully"
        );

        // Publish realtime event for each pedido created
        try {
          for (const pedido of insertedPedidos) {
            realtimeHub.publish(restauranteId, {
              type: "pedido.created",
              entityId: pedido.id,
              occurredAt: new Date().toISOString(),
              payload: { comanda_id: comandaId, status: pedido.status },
            });
          }
        } catch (pubErr) {
          app.logger.debug({ err: pubErr }, "Failed to publish pedido.created event");
        }

        return await reply.code(201).send({
          pedidos: insertedPedidos.map((p) => ({
            id: p.id,
            comanda_id: p.comandaId,
            prato_id: p.pratoId,
            quantidade: p.quantidade,
            preco_unitario: p.precoUnitario,
            observacao: p.observacao,
            status: p.status,
            created_at: p.createdAt.toISOString(),
          })),
        });
      } catch (error) {
        app.logger.error({ err: error, body: request.body }, "Failed to add pedidos to comanda");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  // PUT /api/comandas/:id/gorjeta — atualizar gorjeta da comanda
  app.fastify.put<{ Params: { id: string }; Body: { gorjeta: number } }>(
    "/api/comandas/:id/gorjeta",
    async (request: FastifyRequest<{ Params: { id: string }; Body: { gorjeta: number } }>, reply: FastifyReply) => {
      try {
        const session = await customRequireAuth(app, request, reply);
        if (!session) return;
        const restauranteId = requireTenant(session);

        // Role check: cozinheiro blocked
        const userRole = session.role?.toLowerCase() ?? "";
        if (userRole === "cozinheiro" || userRole === "kitchen") {
          return await reply.code(403).send({ error: "Sem permissão para alterar a gorjeta." });
        }

        const comanda = await app.db.select().from(schema.comandas).where(and(eq(schema.comandas.id, request.params.id), eq(schema.comandas.restauranteId, restauranteId)));
        if (!comanda.length) return await reply.code(404).send({ error: "Comanda não encontrada" });
        if (comanda[0].status !== "aberta") return await reply.code(400).send({ error: "Comanda não está aberta" });

        // Delivery guard
        if (comanda[0].tipo === 'delivery') {
          return await reply.code(400).send({ error: "Pedido de delivery não tem gorjeta nem taxa de serviço. A taxa de entrega já faz parte do total." });
        }

        // Value validation
        const gorjetaRaw = (request.body as any)?.gorjeta;
        const gorjetaValue = typeof gorjetaRaw === 'number' ? gorjetaRaw : parseFloat(String(gorjetaRaw ?? '0'));
        if (!isFinite(gorjetaValue) || gorjetaValue < 0) {
          return await reply.code(400).send({ error: "Gorjeta inválida: deve ser um número maior ou igual a zero." });
        }

        const subtotal = parseFloat(comanda[0].subtotal ?? "0");
        const { total: novoTotal, descontoEfetivo } = calcularTotalComandaMesaComDesconto(subtotal, gorjetaValue, comanda[0].descontoTipo, comanda[0].descontoValor);
        await app.db.update(schema.comandas).set({
          total: novoTotal.toString(),
          gorjeta: gorjetaValue.toString(),
          ...(descontoEfetivo !== undefined && { descontoValor: descontoEfetivo.toFixed(2) })
        }).where(and(eq(schema.comandas.id, request.params.id), eq(schema.comandas.restauranteId, restauranteId)));
        return await reply.code(200).send({ subtotal, gorjeta: gorjetaValue, desconto_valor: descontoEfetivo, total: novoTotal });
      } catch (err) {
        return await reply.code(500).send({ error: "Erro interno" });
      }
    }
  );

  // PUT /api/comandas/:id/desconto - Apply or update discount/courtesy for a comanda
  app.fastify.put<{ Params: { id: string }; Body: { tipo: string; valor?: number | string; percentual?: number; motivo: string; detalhe?: string; autorizacao?: any } }>(
    "/api/comandas/:id/desconto",
    {
      attachValidation: true,
      schema: {
        description: "Apply or update discount/courtesy for a comanda",
        tags: ["comandas"],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
        },
        body: {
          type: "object",
          required: ["tipo", "motivo"],
          properties: {
            tipo: { type: "string", enum: ["desconto", "cortesia"] },
            valor: {},
            percentual: {},
            motivo: { type: "string", enum: ["cliente", "erro_atendimento", "promocao", "funcionario", "outro"] },
            detalhe: {},
            autorizacao: {},
          },
        },
        response: {
          200: {
            description: "Discount applied successfully",
            type: "object",
            properties: {
              subtotal: { type: "number" },
              gorjeta: { type: "number" },
              desconto_valor: { type: "number" },
              desconto_tipo: { type: "string" },
              desconto_motivo: { type: "string" },
              desconto_por_nome: { type: ["string", "null"] },
              desconto_aplicado_por_nome: { type: ["string", "null"] },
              total: { type: "number" },
            },
          },
          400: { type: "object", properties: { error: { type: "string" } } },
          403: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
          409: { type: "object", properties: { error: { type: "string" } } },
          429: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: { tipo: string; valor?: number | string; percentual?: number; motivo: string; detalhe?: string; autorizacao?: any } }>,
      reply: FastifyReply
    ) => {
      try {
        const session = await customRequireAuth(app, request, reply);
        if (!session) return;

        // Role check
        const userRole = session.role?.toLowerCase() ?? "";
        let authorizerName: string | null = null;
        let authorizerId: string | null = null;

        if (userRole === "garcom") {
          // Garcom must provide valid autorizacao
          const { autorizacao } = request.body as any;
          if (!autorizacao) {
            return await reply.code(403).send({ error: "Autorização inválida" });
          }

          // Validate authorization before DB operations
          const authResult = await validateManagerAuthorization(
            app,
            app.db as any,
            requireTenant(session),
            session.id,
            session.email ?? "",
            autorizacao
          );

          if (authResult.error === "rate-limited") {
            return await reply.code(429).send({ error: "Muitas tentativas. Tente novamente em 15 minutos." });
          }

          if (!authResult.valid) {
            return await reply.code(403).send({ error: "Autorização inválida" });
          }

          authorizerName = authResult.managerName ?? null;
          authorizerId = authResult.managerId ?? null;
        } else if (!["gerente", "administrador", "admin"].includes(userRole)) {
          return await reply.code(403).send({ error: "Sem permissão para alterar descontos." });
        }
        // else: manager/admin/administrador - ignore autorizacao field completely

        const restauranteId = requireTenant(session);
        const comandaId = request.params.id;

        // UUID validation using attachValidation - check for format validation errors
        if (request.validationError && request.validationError.validation) {
          for (const err of request.validationError.validation) {
            if (err.dataPath === "/id" || err.dataPath === ".id" || err.keyword === "format") {
              return await reply.code(404).send({ error: "Comanda não encontrada" });
            }
          }
        }

        // Body validation
        if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) {
          return await reply.code(400).send({ error: "Corpo da requisição inválido." });
        }

        const { tipo, valor, percentual, motivo, detalhe: detalheRaw } = request.body as any;

        if (tipo !== "desconto" && tipo !== "cortesia") {
          return await reply.code(400).send({ error: "Tipo deve ser 'desconto' ou 'cortesia'." });
        }

        const motivoEnum = ["cliente", "erro_atendimento", "promocao", "funcionario", "outro"];
        if (!motivoEnum.includes(motivo)) {
          return await reply.code(400).send({ error: "Motivo inválido." });
        }

        // Process detalhe
        let detalhe = null;
        if (detalheRaw !== undefined) {
          if (typeof detalheRaw !== "string") {
            return await reply.code(400).send({ error: "Detalhe deve ser uma string." });
          }
          const detalheTrimmed = detalheRaw.trim();
          if (detalheTrimmed.length > 200) {
            return await reply.code(400).send({ error: "Detalhe não pode ter mais de 200 caracteres." });
          }
          detalhe = detalheTrimmed.length > 0 ? detalheTrimmed : null;
        }

        // Motivo 'outro' requires non-empty detalhe
        if (motivo === "outro" && !detalhe) {
          return await reply.code(400).send({ error: "Detalhe é obrigatório quando motivo é 'outro'." });
        }

        app.logger.info({ comandaId, tipo, motivo }, "Applying discount to comanda");

        // Start transaction with row-level lock
        const result = await (app.db as any).transaction(async (tx: any) => {
          // Lock comanda and fetch it
          const comandas = await tx
            .select({
              id: schema.comandas.id,
              tipo: schema.comandas.tipo,
              status: schema.comandas.status,
              gorjeta: schema.comandas.gorjeta,
            })
            .from(schema.comandas)
            .where(and(eq(schema.comandas.id, comandaId), eq(schema.comandas.restauranteId, restauranteId)))
            .for("update");

          if (!comandas.length) {
            return { error: "Comanda não encontrada", status: 404 };
          }

          const comanda = comandas[0];

          // Only mesa type allowed
          if (comanda.tipo !== "mesa") {
            return { error: "Descontos não são permitidos para pedidos de delivery.", status: 400 };
          }

          // Status must be aberta
          if (comanda.status !== "aberta") {
            return { error: "Comanda não está aberta.", status: 409 };
          }

          // Check for confirmed payments
          const confirmedPayments = await tx
            .select({ id: schema.pagamentos.id })
            .from(schema.pagamentos)
            .where(
              and(
                eq(schema.pagamentos.comandaId, comandaId),
                eq(schema.pagamentos.restauranteId, restauranteId),
                eq(schema.pagamentos.status, "confirmado")
              )
            )
            .limit(1);

          if (confirmedPayments.length > 0) {
            return { error: "Não é possível alterar o desconto quando há pagamentos confirmados.", status: 409 };
          }

          // Get fresh subtotal
          const subtotal = await subtotalDaComanda(tx, comandaId);

          if (!Number.isFinite(subtotal) || subtotal <= 0) {
            return { error: "Subtotal inválido para aplicar desconto.", status: 400 };
          }

          let valorCalculado = 0;

          if (tipo === "desconto") {
            // Check that exactly one of valor/percentual is present
            const temValor = "valor" in request.body;
            const temPercentual = "percentual" in request.body;

            if (!temValor && !temPercentual) {
              return { error: "Um dos campos 'valor' ou 'percentual' é obrigatório para tipo 'desconto'.", status: 400 };
            }
            if (temValor && temPercentual) {
              return { error: "Apenas um dos campos 'valor' ou 'percentual' deve ser fornecido.", status: 400 };
            }

            if (temValor) {
              // Validate valor type: must be number or string
              if (typeof valor !== "number" && typeof valor !== "string") {
                return { error: "Valor deve ser um número ou texto.", status: 400 };
              }
              // Parse valor (number or numeric string)
              let valorNum = 0;
              if (typeof valor === "number") {
                valorNum = valor;
              } else if (typeof valor === "string") {
                const trimmedValor = valor.trim();
                // Replace comma with dot for decimal
                const normalized = trimmedValor.replace(",", ".");
                // Validate format: only digits, one dot, no other chars
                if (!/^\d+(\.\d{1,2})?$/.test(normalized)) {
                  return { error: "Valor deve ser um número válido.", status: 400 };
                }
                valorNum = parseFloat(normalized);
              }

              if (!Number.isFinite(valorNum) || valorNum <= 0) {
                return { error: "Valor deve ser um número maior que zero.", status: 400 };
              }
              if (valorNum > subtotal) {
                return { error: "Valor não pode ser maior que o subtotal.", status: 400 };
              }

              valorCalculado = Math.round(valorNum * 100) / 100;
              if (valorCalculado === 0) {
                return { error: "Valor de desconto após arredondamento resulta em zero.", status: 400 };
              }
            } else {
              // percentual
              if (typeof percentual !== "number") {
                return { error: "Percentual deve ser um número.", status: 400 };
              }
              let percentualNum = percentual;
              if (!Number.isFinite(percentualNum) || percentualNum <= 0 || percentualNum > 100) {
                return { error: "Percentual deve ser um número entre 0 (excluído) e 100.", status: 400 };
              }

              valorCalculado = Math.round((subtotal * percentualNum) / 100 * 100) / 100;
              if (valorCalculado === 0) {
                return { error: "Percentual resulta em desconto zero após arredondamento.", status: 400 };
              }
            }
          } else {
            // cortesia: use full subtotal
            valorCalculado = subtotal;
          }

          // Calculate total with helper
          const gorjetaNum = Number(comanda.gorjeta) || 0;
          const { total: novoTotal, descontoEfetivo } = calcularTotalComandaMesaComDesconto(subtotal, gorjetaNum, tipo, valorCalculado);

          // Update comanda
          // For garcom: descontoPorId is manager id, descontoPorNome is manager name, descontoAplicadoPorNome is garcom name
          // For manager: descontoPorId is session id, descontoPorNome is session name, descontoAplicadoPorNome is session name
          const descontoPorIdValue = userRole === "garcom" ? authorizerId : session.id;
          const descontoPorNomeValue = userRole === "garcom" ? authorizerName : session.name;
          const descontoAplicadoPorNomeValue = session.name;

          await tx
            .update(schema.comandas)
            .set({
              subtotal: subtotal.toFixed(2),
              descontoValor: descontoEfetivo.toFixed(2),
              descontoTipo: tipo,
              descontoMotivo: motivo,
              descontoMotivoDetalhe: detalhe,
              descontoPorId: descontoPorIdValue,
              descontoPorNome: descontoPorNomeValue,
              descontoAplicadoPorNome: descontoAplicadoPorNomeValue,
              descontoEm: new Date(),
              total: novoTotal.toFixed(2),
            })
            .where(and(eq(schema.comandas.id, comandaId), eq(schema.comandas.restauranteId, restauranteId)));

          return {
            subtotal,
            gorjeta: gorjetaNum,
            desconto_valor: descontoEfetivo,
            desconto_tipo: tipo,
            desconto_motivo: motivo,
            desconto_por_nome: descontoPorNomeValue,
            desconto_aplicado_por_nome: descontoAplicadoPorNomeValue,
            total: novoTotal,
          };
        });

        if (result.error) {
          return await reply.code(result.status).send({ error: result.error });
        }

        app.logger.info({ comandaId, tipo, motivo, descontoValor: result.desconto_valor }, "Discount applied successfully");
        return await reply.code(200).send(result);
      } catch (error) {
        app.logger.error({ err: error }, "Failed to apply discount");
        return await reply.code(500).send({ error: "Erro interno" });
      }
    }
  );

  // DELETE /api/comandas/:id/desconto - Remove discount from a comanda
  app.fastify.delete<{ Params: { id: string }; Body?: { autorizacao?: any } }>(
    "/api/comandas/:id/desconto",
    {
      attachValidation: true,
      schema: {
        description: "Remove discount from a comanda",
        tags: ["comandas"],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
        },
        body: {
          type: "object",
          properties: {
            autorizacao: {},
          },
        },
        response: {
          200: {
            description: "Discount removed successfully",
            type: "object",
            properties: {
              subtotal: { type: "number" },
              gorjeta: { type: "number" },
              desconto_valor: { type: "number" },
              desconto_tipo: { type: ["string", "null"] },
              desconto_motivo: { type: ["string", "null"] },
              desconto_por_nome: { type: ["string", "null"] },
              desconto_aplicado_por_nome: { type: ["string", "null"] },
              total: { type: "number" },
            },
          },
          400: { type: "object", properties: { error: { type: "string" } } },
          403: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
          409: { type: "object", properties: { error: { type: "string" } } },
          429: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string }; Body?: { autorizacao?: any } }>, reply: FastifyReply) => {
      try {
        const session = await customRequireAuth(app, request, reply);
        if (!session) return;

        // Role check
        const userRole = session.role?.toLowerCase() ?? "";
        let authorizerName: string | null = null;
        let authorizerId: string | null = null;

        if (userRole === "garcom") {
          // Garcom must provide valid autorizacao
          const bodyContent = request.body as any;
          const autorizacao = bodyContent?.autorizacao;

          if (!autorizacao) {
            return await reply.code(403).send({ error: "Autorização inválida" });
          }

          // Validate authorization before DB operations
          const authResult = await validateManagerAuthorization(
            app,
            app.db as any,
            requireTenant(session),
            session.id,
            session.email ?? "",
            autorizacao
          );

          if (authResult.error === "rate-limited") {
            return await reply.code(429).send({ error: "Muitas tentativas. Tente novamente em 15 minutos." });
          }

          if (!authResult.valid) {
            return await reply.code(403).send({ error: "Autorização inválida" });
          }

          authorizerName = authResult.managerName ?? null;
          authorizerId = authResult.managerId ?? null;
        } else if (!["gerente", "administrador", "admin"].includes(userRole)) {
          return await reply.code(403).send({ error: "Sem permissão para remover descontos." });
        }
        // else: manager/admin/administrador - ignore autorizacao field completely

        const restauranteId = requireTenant(session);
        const comandaId = request.params.id;

        // UUID validation using attachValidation - check for format validation errors
        if (request.validationError && request.validationError.validation) {
          for (const err of request.validationError.validation) {
            if (err.dataPath === "/id" || err.dataPath === ".id" || err.keyword === "format") {
              return await reply.code(404).send({ error: "Comanda não encontrada" });
            }
          }
        }

        app.logger.info({ comandaId }, "Removing discount from comanda");

        // Start transaction with row-level lock
        const result = await (app.db as any).transaction(async (tx: any) => {
          // Lock comanda and fetch it
          const comandas = await tx
            .select({
              id: schema.comandas.id,
              tipo: schema.comandas.tipo,
              status: schema.comandas.status,
              gorjeta: schema.comandas.gorjeta,
            })
            .from(schema.comandas)
            .where(and(eq(schema.comandas.id, comandaId), eq(schema.comandas.restauranteId, restauranteId)))
            .for("update");

          if (!comandas.length) {
            return { error: "Comanda não encontrada", status: 404 };
          }

          const comanda = comandas[0];

          // Only mesa type allowed
          if (comanda.tipo !== "mesa") {
            return { error: "Descontos não são permitidos para pedidos de delivery.", status: 400 };
          }

          // Status must be aberta
          if (comanda.status !== "aberta") {
            return { error: "Comanda não está aberta.", status: 409 };
          }

          // Check for confirmed payments
          const confirmedPayments = await tx
            .select({ id: schema.pagamentos.id })
            .from(schema.pagamentos)
            .where(
              and(
                eq(schema.pagamentos.comandaId, comandaId),
                eq(schema.pagamentos.restauranteId, restauranteId),
                eq(schema.pagamentos.status, "confirmado")
              )
            )
            .limit(1);

          if (confirmedPayments.length > 0) {
            return { error: "Não é possível remover o desconto quando há pagamentos confirmados.", status: 409 };
          }

          // Get fresh subtotal
          const subtotal = await subtotalDaComanda(tx, comandaId);

          // Calculate total without discount
          const gorjetaNum = Number(comanda.gorjeta) || 0;
          const { total: novoTotal } = calcularTotalComandaMesaComDesconto(subtotal, gorjetaNum, null, 0);

          // Clear discount fields
          await tx
            .update(schema.comandas)
            .set({
              subtotal: subtotal.toFixed(2),
              descontoValor: "0.00",
              descontoTipo: null,
              descontoMotivo: null,
              descontoMotivoDetalhe: null,
              descontoPorId: null,
              descontoPorNome: null,
              descontoAplicadoPorNome: null,
              descontoEm: null,
              total: novoTotal.toFixed(2),
            })
            .where(and(eq(schema.comandas.id, comandaId), eq(schema.comandas.restauranteId, restauranteId)));

          return {
            subtotal,
            gorjeta: gorjetaNum,
            desconto_valor: 0,
            desconto_tipo: null,
            desconto_motivo: null,
            desconto_por_nome: null,
            desconto_aplicado_por_nome: null,
            total: novoTotal,
          };
        });

        if (result.error) {
          return await reply.code(result.status).send({ error: result.error });
        }

        app.logger.info({ comandaId }, "Discount removed successfully");
        return await reply.code(200).send(result);
      } catch (error) {
        app.logger.error({ err: error }, "Failed to remove discount");
        return await reply.code(500).send({ error: "Erro interno" });
      }
    }
  );

  // POST /api/comandas/:id/fechar - Close and archive a comanda
  app.fastify.post<{ Params: { id: string }; Body: FecharComandaBody }>(
    "/api/comandas/:id/fechar",
    {
      schema: {
        description: "Close and archive a comanda with optional tip and split information",
        tags: ["comandas"],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
        },
        body: {
          type: "object",
          properties: {
            gorjeta: { type: "number", default: 0, minimum: 0 },
            num_pessoas: { type: "integer", default: 0 },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              success: { type: "boolean" },
              mesa_numero: { type: "number" },
              rotulo: { type: "string", nullable: true },
              numero_pedido: { type: ["integer", "null"] },
              numero_pedido_exibicao: { type: "string" },
              subtotal: { type: "number" },
              gorjeta: { type: "number" },
              desconto_valor: { type: "number" },
              desconto_tipo: { type: "string", nullable: true },
              total_final: { type: "number" },
              num_pessoas: { type: "number", nullable: true },
              valor_por_pessoa: { type: "number", nullable: true },
              created_at: { type: "string", format: "date-time" },
              closed_at: { type: "string", format: "date-time" },
              itens: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    prato_nome: { type: "string" },
                    quantidade: { type: "number" },
                    preco_unitario: { type: "number" },
                    subtotal_item: { type: "number" },
                  },
                },
              },
            },
          },
          400: { type: "object", properties: { error: { type: "string" } } },
          401: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
          409: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: FecharComandaBody }>,
      reply: FastifyReply
    ) => {
      const session = await customRequireAuth(app, request, reply);
      if (!session) return;

      // Fechamento é permitido para qualquer garçom ou papel gerencial (não para cozinheiro/kitchen)
      if (
        !(await requireRole(
          session,
          ["garcom", "gerente", "administrador", "admin", "manager", "superadmin", "super_admin"],
          reply
        ))
      )
        return;

      try {
        const restauranteId = requireTenant(session);
        if (!restauranteId) {
          return await reply.code(404).send({ error: "Nenhum restaurante associado" });
        }

        app.logger.info({ comandaId: request.params.id, restauranteId, closedBy: session.id, closedByRole: session.role }, "Closing and archiving comanda");

        // Parâmetros com valores padrão; a gorjeta é lida como número
        const gorjetaRaw2 = request.body?.gorjeta;
        const gorjetaValue = typeof gorjetaRaw2 === 'number' ? gorjetaRaw2 : parseFloat(String(gorjetaRaw2 ?? '0'));
        const numPessoas = request.body?.num_pessoas ?? 0;

        // Check if this is a delivery order early to provide specific error messages
        const comandaCheck = await app.db
          .select({ tipo: schema.comandas.tipo })
          .from(schema.comandas)
          .where(and(eq(schema.comandas.id, request.params.id), eq(schema.comandas.restauranteId, restauranteId)));

        if (comandaCheck.length > 0 && comandaCheck[0].tipo === 'delivery') {
          if (gorjetaValue > 0) {
            return await reply.code(400).send({ error: "Pedido de delivery não tem gorjeta nem taxa de serviço. A taxa de entrega já faz parte do total." });
          }
          return await reply.code(400).send({ error: "Pedido de delivery não pode ser fechado por aqui. Use a tela de Delivery." });
        }

        // Validate gorjeta and num_pessoas
        if (!isFinite(gorjetaValue) || gorjetaValue < 0) {
          return await reply.code(400).send({ error: "Gorjeta inválida: deve ser um número maior ou igual a zero." });
        }
        if (!Number.isInteger(numPessoas) || numPessoas < 0) {
          return await reply.code(400).send({ error: "Número de pessoas inválido: deve ser um inteiro maior ou igual a zero." });
        }

        // Toda a regra de fechamento vive no módulo services/fechamento-comanda.ts
        const resultado = await fecharComanda(app, {
          restauranteId,
          comandaId: request.params.id,
          gorjeta: gorjetaValue,
          fechadoPor: { id: session.id, nome: session.name, role: session.role },
        });

        switch (resultado.tipo) {
          case "nao_encontrada":
            return await reply.code(404).send({ error: "Comanda not found" });
          case "tipo_nao_suportado":
            return await reply.code(409).send({ error: "Comandas de delivery não são fechadas por esta rota." });
          case "nao_aberta":
            return await reply.code(409).send({ error: "comanda não está aberta" });
          case "itens_na_cozinha":
            return await reply.code(409).send({ error: "Ainda há itens pendentes ou em preparo na cozinha. Aguarde o preparo ou cancele os itens antes de fechar a comanda." });
          case "pagamentos_pendentes":
            return await reply.code(400).send({ error: "Existem pagamentos pendentes (ex: Pix aguardando confirmação). Confirme ou cancele antes de fechar." });
          case "pago_a_menos":
            return await reply.code(400).send({ error: `Total pago (R$ ${resultado.totalPago.toFixed(2)}) é menor que o total da comanda (R$ ${resultado.totalDevido.toFixed(2)}).` });
        }

        const valorPorPessoa = numPessoas > 0 ? resultado.totalFinal / numPessoas : null;

        return await reply.code(200).send({
          success: true,
          mesa_numero: resultado.mesaNumero,
          rotulo: resultado.rotulo ?? null,
          ...camposNumeroPedido({ id: request.params.id, numeroPedido: resultado.numeroPedido }),
          subtotal: resultado.subtotal,
          gorjeta: resultado.gorjeta,
          desconto_valor: resultado.desconto_valor,
          desconto_tipo: resultado.desconto_tipo,
          total_final: resultado.totalFinal,
          num_pessoas: numPessoas > 0 ? numPessoas : null,
          valor_por_pessoa: valorPorPessoa,
          created_at: resultado.createdAt.toISOString(),
          closed_at: resultado.closedAt.toISOString(),
          itens: resultado.itens,
          pagamentos: resultado.pagamentos,
        });
      } catch (error) {
        app.logger.error({ err: error }, "Failed to close and archive comanda");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  // PUT /api/comandas/:id/cancelar - Cancel a comanda
  app.fastify.put<{ Params: { id: string }; Body: { motivo: string; detalhe?: string; autorizacao?: any } }>(
    "/api/comandas/:id/cancelar",
    {
      schema: {
        description: "Cancela uma comanda aberta de mesa. Regras: gerente/administrador cancelam qualquer comanda do restaurante; garçom só a sua. Itens pendentes cancelam sempre; itens em preparo/prontos só com autorização de gerente (email e senha). Comanda com pagamento confirmado não cancela.",
        tags: ["comandas"],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
        },
        body: {
          type: "object",
          required: ["motivo"],
          properties: {
            motivo: { type: "string", enum: [...MOTIVOS_CANCELAMENTO] },
            detalhe: { type: "string", maxLength: 300 },
            autorizacao: { type: "object" },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              id: { type: "string", format: "uuid" },
              mesa_id: { type: ["string", "null"] },
              mesa_numero: { type: ["integer", "null"] },
              numero_pedido: { type: ["integer", "null"] },
              numero_pedido_exibicao: { type: "string" },
              garcom_id: { type: ["string", "null"] },
              status: { type: "string" },
              total: { type: "number" },
              closed_at: { type: "string", format: "date-time" },
              created_at: { type: "string", format: "date-time" },
              itens_cancelados: { type: "integer" },
              itens_perda: { type: "integer" },
              autorizado_por_nome: { type: ["string", "null"] },
            },
          },
          400: { type: "object", properties: { error: { type: "string" } } },
          403: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
          409: { type: "object", properties: { error: { type: "string" } } },
          429: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: { motivo: string; detalhe?: string; autorizacao?: any } }>,
      reply: FastifyReply
    ) => {
      const session = await customRequireAuth(app, request, reply);
      if (!session) return;

      // Validate body and motivo
      if (!request.body || typeof request.body.motivo !== "string") {
        return await reply.code(400).send({ error: "Motivo é obrigatório" });
      }

      if (!(MOTIVOS_CANCELAMENTO as readonly string[]).includes(request.body.motivo)) {
        return await reply.code(400).send({ error: "Motivo inválido" });
      }

      try {
        const restauranteId = requireTenant(session);
        if (!restauranteId) {
          return await reply.code(404).send({ error: "Nenhum restaurante associado" });
        }

        // Validate detalhe if motivo is 'outro'
        const detalhe = request.body.detalhe?.trim() || null;
        if (request.body.motivo === "outro" && !detalhe) {
          return await reply.code(400).send({ error: "Informe o detalhe do motivo quando o motivo for 'outro'." });
        }

        app.logger.info(
          { comandaId: request.params.id, userRole: session.role, motivo: request.body.motivo, temAutorizacao: !!request.body.autorizacao },
          "Canceling comanda"
        );

        let autorizadorGerente: { id: string; nome: string; role: string } | undefined = undefined;

        // Se garçom e enviou autorização, validar
        if (session.role?.toLowerCase() === "garcom" && request.body.autorizacao) {
          const authResult = await validarAutorizacaoGerente(app.db, restauranteId, session.id, session.email ?? "", request.body.autorizacao);
          if (authResult.valida === false) {
            const motivoInvalido = authResult.motivo;
            if (motivoInvalido === "limite_de_tentativas") {
              app.logger.warn({ sessionId: session.id, restauranteId }, "Manager auth rate limit exceeded");
              return await reply.code(429).send({ error: "Muitas tentativas. Tente novamente em 15 minutos." });
            } else {
              app.logger.warn({ sessionId: session.id, restauranteId }, "Manager auth failed");
              return await reply.code(403).send({ error: "Autorização inválida" });
            }
          }
          autorizadorGerente = { id: authResult.id, nome: authResult.nome, role: authResult.role };
          app.logger.info({ managerId: authResult.id, managerName: authResult.nome }, "Manager authorization validated");
        }

        const resultado = await cancelarComanda(app, {
          restauranteId,
          comandaId: request.params.id,
          motivo: request.body.motivo as any,
          detalhe,
          canceladoPor: { id: session.id, nome: session.name, role: session.role },
          autorizadorGerente,
        });

        if (resultado.tipo !== "cancelada") {
          switch (resultado.tipo) {
            case "nao_encontrada":
              return await reply.code(404).send({ error: "Comanda não encontrada" });
            case "delivery":
              return await reply.code(409).send({ error: "Pedido de delivery: use a tela de Delivery." });
            case "nao_aberta":
              return await reply.code(409).send({ error: "Só é possível cancelar uma comanda aberta." });
            case "sem_permissao":
              return await reply.code(403).send({ error: "Sem permissão para cancelar comandas." });
            case "so_propria_comanda":
              return await reply.code(403).send({ error: "Você só pode cancelar suas próprias comandas." });
            case "item_entregue":
              return await reply.code(409).send({ error: "Comanda com item já entregue: deve ser paga e encerrada normalmente, não cancelada." });
            case "requer_gestor":
              return await reply.code(403).send({ error: "Comanda com itens em preparo ou prontos: o gerente precisa autorizar o cancelamento com e-mail e senha." });
            case "pagamento_confirmado":
              return await reply.code(409).send({ error: "Comanda com pagamento confirmado: o reembolso é manual e deve ser processado antes do cancelamento." });
          }
        }

        app.logger.info({ comandaId: resultado.comandaId, itensCancelados: resultado.itensCancelados, itensPerda: resultado.itensPerda }, "Comanda cancelled successfully");

        return await reply.code(200).send({
          id: resultado.comandaId,
          mesa_id: resultado.mesaId,
          mesa_numero: resultado.mesaNumero,
          ...camposNumeroPedido({ id: resultado.comandaId, numeroPedido: resultado.numeroPedido }),
          garcom_id: resultado.garcomId,
          status: resultado.status,
          total: resultado.total,
          closed_at: resultado.closedAt.toISOString(),
          created_at: resultado.createdAt.toISOString(),
          itens_cancelados: resultado.itensCancelados,
          itens_perda: resultado.itensPerda,
          autorizado_por_nome: resultado.autorizadoPorNome,
        });
      } catch (error) {
        app.logger.error({ err: error }, "Failed to cancel comanda");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  // DELETE /api/comandas/:id - Delete a comanda and all its pedidos
  app.fastify.delete<{ Params: { id: string } }>(
    "/api/comandas/:id",
    {
      schema: {
        description: "Delete a comanda and all its pedidos",
        tags: ["comandas"],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
        },
        response: {
          204: { description: "Comanda deleted successfully" },
          401: { type: "object", properties: { error: { type: "string" } } },
          403: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
          409: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const session = await customRequireAuth(app, request, reply);
      if (!session) return;

      try {
        app.logger.info({ comandaId: request.params.id }, "Deleting comanda");
        const restauranteId = requireTenant(session);

        const existing = await app.db
          .select()
          .from(schema.comandas)
          .where(and(eq(schema.comandas.id, request.params.id), eq(schema.comandas.restauranteId, restauranteId)));

        if (!existing.length) {
          app.logger.warn({ comandaId: request.params.id }, "Comanda not found");
          return await reply.code(404).send({ error: "Comanda não encontrada" });
        }

        const comanda = existing[0];

        // Role check
        const userRole = session.role?.toLowerCase() ?? "";
        if (userRole === "cozinheiro" || userRole === "kitchen") {
          return await reply.code(403).send({ error: "Sem permissão para excluir comandas." });
        }
        if (userRole === "garcom") {
          if (comanda.garcomId !== session.id) {
            return await reply.code(403).send({ error: "Você só pode excluir suas próprias comandas." });
          }
        }
        // gerente, administrador, admin can delete any comanda of the tenant

        // Status check
        if (comanda.status !== 'aberta') {
          return await reply.code(409).send({ error: "Só é possível excluir uma comanda aberta." });
        }

        // Items check: count non-cancelled pedidos
        const activeItemsResult = await (app.db as any).execute(
          sql`SELECT COUNT(*) as count FROM pedidos WHERE comanda_id = ${request.params.id} AND status <> 'cancelado'`
        ) as any[];
        const activeItemsCount = Number(activeItemsResult[0]?.count ?? 0);
        if (activeItemsCount > 0) {
          return await reply.code(409).send({ error: "Não é possível excluir uma comanda com itens. Cancele os itens primeiro." });
        }

        // Cancelled items check: comanda with cancelled pedidos cannot be deleted (loss record preservation)
        const cancelledItemsResult = await (app.db as any).execute(
          sql`SELECT COUNT(*) as count FROM pedidos WHERE comanda_id = ${request.params.id} AND restaurante_id = ${restauranteId} AND status = 'cancelado'`
        ) as any[];
        const cancelledItemsCount = Number(cancelledItemsResult[0]?.count ?? 0);
        if (cancelledItemsCount > 0) {
          return await reply.code(409).send({ error: "Esta comanda tem itens cancelados que ficam registrados como perda e não podem ser apagados. Use \"Encerrar sem consumo\" para encerrar a comanda." });
        }

        // Delete pedidos and comanda and, na mesma transação, libera a mesa só se não restar
        // outra comanda aberta nela (regra única em services/liberar-mesa.ts)
        app.logger.debug({ comandaId: request.params.id }, "Deleting pedidos for comanda");
        await (app.db as any).transaction(async (tx: any) => {
          await tx
            .delete(schema.pedidos)
            .where(and(eq(schema.pedidos.comandaId, request.params.id), eq(schema.pedidos.restauranteId, restauranteId)));

          await tx
            .delete(schema.comandas)
            .where(and(eq(schema.comandas.id, request.params.id), eq(schema.comandas.restauranteId, restauranteId)));

          await liberarMesaSeVazia(tx, comanda.mesaId, restauranteId);
        });

        app.logger.info({ comandaId: request.params.id }, "Comanda deleted successfully");

        return await reply.code(204).send();
      } catch (error) {
        app.logger.error({ err: error, comandaId: request.params.id }, "Failed to delete comanda");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  // PATCH /api/pedidos/:id/observacao - Update pedido observacao
  interface UpdateObservacaoBody {
    observacao: string;
  }

  app.fastify.patch<{ Params: { id: string }; Body: UpdateObservacaoBody }>(
    "/api/pedidos/:id/observacao",
    {
      schema: {
        description: "Update observacao for a pedido",
        tags: ["pedidos"],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
        },
        body: {
          type: "object",
          required: ["observacao"],
          properties: {
            observacao: { type: "string" },
          },
        },
        response: {
          200: {
            description: "Pedido updated successfully",
            type: "object",
            properties: {
              id: { type: "string", format: "uuid" },
              comanda_id: { type: "string", format: "uuid" },
              prato_id: { type: "string", format: "uuid" },
              quantidade: { type: "number" },
              preco_unitario: { type: "string" },
              observacao: { type: "string" },
              status: { type: "string" },
              created_at: { type: "string", format: "date-time" },
            },
            additionalProperties: true,
          },
          401: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: UpdateObservacaoBody }>,
      reply: FastifyReply
    ) => {
      const session = await customRequireAuth(app, request, reply);
      if (!session) return;

      try {
        app.logger.info({ pedidoId: request.params.id }, "Updating pedido observacao");
        const restauranteId = requireTenant(session);

        // Validate observacao length
        if (request.body.observacao.length > 300) {
          return await reply.code(400).send({ error: "A observação não pode ter mais de 300 caracteres." });
        }

        // Fetch pedido joining comanda for tenant isolation
        const pedidoResult = await app.db
          .select({
            id: schema.pedidos.id,
            comandaId: schema.pedidos.comandaId,
            pratoId: schema.pedidos.pratoId,
            quantidade: schema.pedidos.quantidade,
            precoUnitario: schema.pedidos.precoUnitario,
            observacao: schema.pedidos.observacao,
            status: schema.pedidos.status,
            createdAt: schema.pedidos.createdAt,
            comandaStatus: schema.comandas.status,
          })
          .from(schema.pedidos)
          .innerJoin(schema.comandas, eq(schema.pedidos.comandaId, schema.comandas.id))
          .where(and(eq(schema.pedidos.id, request.params.id), eq(schema.comandas.restauranteId, restauranteId)))
          .limit(1);

        if (!pedidoResult.length) {
          app.logger.warn({ pedidoId: request.params.id }, "Pedido not found");
          return await reply.code(404).send({ error: "Pedido não encontrado" });
        }

        const pedido = pedidoResult[0];

        if (pedido.status !== 'pendente') {
          return await reply.code(400).send({ error: "Só é possível alterar a observação de um item pendente." });
        }

        if (pedido.comandaStatus !== 'aberta') {
          return await reply.code(400).send({ error: "Só é possível alterar a observação de uma comanda aberta." });
        }

        const [updated] = await app.db
          .update(schema.pedidos)
          .set({
            observacao: request.body.observacao,
          })
          .where(and(eq(schema.pedidos.id, request.params.id), eq(schema.pedidos.restauranteId, restauranteId)))
          .returning();

        app.logger.info({ pedidoId: updated.id }, "Pedido observacao updated successfully");

        return await reply.code(200).send({
          id: updated.id,
          comanda_id: updated.comandaId,
          prato_id: updated.pratoId,
          quantidade: updated.quantidade,
          preco_unitario: updated.precoUnitario,
          observacao: updated.observacao,
          status: updated.status,
          created_at: updated.createdAt.toISOString(),
        });
      } catch (error) {
        app.logger.error({ err: error, pedidoId: request.params.id }, "Failed to update pedido observacao");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  // GET /api/mesas/:id/comanda - Get the current open comanda for a mesa
  // (devolve UMA comanda: a mais recente. No modo "individual" use GET /api/mesas/:id/comandas)
  app.fastify.get<{ Params: { id: string } }>(
    "/api/mesas/:id/comanda",
    {
      schema: {
        description: "Get the current open comanda for a mesa with its pedidos",
        tags: ["mesas"],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
        },
        response: {
          200: {
            type: "object",
            properties: {
              comanda: {
                type: "object",
                properties: {
                  id: { type: "string", format: "uuid" },
                  mesa_id: { type: "string", format: "uuid" },
                  mesa_numero: { type: "number" },
                  garcom_id: { type: "string" },
                  garcom_nome: { type: "string" },
                  garcom_email: { type: "string" },
                  rotulo: { type: ["string", "null"] },
                  numero_pedido: { type: ["integer", "null"] },
                  numero_pedido_exibicao: { type: "string" },
                  status: { type: "string" },
                  total: { type: "string" },
                  created_at: { type: "string", format: "date-time" },
                  desconto_valor: { type: "number" },
                  desconto_tipo: { type: ["string", "null"] },
                  desconto_motivo: { type: ["string", "null"] },
                  pedidos: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        id: { type: "string", format: "uuid" },
                        prato_id: { type: "string", format: "uuid" },
                        prato_nome: { type: "string" },
                        prato_descricao: { type: "string" },
                        prato_imagem: { type: "string" },
                        quantidade: { type: "number" },
                        preco_unitario: { type: "string" },
                        observacao: { type: "string" },
                        status: { type: "string" },
                        created_at: { type: "string", format: "date-time" },
                      },
                      additionalProperties: true,
                    },
                  },
                },
              },
            },
          },
          401: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const session = await customRequireAuth(app, request, reply);
      if (!session) return;

      try {
        const mesaId = request.params.id;
        const restauranteId = requireTenant(session);
        app.logger.info({ mesaId }, "Fetching current open comanda for mesa");

        // Validate that mesa exists and belongs to tenant
        const mesaExists = await app.db
          .select({ id: schema.mesas.id })
          .from(schema.mesas)
          .where(and(eq(schema.mesas.id, mesaId as any), eq(schema.mesas.restauranteId, restauranteId)));

        if (!mesaExists.length) {
          app.logger.warn({ mesaId }, "Mesa not found");
          return await reply.code(404).send({ error: "Mesa não encontrada" });
        }

        // Query to find the most recent open comanda with dynamic total calculation
        const comandaQuery = sql`
          SELECT
            c.id,
            c.mesa_id,
            c.mesa_numero,
            c.garcom_id,
            c.rotulo,
            c.numero_pedido,
            c.status,
            c.created_at,
            c.desconto_valor,
            c.desconto_tipo,
            c.desconto_motivo,
            COALESCE(u.name, us.nome, 'Garçom') AS garcom_nome,
            COALESCE(u.email, us.email) AS garcom_email,
            COALESCE(SUM(p.quantidade * p.preco_unitario) FILTER (WHERE p.status <> 'cancelado'), 0)::float as total
          FROM comandas c
          LEFT JOIN "user" u ON u.id = c.garcom_id
          LEFT JOIN usuarios us ON us.id::text = c.garcom_id
          LEFT JOIN pedidos p ON p.comanda_id = c.id
          WHERE c.mesa_id = ${mesaId} AND c.status = 'aberta'
          GROUP BY c.id, c.mesa_id, c.mesa_numero, c.garcom_id, c.rotulo, c.numero_pedido, c.status, c.created_at, c.desconto_valor, c.desconto_tipo, c.desconto_motivo, u.name, u.email, us.nome, us.email
          ORDER BY c.created_at DESC
          LIMIT 1
        `;

        const comandaResult = await (app.db as any).execute(comandaQuery) as any[];

        if (!comandaResult || comandaResult.length === 0) {
          app.logger.info({ mesaId }, "No open comanda found for mesa");
          await reply.code(200).send({ comanda: null });
          return;
        }

        const comandaRow = comandaResult[0];

        // Extract ID - handle different column name variations from raw SQL
        let comandaId = comandaRow.comanda_id || comandaRow.id;
        if (!comandaId && Object.keys(comandaRow).length > 0) {
          // Try to find any UUID-like value in the first position (first column selected)
          const firstValue = Object.values(comandaRow)[0];
          if (typeof firstValue === 'string' && firstValue.match(/^[0-9a-f-]{36}$/i)) {
            comandaId = firstValue;
          }
        }

        if (!comandaId) {
          app.logger.error({ comandaRow, keys: Object.keys(comandaRow) }, "Could not extract comanda ID");
          return await reply.code(500).send({ error: "Failed to retrieve comanda" });
        }

        // Query to get pedidos for this comanda
        const pedidosQuery = sql`
          SELECT
            p.id,
            p.prato_id,
            p.quantidade,
            p.preco_unitario::float as preco_unitario,
            p.observacao,
            p.status,
            p.created_at,
            pr.nome AS prato_nome,
            pr.descricao AS prato_descricao,
            pr.imagem_url AS prato_imagem,
            pr.imagem_chave AS prato_imagem_chave
          FROM pedidos p
          LEFT JOIN pratos pr ON p.prato_id = pr.id
          WHERE p.comanda_id = ${comandaId} AND p.restaurante_id = ${restauranteId}
          ORDER BY p.created_at ASC
        `;

        const pedidosResult = await (app.db as any).execute(pedidosQuery) as any[];

        app.logger.info({ comandaId, pedidoCount: pedidosResult.length }, "Comanda and pedidos retrieved");
        const urlsImagemMesa = await Promise.all(pedidosResult.map((p: any) => urlImagemDoPrato(app, p.prato_imagem, p.prato_imagem_chave)));

        await reply.code(200).send({
          comanda: {
            id: comandaId,
            mesa_id: comandaRow.mesa_id,
            mesa_numero: comandaRow.mesa_numero,
            garcom_id: comandaRow.garcom_id,
            garcom_nome: comandaRow.garcom_nome,
            garcom_email: comandaRow.garcom_email,
            rotulo: comandaRow.rotulo ?? null,
            ...camposNumeroPedido({ id: comandaId, numeroPedido: comandaRow.numero_pedido }),
            status: comandaRow.status,
            total: comandaRow.total,
            created_at: comandaRow.created_at ? new Date(comandaRow.created_at).toISOString() : null,
            desconto_valor: Number(comandaRow.desconto_valor || 0),
            desconto_tipo: comandaRow.desconto_tipo ?? null,
            desconto_motivo: comandaRow.desconto_motivo ?? null,
            pedidos: pedidosResult.map((p: any, idx: number) => ({
              id: p.id,
              prato_id: p.prato_id,
              prato_nome: p.prato_nome,
              prato_descricao: p.prato_descricao,
              prato_imagem: urlsImagemMesa[idx],
              quantidade: p.quantidade,
              preco_unitario: p.preco_unitario,
              observacao: p.observacao,
              status: p.status,
              created_at: p.created_at ? new Date(p.created_at).toISOString() : null,
            })),
          },
        });
        return;
      } catch (error) {
        app.logger.error({ err: error, mesaId: request.params.id }, "Failed to fetch comanda for mesa");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  // GET /api/mesas/:id/comandas - Lista TODAS as comandas abertas da mesa (modo "individual" tem várias)
  // Mesma regra de acesso de GET /api/mesas/:id/comanda: qualquer usuário autenticado do restaurante,
  // porque no atendimento da mesa o garçom precisa ver todas as comandas dela.
  app.fastify.get<{ Params: { id: string } }>(
    "/api/mesas/:id/comandas",
    {
      schema: {
        description: "List all open comandas of a mesa (with name, waiter, total and item count)",
        tags: ["mesas"],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
        },
        response: {
          200: {
            type: "object",
            properties: {
              mesa: {
                type: "object",
                properties: {
                  id: { type: "string", format: "uuid" },
                  numero: { type: "number" },
                  status: { type: "string" },
                },
              },
              modo_comanda: { type: "string", enum: ["mesa", "individual"] },
              comandas: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", format: "uuid" },
                    mesa_id: { type: "string", format: "uuid" },
                    mesa_numero: { type: ["number", "null"] },
                    rotulo: { type: ["string", "null"] },
                    numero_pedido: { type: ["integer", "null"] },
                    numero_pedido_exibicao: { type: "string" },
                    garcom_id: { type: ["string", "null"] },
                    garcom_nome: { type: "string" },
                    status: { type: "string" },
                    total: { type: "number" },
                    item_count: { type: "number" },
                    created_at: { type: ["string", "null"] },
                    desconto_valor: { type: "number" },
                    desconto_tipo: { type: ["string", "null"] },
                    desconto_motivo: { type: ["string", "null"] },
                  },
                },
              },
            },
          },
          401: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const session = await customRequireAuth(app, request, reply);
      if (!session) return;

      try {
        const mesaId = request.params.id;
        const restauranteId = requireTenant(session);

        const mesas = await app.db
          .select({ id: schema.mesas.id, numero: schema.mesas.numero, status: schema.mesas.status })
          .from(schema.mesas)
          .where(and(eq(schema.mesas.id, mesaId as any), eq(schema.mesas.restauranteId, restauranteId)));

        if (!mesas.length) {
          return await reply.code(404).send({ error: "Mesa não encontrada" });
        }

        const modos = await app.db
          .select({ modoComanda: schema.restaurante.modoComanda })
          .from(schema.restaurante)
          .where(eq(schema.restaurante.id, restauranteId))
          .limit(1);

        const resultado = (await (app.db as any).execute(sql`
          SELECT
            c.id,
            c.mesa_id,
            c.mesa_numero,
            c.rotulo,
            c.numero_pedido,
            c.garcom_id,
            c.status,
            c.created_at,
            c.desconto_valor,
            c.desconto_tipo,
            c.desconto_motivo,
            COALESCE(u.name, us.nome, 'Garçom') AS garcom_nome,
            COUNT(p.id) FILTER (WHERE p.status <> 'cancelado')::integer AS item_count,
            COALESCE(SUM(p.quantidade * p.preco_unitario) FILTER (WHERE p.status <> 'cancelado'), 0)::float AS total
          FROM comandas c
          LEFT JOIN "user" u ON u.id = c.garcom_id
          LEFT JOIN usuarios us ON us.id::text = c.garcom_id
          LEFT JOIN pedidos p ON p.comanda_id = c.id
          WHERE c.mesa_id = ${mesaId} AND c.restaurante_id = ${restauranteId} AND c.status = 'aberta'
          GROUP BY c.id, c.mesa_id, c.mesa_numero, c.rotulo, c.numero_pedido, c.garcom_id, c.status, c.created_at, c.desconto_valor, c.desconto_tipo, c.desconto_motivo, u.name, us.nome
          ORDER BY c.created_at ASC
        `)) as any;
        const linhas: any[] = Array.isArray(resultado) ? resultado : resultado?.rows ?? [];

        return await reply.code(200).send({
          mesa: { id: mesas[0].id, numero: mesas[0].numero, status: mesas[0].status },
          modo_comanda: modos[0]?.modoComanda ?? "mesa",
          comandas: linhas.map((c: any) => ({
            id: c.id,
            mesa_id: c.mesa_id,
            mesa_numero: c.mesa_numero ?? null,
            rotulo: c.rotulo ?? null,
            ...camposNumeroPedido({ id: c.id, numeroPedido: c.numero_pedido }),
            garcom_id: c.garcom_id ?? null,
            garcom_nome: c.garcom_nome,
            status: c.status,
            total: Number(c.total),
            item_count: Number(c.item_count),
            created_at: c.created_at ? new Date(c.created_at).toISOString() : null,
            desconto_valor: Number(c.desconto_valor || 0),
            desconto_tipo: c.desconto_tipo ?? null,
            desconto_motivo: c.desconto_motivo ?? null,
          })),
        });
      } catch (error) {
        app.logger.error({ err: error, mesaId: request.params.id }, "Failed to list comandas of mesa");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  // GET /api/mesas/:id/historico - Get full historical data for a mesa
  app.fastify.get<{ Params: { id: string } }>(
    "/api/mesas/:id/historico",
    {
      schema: {
        description: "Get full historical data for a mesa (archived and active comandas with pedidos)",
        tags: ["mesas"],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
        },
        response: {
          200: {
            type: "object",
            properties: {
              mesa: {
                type: "object",
                properties: {
                  id: { type: "string", format: "uuid" },
                  numero: { type: "number" },
                  status: { type: "string" },
                  capacidade: { type: "number" },
                },
              },
              resumo: {
                type: "object",
                properties: {
                  total_arrecadado: { type: "number" },
                  total_comandas: { type: "number" },
                  total_pedidos: { type: "number" },
                  top_pratos: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        prato_nome: { type: "string" },
                        total_quantidade: { type: "number" },
                        total_receita: { type: "number" },
                      },
                    },
                  },
                },
              },
              comandas: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", format: "uuid" },
                    status: { type: "string" },
                    rotulo: { type: "string", nullable: true },
                    numero_pedido: { type: ["integer", "null"] },
                    numero_pedido_exibicao: { type: "string" },
                    total: { type: "number" },
                    subtotal: { type: "number" },
                    gorjeta: { type: "number" },
                    garcom_id: { type: ["string", "null"] },
                    garcom_nome: { type: "string" },
                    created_at: { type: "string", format: "date-time", nullable: true },
                    closed_at: { type: "string", format: "date-time", nullable: true },
                    source: { type: "string", enum: ["historico", "ativa"] },
                    pedidos: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "string", format: "uuid" },
                          prato_nome: { type: "string" },
                          quantidade: { type: "number" },
                          preco_unitario: { type: "number" },
                          observacao: { type: ["string", "null"] },
                          status: { type: "string" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          401: { type: "object", properties: { error: { type: "string" } } },
          404: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const session = await customRequireAuth(app, request, reply);
      if (!session) return;

      try {
        const mesaId = request.params.id;
        const restauranteId = requireTenant(session);
        app.logger.info({ mesaId }, "Fetching historical data for mesa");

        // Step 1: Fetch mesa with tenant isolation
        const mesaResult = await app.db
          .select()
          .from(schema.mesas)
          .where(and(eq(schema.mesas.id, mesaId), eq(schema.mesas.restauranteId, restauranteId)))
          .limit(1);

        if (!mesaResult.length) {
          return await reply.code(404).send({ error: "Mesa não encontrada" });
        }

        const mesa = mesaResult[0];

        // Step 2: Fetch archived comandas with garcom names via LEFT JOIN
        const archivedComandasResult = await (app.db as any).execute(
          sql`
            SELECT
              ch.id, ch.mesa_id, ch.mesa_numero, ch.garcom_id, ch.status, ch.rotulo, ch.numero_pedido,
              ch.total, ch.subtotal, ch.gorjeta,
              ch.created_at, ch.closed_at, ch.archived_at,
              COALESCE(u.name, 'Não informado') as garcom_nome
            FROM comandas_historico ch
            LEFT JOIN "user" u ON u.id = ch.garcom_id
            WHERE ch.mesa_id = ${mesaId}
              AND ch.restaurante_id = ${restauranteId}
            ORDER BY ch.created_at DESC
          `
        ) as any[];

        // Step 3: Fetch active comandas with garcom names via LEFT JOIN
        const activeComandasResult = await (app.db as any).execute(
          sql`
            SELECT
              c.id, c.mesa_id, c.mesa_numero, c.garcom_id, c.status, c.rotulo, c.numero_pedido,
              c.total, c.subtotal, c.gorjeta,
              c.created_at, c.closed_at,
              COALESCE(u.name, 'Não informado') as garcom_nome
            FROM comandas c
            LEFT JOIN "user" u ON u.id = c.garcom_id
            WHERE c.mesa_id = ${mesaId}
              AND c.restaurante_id = ${restauranteId}
            ORDER BY c.created_at DESC
          `
        ) as any[];

        // Collect all comanda IDs for the query below
        const archivedComandasIds = archivedComandasResult.map((c) => c.id);
        const activeComandasIds = activeComandasResult.map((c) => c.id);

        // Step 4: Fetch archived pedidos
        let archivedPedidosMap: Record<string, any[]> = {};
        if (archivedComandasIds.length > 0) {
          const archivedPedidosResult = await app.db
            .select()
            .from(schema.pedidosHistorico)
            .where(inArray(schema.pedidosHistorico.comandaId, archivedComandasIds));

          for (const pedido of archivedPedidosResult) {
            if (!archivedPedidosMap[pedido.comandaId]) {
              archivedPedidosMap[pedido.comandaId] = [];
            }
            archivedPedidosMap[pedido.comandaId].push({
              id: pedido.id,
              prato_nome: pedido.pratoNome,
              quantidade: pedido.quantidade,
              preco_unitario: parseFloat(pedido.precoUnitario || "0"),
              observacao: pedido.observacao,
              status: pedido.status,
            });
          }
        }

        // Step 5: Fetch active pedidos with prato info
        let activePedidosMap: Record<string, any[]> = {};
        if (activeComandasIds.length > 0) {
          const activePedidosResult = await app.db
            .select({
              id: schema.pedidos.id,
              comandaId: schema.pedidos.comandaId,
              quantidade: schema.pedidos.quantidade,
              precoUnitario: schema.pedidos.precoUnitario,
              observacao: schema.pedidos.observacao,
              status: schema.pedidos.status,
              pratoNome: schema.pratos.nome,
            })
            .from(schema.pedidos)
            .leftJoin(schema.pratos, eq(schema.pedidos.pratoId, schema.pratos.id))
            .where(inArray(schema.pedidos.comandaId, activeComandasIds));

          for (const pedido of activePedidosResult) {
            if (!activePedidosMap[pedido.comandaId]) {
              activePedidosMap[pedido.comandaId] = [];
            }
            activePedidosMap[pedido.comandaId].push({
              id: pedido.id,
              prato_nome: pedido.pratoNome || "N/A",
              quantidade: pedido.quantidade,
              preco_unitario: parseFloat(pedido.precoUnitario || "0"),
              observacao: pedido.observacao,
              status: pedido.status,
            });
          }
        }

        // Step 6: Merge and tag comandas, sort by created_at DESC
        const allComandasWithSource = [
          ...archivedComandasResult.map((c) => ({
            ...c,
            source: "historico" as const,
          })),
          ...activeComandasResult.map((c) => ({
            ...c,
            source: "ativa" as const,
          })),
        ];

        allComandasWithSource.sort((a, b) => {
          const dateA = new Date(a.created_at).getTime();
          const dateB = new Date(b.created_at).getTime();
          return dateB - dateA; // DESC order
        });

        // Build comandas response with pedidos
        const comandasResponse = allComandasWithSource.map((comanda) => {
          const pedidos =
            comanda.source === "historico"
              ? archivedPedidosMap[comanda.id] || []
              : activePedidosMap[comanda.id] || [];

          const closedAtField = comanda.source === "historico" ? comanda.archived_at : comanda.closed_at;

          return {
            id: comanda.id,
            status: comanda.status,
            rotulo: comanda.rotulo ?? null,
            ...camposNumeroPedido({ id: comanda.id, numeroPedido: comanda.numero_pedido }),
            total: parseFloat(comanda.total || "0"),
            subtotal: parseFloat(comanda.subtotal || "0"),
            gorjeta: parseFloat(comanda.gorjeta || "0"),
            garcom_id: comanda.garcom_id || null,
            garcom_nome: comanda.garcom_nome,
            created_at: comanda.created_at ? new Date(comanda.created_at).toISOString() : null,
            closed_at: closedAtField ? new Date(closedAtField).toISOString() : null,
            source: comanda.source,
            pedidos,
          };
        });

        // Step 9: Compute resumo (using GREATEST(subtotal, total) for revenue)
        const totalArrecadado =
          archivedComandasResult.reduce((sum, c) => sum + Math.max(parseFloat(c.subtotal || "0"), parseFloat(c.total || "0")), 0) +
          activeComandasResult.reduce((sum, c) => sum + Math.max(parseFloat(c.subtotal || "0"), parseFloat(c.total || "0")), 0);

        const totalComandasCount = archivedComandasResult.length + activeComandasResult.length;

        const totalPedidosCount =
          Object.values(archivedPedidosMap).reduce((sum, pedidos) => sum + pedidos.length, 0) +
          Object.values(activePedidosMap).reduce((sum, pedidos) => sum + pedidos.length, 0);

        // Compute top_pratos from both archived and active pedidos
        let topPratosMap: Record<string, { total_quantidade: number; total_receita: number }> = {};

        // Aggregate from archived pedidos
        for (const pedido of Object.values(archivedPedidosMap).flat()) {
          const pratoNome = pedido.prato_nome;
          if (!topPratosMap[pratoNome]) {
            topPratosMap[pratoNome] = { total_quantidade: 0, total_receita: 0 };
          }
          topPratosMap[pratoNome].total_quantidade += pedido.quantidade;
          topPratosMap[pratoNome].total_receita += pedido.quantidade * pedido.preco_unitario;
        }

        // Aggregate from active pedidos
        for (const pedido of Object.values(activePedidosMap).flat()) {
          const pratoNome = pedido.prato_nome;
          if (!topPratosMap[pratoNome]) {
            topPratosMap[pratoNome] = { total_quantidade: 0, total_receita: 0 };
          }
          topPratosMap[pratoNome].total_quantidade += pedido.quantidade;
          topPratosMap[pratoNome].total_receita += pedido.quantidade * pedido.preco_unitario;
        }

        // Convert to array, sort by total_quantidade DESC, take top 10
        const topPratos = Object.entries(topPratosMap)
          .map(([prato_nome, data]) => ({
            prato_nome,
            total_quantidade: data.total_quantidade,
            total_receita: parseFloat(data.total_receita.toFixed(2)),
          }))
          .sort((a, b) => b.total_quantidade - a.total_quantidade)
          .slice(0, 10);

        app.logger.info(
          {
            mesaId,
            archivedComandasCount: archivedComandasResult.length,
            activeComandasCount: activeComandasResult.length,
            totalArrecadado,
            topPratosCount: topPratos.length,
          },
          "Historical data retrieved successfully"
        );

        return await reply.code(200).send({
          mesa: {
            id: mesa.id,
            numero: mesa.numero,
            status: mesa.status,
            capacidade: mesa.capacidade,
          },
          resumo: {
            total_arrecadado: totalArrecadado,
            total_comandas: totalComandasCount,
            total_pedidos: totalPedidosCount,
            top_pratos: topPratos,
          },
          comandas: comandasResponse,
        });
      } catch (error) {
        app.logger.error({ err: error, mesaId: request.params.id }, "Failed to fetch mesa historico");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  // GET /api/cozinha/comandas - Get active comandas for kitchen display (requires authentication)
  app.fastify.get(
    "/api/cozinha/comandas",
    {
      schema: {
        description: "Get all comandas for kitchen display system (requires authentication)",
        tags: ["cozinha"],
        querystring: {
          type: "object",
          properties: {
            ativas: { type: "string", enum: ["true", "false"], description: "Filter only active comandas" },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              comandas: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", format: "uuid" },
                    numero_comanda: { type: "string" },
                    numero_pedido: { type: ["integer", "null"] },
                    numero_pedido_exibicao: { type: "string" },
                    rotulo: { type: ["string", "null"] },
                    mesa_numero: { type: "number" },
                    created_at: { type: "string", format: "date-time" },
                    garcom_id: { type: "string" },
                    garcom_nome: { type: "string" },
                    status: { type: "string" },
                    total: { type: "string" },
                    total_itens: { type: "number" },
                    tipo: { type: "string" },
                    desconto_valor: { type: "number" },
                    desconto_tipo: { type: ["string", "null"] },
                    desconto_motivo: { type: ["string", "null"] },
                    entrega_cliente_nome: { type: "string" },
                    entrega_bairro: { type: "string" },
                    entrega_observacao: { type: "string" },
                    entrega_tempo_estimado: { type: "number" },
                    entrega_horario_limite: { type: "string" },
                    pedidos: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "string", format: "uuid" },
                          prato_nome: { type: "string" },
                          tempo_preparo_min: { type: "number" },
                          quantidade: { type: "number" },
                          status: { type: "string" },
                          observacao: { type: "string" },
                          created_at: { type: "string", format: "date-time" },
                          iniciado_em: { type: "string", format: "date-time", nullable: true },
                          pronto_em: { type: "string", format: "date-time", nullable: true },
                        },
                        additionalProperties: true,
                      },
                    },
                  },
                  additionalProperties: true,
                },
              },
            },
          },
          401: { type: "object", properties: { error: { type: "string" } } },
          500: { type: "object", properties: { error: { type: "string" } } },
        },
      },
    },
    async (request: FastifyRequest<{ Querystring: { ativas?: string } }>, reply: FastifyReply) => {
      const authUser = await customRequireAuth(app, request, reply);
      if (!authUser) return;

      try {
        const tenantId = authUser.restauranteId;
        const filtrarAtivas = (request.query as any).ativas === "true";
        app.logger.info({ tenantId, filtrarAtivas }, "Fetching comandas for kitchen display");

        let comandasQuery;
        let pedidosQuery;

        if (filtrarAtivas) {
          // Query for active comandas only
          comandasQuery = sql`
            SELECT
              c.id,
              c.numero_pedido,
              c.rotulo,
              c.mesa_numero,
              c.garcom_id,
              c.status,
              c.total,
              c.created_at,
              c.tipo,
              c.desconto_valor,
              c.desconto_tipo,
              c.desconto_motivo,
              COALESCE(u.nome, 'Não informado') as garcom_nome,
              e.cliente_nome   as entrega_cliente_nome,
              e.bairro         as entrega_bairro,
              e.observacao     as entrega_observacao,
              e.tempo_estimado as entrega_tempo_estimado,
              e.created_at     as entrega_created_at
            FROM comandas c
            LEFT JOIN usuarios u ON u.id::text = c.garcom_id
            LEFT JOIN LATERAL (
              SELECT cliente_nome, bairro, observacao, tempo_estimado, created_at
              FROM entregas
              WHERE comanda_id = c.id
                AND restaurante_id = c.restaurante_id
              ORDER BY created_at DESC
              LIMIT 1
            ) e ON true
            WHERE c.restaurante_id = ${tenantId}
              AND (
                (c.tipo <> 'delivery' AND c.status = 'aberta')
                OR
                (c.tipo = 'delivery' AND EXISTS (
                  SELECT 1 FROM entregas en
                  WHERE en.comanda_id = c.id
                    AND en.restaurante_id = c.restaurante_id
                    AND en.status NOT IN ('saiu_entrega', 'cancelada', 'entregue')
                ))
              )
              AND EXISTS (
                SELECT 1 FROM pedidos p2
                WHERE p2.comanda_id = c.id
                  AND p2.status IN ('pendente', 'em_preparo', 'pronto')
              )
            ORDER BY c.created_at DESC
          `;

          // Query for active pedidos only
          pedidosQuery = sql`
            SELECT
              p.id,
              p.comanda_id,
              COALESCE(pr.nome, 'Prato') as prato_nome,
              pr.tempo_preparo_min,
              p.quantidade,
              p.status,
              p.observacao,
              p.created_at,
              p.iniciado_em,
              p.pronto_em
            FROM pedidos p
            LEFT JOIN pratos pr ON pr.id = p.prato_id
            WHERE p.restaurante_id = ${tenantId}
              AND p.status IN ('pendente', 'em_preparo', 'pronto')
            ORDER BY p.created_at ASC
          `;
        } else {
          // Query to get all comandas for this tenant with garcom info from usuarios table
          comandasQuery = sql`
            SELECT
              c.id,
              c.numero_pedido,
              c.rotulo,
              c.mesa_numero,
              c.garcom_id,
              c.status,
              c.total,
              c.created_at,
              c.tipo,
              c.desconto_valor,
              c.desconto_tipo,
              c.desconto_motivo,
              COALESCE(u.nome, 'Não informado') as garcom_nome,
              e.cliente_nome   as entrega_cliente_nome,
              e.bairro         as entrega_bairro,
              e.observacao     as entrega_observacao,
              e.tempo_estimado as entrega_tempo_estimado,
              e.created_at     as entrega_created_at
            FROM comandas c
            LEFT JOIN usuarios u ON u.id::text = c.garcom_id
            LEFT JOIN LATERAL (
              SELECT cliente_nome, bairro, observacao, tempo_estimado, created_at
              FROM entregas
              WHERE comanda_id = c.id
                AND restaurante_id = c.restaurante_id
              ORDER BY created_at DESC
              LIMIT 1
            ) e ON true
            WHERE c.restaurante_id = ${tenantId}
            ORDER BY c.created_at DESC
          `;

          // Query to get all pedidos for this tenant with prato names
          pedidosQuery = sql`
            SELECT
              p.id,
              p.comanda_id,
              COALESCE(pr.nome, 'Prato') as prato_nome,
              pr.tempo_preparo_min,
              p.quantidade,
              p.status,
              p.observacao,
              p.created_at,
              p.iniciado_em,
              p.pronto_em
            FROM pedidos p
            LEFT JOIN pratos pr ON pr.id = p.prato_id
            WHERE p.restaurante_id = ${tenantId}
            ORDER BY p.created_at ASC
          `;
        }

        const comandasResult = await (app.db as any).execute(comandasQuery) as any[];
        const pedidosResult = await (app.db as any).execute(pedidosQuery) as any[];

        // Group pedidos by comanda_id for efficient lookup
        const pedidosByComandaId = new Map<string, any[]>();
        for (const pedido of pedidosResult) {
          const comandaId = pedido.comanda_id;
          if (!pedidosByComandaId.has(comandaId)) {
            pedidosByComandaId.set(comandaId, []);
          }
          pedidosByComandaId.get(comandaId)!.push(pedido);
        }

        app.logger.info({ tenantId, count: comandasResult.length }, "Comandas retrieved for kitchen display");

        // Transform results to the expected format
        const comandas = comandasResult.map((row: any) => {
          // Extract last 8 characters of UUID and uppercase it (equivalent to RIGHT(c.id::text, 8))
          const numeroComanda = formatarNumeroPedido(row.numero_pedido, String(row.id));

          // Get pedidos for this comanda
          const comandaPedidos = pedidosByComandaId.get(row.id) || [];
          const totalItens = comandaPedidos
            .filter((p) => p.status !== "cancelado")
            .reduce((sum, p) => sum + (Number(p.quantidade) || 0), 0);

          return {
            id: row.id,
            numero_comanda: numeroComanda,
            numero_pedido: row.numero_pedido ?? null,
            numero_pedido_exibicao: numeroComanda,
            rotulo: row.rotulo ?? null,
            mesa_numero: row.mesa_numero ? Number(row.mesa_numero) : null,
            created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
            garcom_id: row.garcom_id || null,
            garcom_nome: row.garcom_nome || "Não informado",
            status: row.status,
            total: row.total,
            total_itens: totalItens,
            tipo: row.tipo || "mesa",
            desconto_valor: Number(row.desconto_valor || 0),
            desconto_tipo: row.desconto_tipo ?? null,
            desconto_motivo: row.desconto_motivo ?? null,
            entrega_cliente_nome: row.entrega_cliente_nome || null,
            entrega_bairro: row.entrega_bairro || null,
            entrega_observacao: row.entrega_observacao || null,
            entrega_tempo_estimado: row.entrega_tempo_estimado !== null && row.entrega_tempo_estimado !== undefined ? Number(row.entrega_tempo_estimado) : null,
            entrega_horario_limite: (row.entrega_created_at && row.entrega_tempo_estimado)
              ? new Date(new Date(row.entrega_created_at).getTime() + Number(row.entrega_tempo_estimado) * 60000).toISOString()
              : null,
            pedidos: comandaPedidos.map((p: any) => ({
              id: p.id,
              prato_nome: p.prato_nome || "Prato",
              tempo_preparo_min: p.tempo_preparo_min !== null && p.tempo_preparo_min !== undefined ? Number(p.tempo_preparo_min) : null,
              quantidade: Number(p.quantidade) || 0,
              status: p.status,
              observacao: p.observacao || null,
              created_at: p.created_at ? new Date(p.created_at).toISOString() : null,
              iniciado_em: p.iniciado_em ? new Date(p.iniciado_em).toISOString() : null,
              pronto_em: p.pronto_em ? new Date(p.pronto_em).toISOString() : null,
            })),
          };
        });

        return await reply.code(200).send({ comandas });
      } catch (error) {
        app.logger.error({ err: error }, "Failed to fetch comandas for kitchen");
        return await reply.code(500).send({ error: "Internal server error" });
      }
    }
  );
}
