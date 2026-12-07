// force rebuild v2
import { eq, and, inArray } from "drizzle-orm";
import type { FastifyRequest, FastifyReply } from "fastify";
import type { App } from "../index.js";
import { requireAuth as customRequireAuth, requireTenant, requireRole } from "../utils/auth.js";
import * as schema from "../db/schema/schema.js";
import { subtotalDaComanda, calcularTotalComandaMesaComDesconto } from "../services/total-comanda.js";
import { fecharComandaEmTransacao, registrarEPublicarFechamento } from "../services/fechamento-comanda.js";
import type { ResultadoFechamento } from "../services/fechamento-comanda.js";

// Pagamento de comanda (dinheiro, cartão, Pix) é sempre reconciliado manualmente pelo
// garçom — o restaurante usa a própria maquininha/chave Pix e o app só registra qual
// forma foi usada. Não há integração de pagamento nativa nesta rota; o Asaas só é
// usado para a cobrança da assinatura da plataforma (ver backend/src/routes/assinatura.ts).
//
// Fechamento automático: o pagamento que quita a conta fecha a comanda na MESMA transação
// (arquiva, libera a mesa), desde que nenhum item esteja pendente ou em preparo. Se ainda houver
// item na cozinha, o pagamento é registrado e a comanda continua aberta; a gestão cancela o item
// (perda, regra de cancelamento de sempre) e fecha pelo /fechar. Delivery e conta zerada ficam de fora.

// Itens que ainda dependem da cozinha. "pronto", "entregue" e "cancelado" não seguram o fechamento.
const STATUS_ITEM_NA_COZINHA = ["pendente", "em_preparo"] as const;
type FechamentoConcluido = Extract<ResultadoFechamento, { tipo: "fechada" }>;

export function registerPagamentoRoutes(app: App) {
  const db = app.db as any;

  // POST /api/comandas/:id/pagamentos — registrar pagamento
  app.fastify.post<{ Params: { id: string }; Body: { forma_pagamento: string; valor: number; troco?: number; referencia?: string } }>(
    "/api/comandas/:id/pagamentos",
    {
      schema: {
        params: { type: "object", properties: { id: { type: "string", format: "uuid" } }, required: ["id"] },
        body: {
          type: "object",
          properties: {
            forma_pagamento: { type: "string", enum: ["pix", "dinheiro", "cartao_credito", "cartao_debito", "vale_refeicao"] },
            valor: { type: "number", minimum: 0.01 },
            troco: { type: "number", minimum: 0 },
            referencia: { type: "string" },
            gorjeta: { type: "number", minimum: 0 },
          },
          required: ["forma_pagamento", "valor"],
        },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string }; Body: { forma_pagamento: string; valor: number; troco?: number; referencia?: string } }>, reply: FastifyReply) => {
      try {
        const authUser = await customRequireAuth(app, request, reply);
        if (!authUser) return;
        if (!(await requireRole(authUser, ["garcom", "gerente", "administrador", "admin"], reply))) return;
        const restauranteId = requireTenant(authUser);

        const result: { status: number; body: any; fechamento?: FechamentoConcluido } = await db.transaction(async (tx: any) => {
          // Verificar se comanda existe e pertence ao tenant
          const comanda = await tx.select({ id: schema.comandas.id, status: schema.comandas.status, total: schema.comandas.total, tipo: schema.comandas.tipo, descontoTipo: schema.comandas.descontoTipo, descontoValor: schema.comandas.descontoValor }).from(schema.comandas).where(and(eq(schema.comandas.id, request.params.id), eq(schema.comandas.restauranteId, restauranteId))).for("update");
          if (!comanda.length) {
            // Já arquivada como fechada (ex.: o pagamento anterior quitou e fechou; toque duplo)
            const jaFechada = await tx.select({ id: schema.comandasHistorico.id }).from(schema.comandasHistorico).where(and(eq(schema.comandasHistorico.id, request.params.id), eq(schema.comandasHistorico.restauranteId, restauranteId), eq(schema.comandasHistorico.status, "fechada")));
            if (jaFechada.length) return { status: 409, body: { error: "Esta comanda já foi encerrada.", comanda_fechada: true } };
            return { status: 404, body: { error: "Comanda não encontrada" } };
          }
          if (comanda[0].tipo === 'delivery') return { status: 400, body: { error: "Este é um pedido de delivery. Use a tela de Delivery." } };
          if (comanda[0].status !== "aberta") return { status: 400, body: { error: "Comanda não está aberta" } };

          const { forma_pagamento, valor, troco, referencia } = request.body;

          if (!isFinite(valor) || valor <= 0) {
            return { status: 400, body: { error: "O valor do pagamento deve ser um número maior que zero." } };
          }
          if (troco !== undefined && (!isFinite(troco) || troco < 0)) {
            return { status: 400, body: { error: "O troco deve ser um número maior ou igual a zero." } };
          }
          if (forma_pagamento === "vale_refeicao" && troco !== undefined && troco > 0) {
            return { status: 400, body: { error: "Vale-refeição não tem troco." } };
          }
          const _gorjetaCheck = (request.body as any).gorjeta;
          if (_gorjetaCheck !== undefined && (!isFinite(_gorjetaCheck) || _gorjetaCheck < 0)) {
            return { status: 400, body: { error: "A gorjeta deve ser um número maior ou igual a zero." } };
          }

          // Calcular total já pago
          const pagamentosExistentes = await tx.select({ valor: schema.pagamentos.valor }).from(schema.pagamentos).where(and(eq(schema.pagamentos.comandaId, request.params.id), eq(schema.pagamentos.status, "confirmado")));
          const totalPago = pagamentosExistentes.reduce((sum: number, p: any) => sum + parseFloat(p.valor), 0);
          const totalComanda = await subtotalDaComanda(tx, request.params.id);
          const restante = totalComanda - totalPago;

          // Considerar a gorjeta no cálculo do valor devido, sem persistir no total
          // da comanda. Quem soma a gorjeta ao total, uma única vez, é o /fechar —
          // gravar aqui inflava o total a cada pagamento (e compunha ainda mais em
          // contas divididas entre várias pessoas).
          const gorjetaBody = (request.body as any).gorjeta || 0;
          const { total: totalComandaFinal, descontoEfetivo } = calcularTotalComandaMesaComDesconto(totalComanda, gorjetaBody, comanda[0].descontoTipo, comanda[0].descontoValor);

          // Only validate overpayment if comanda has a total
          const restanteFinal = totalComandaFinal - totalPago;
          if (totalComandaFinal > 0 && valor > restanteFinal + 0.01) {
            return { status: 400, body: { error: `Valor excede o restante da comanda. Restante: R$ ${restanteFinal.toFixed(2)}` } };
          }

          // Todas as formas de pagamento (dinheiro, cartão, Pix) são reconciliação manual
          // do garçom e confirmam imediatamente — não há integração de gateway aqui.
          const statusPagamento = "confirmado";
          const confirmadoEm = new Date();

          const [pagamento] = await tx.insert(schema.pagamentos).values({
            comandaId: request.params.id,
            formaPagamento: forma_pagamento,
            status: statusPagamento,
            valor: valor.toString(),
            troco: (troco || 0).toString(),
            referencia: referencia || null,
            confirmadoEm,
            restauranteId,
          }).returning();

          // Fechamento automático: este pagamento quita a conta? (conta zerada não passa por aqui)
          const novoTotalPago = totalPago + valor;
          const quitada = totalComandaFinal > 0.01 && novoTotalPago >= totalComandaFinal - 0.01;
          let fechamento: FechamentoConcluido | undefined;
          let aguardandoItens = false;

          if (quitada) {
            const naCozinha = await tx
              .select({ id: schema.pedidos.id })
              .from(schema.pedidos)
              .where(and(
                eq(schema.pedidos.comandaId, request.params.id),
                eq(schema.pedidos.restauranteId, restauranteId),
                inArray(schema.pedidos.status, [...STATUS_ITEM_NA_COZINHA])
              ))
              .limit(1);

            if (naCozinha.length > 0) {
              // Pago, mas ainda há item na cozinha: a comanda continua aberta
              aguardandoItens = true;
            } else {
              const fechada = await fecharComandaEmTransacao(app, tx, {
                restauranteId,
                comandaId: request.params.id,
                gorjeta: gorjetaBody,
                fechadoPor: { id: authUser.id, nome: authUser.name, role: authUser.role },
              });
              if (fechada.tipo === "fechada") {
                fechamento = fechada;
              } else if (fechada.tipo === "itens_na_cozinha") {
                // Item entrou na cozinha entre a conferência e o fechamento: a comanda continua aberta, sem erro
                aguardandoItens = true;
              } else {
                // Não deve acontecer (a conta já foi conferida acima). O pagamento fica registrado
                // e o garçom ainda pode fechar pelo /fechar.
                app.logger.warn({ comandaId: request.params.id, desfecho: fechada.tipo }, "Pagamento quitou a conta mas o fechamento automático foi recusado");
              }
            }
          }

          return {
            status: 201,
            fechamento,
            body: {
              pagamento,
              comanda_fechada: !!fechamento,
              aguardando_itens: aguardandoItens,
              resumo: { total_comanda: totalComandaFinal, desconto_valor: descontoEfetivo, total_pago: totalPago + (statusPagamento === "confirmado" ? valor : 0), restante: restanteFinal - (statusPagamento === "confirmado" ? valor : 0) },
            },
          };
        });

        // Evento de tempo real só depois do commit
        if (result.fechamento) {
          registrarEPublicarFechamento(app, restauranteId, request.params.id, result.fechamento);
        }

        return await reply.code(result.status).send(result.body);
      } catch (err) {
        app.logger.error({ error: (err as any).message }, "Erro ao registrar pagamento");
        return await reply.code(500).send({ error: "Erro interno do servidor" });
      }
    }
  );

  // GET /api/comandas/:id/pagamentos — listar pagamentos de uma comanda
  app.fastify.get<{ Params: { id: string } }>(
    "/api/comandas/:id/pagamentos",
    {
      schema: {
        params: { type: "object", properties: { id: { type: "string", format: "uuid" } }, required: ["id"] },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      try {
        const authUser = await customRequireAuth(app, request, reply);
        if (!authUser) return;
        const restauranteId = requireTenant(authUser);

        const comanda = await db.select({ id: schema.comandas.id, tipo: schema.comandas.tipo }).from(schema.comandas).where(and(eq(schema.comandas.id, request.params.id), eq(schema.comandas.restauranteId, restauranteId)));
        if (!comanda.length) return await reply.code(404).send({ error: "Comanda não encontrada" });
        if (comanda[0].tipo === 'delivery') return await reply.code(400).send({ error: "Este é um pedido de delivery. Use a tela de Delivery." });

        const pagamentos = await db.select().from(schema.pagamentos).where(eq(schema.pagamentos.comandaId, request.params.id));

        const totalPago = pagamentos.filter((p: any) => p.status === "confirmado").reduce((sum: number, p: any) => sum + parseFloat(p.valor), 0);

        return await reply.code(200).send({ pagamentos, total_pago: totalPago });
      } catch (err) {
        app.logger.error({ error: (err as any).message }, "Erro ao listar pagamentos");
        return await reply.code(500).send({ error: "Erro interno do servidor" });
      }
    }
  );

  // DELETE /api/pagamentos/:id — cancelar pagamento pendente
  app.fastify.delete<{ Params: { id: string } }>(
    "/api/pagamentos/:id",
    {
      schema: {
        params: { type: "object", properties: { id: { type: "string", format: "uuid" } }, required: ["id"] },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      try {
        const authUser = await customRequireAuth(app, request, reply);
        if (!authUser) return;
        if (!(await requireRole(authUser, ["garcom", "gerente", "administrador", "admin"], reply))) return;
        const restauranteId = requireTenant(authUser);

        const pagamento = await db.select().from(schema.pagamentos).where(and(eq(schema.pagamentos.id, request.params.id), eq(schema.pagamentos.restauranteId, restauranteId)));
        if (!pagamento.length) return await reply.code(404).send({ error: "Pagamento não encontrado" });
        if (pagamento[0].status === "confirmado") return await reply.code(400).send({ error: "Pagamento já confirmado não pode ser cancelado" });

        await db.update(schema.pagamentos).set({ status: "cancelado" }).where(and(eq(schema.pagamentos.id, request.params.id), eq(schema.pagamentos.restauranteId, restauranteId)));

        return await reply.code(200).send({ success: true, message: "Pagamento cancelado" });
      } catch (err) {
        app.logger.error({ error: (err as any).message }, "Erro ao cancelar pagamento");
        return await reply.code(500).send({ error: "Erro interno do servidor" });
      }
    }
  );

  // POST /api/comandas/:id/divisao — calcular divisão da conta
  app.fastify.post<{ Params: { id: string }; Body: { tipo: string; num_pessoas?: number; gorjeta?: number; pessoas?: Array<{ nome: string; pedido_ids: string[] }> } }>(
    "/api/comandas/:id/divisao",
    {
      schema: {
        params: { type: "object", properties: { id: { type: "string", format: "uuid" } }, required: ["id"] },
        body: {
          type: "object",
          properties: {
            tipo: { type: "string", enum: ["igual", "por_itens"] },
            num_pessoas: { type: "number", minimum: 2 },
            gorjeta: { type: "number", minimum: 0 },
            pessoas: { type: "array" },
          },
          required: ["tipo"],
        },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string }; Body: { tipo: string; num_pessoas?: number; gorjeta?: number; pessoas?: Array<{ nome: string; pedido_ids: string[] }> } }>, reply: FastifyReply) => {
      try {
        const authUser = await customRequireAuth(app, request, reply);
        if (!authUser) return;
        const restauranteId = requireTenant(authUser);

        // Verificar comanda
        const comanda = await db.select({ id: schema.comandas.id, status: schema.comandas.status, total: schema.comandas.total, tipo: schema.comandas.tipo, descontoTipo: schema.comandas.descontoTipo, descontoValor: schema.comandas.descontoValor }).from(schema.comandas).where(and(eq(schema.comandas.id, request.params.id), eq(schema.comandas.restauranteId, restauranteId)));
        if (!comanda.length) return await reply.code(404).send({ error: "Comanda não encontrada" });
        if (comanda[0].tipo === 'delivery') return await reply.code(400).send({ error: "Este é um pedido de delivery. Use a tela de Delivery." });

        const totalComanda = await subtotalDaComanda(db, request.params.id);
        const gorjeta = request.body.gorjeta || 0;
        const { total: totalComGorjeta, descontoEfetivo } = calcularTotalComandaMesaComDesconto(totalComanda, gorjeta, comanda[0].descontoTipo, comanda[0].descontoValor);

        // Buscar pagamentos já feitos
        const pagamentosExistentes = await db.select({ valor: schema.pagamentos.valor }).from(schema.pagamentos).where(and(eq(schema.pagamentos.comandaId, request.params.id), eq(schema.pagamentos.status, "confirmado")));
        const totalPago = pagamentosExistentes.reduce((sum: number, p: any) => sum + parseFloat(p.valor), 0);
        const restante = totalComGorjeta - totalPago;

        // Check if total due is less than 0.01 (effectively free or cortesia)
        const totalSemCobranca = totalComGorjeta < 0.01;

        // Buscar todos os pedidos da comanda
        const pedidosDaComanda = await db.select({
          id: schema.pedidos.id,
          pratoId: schema.pedidos.pratoId,
          quantidade: schema.pedidos.quantidade,
          precoUnitario: schema.pedidos.precoUnitario,
          observacao: schema.pedidos.observacao,
          status: schema.pedidos.status,
        }).from(schema.pedidos).where(eq(schema.pedidos.comandaId, request.params.id));
        // Itens cancelados não entram na divisão
        const pedidos = pedidosDaComanda.filter((p: any) => p.status !== "cancelado");

        const { tipo } = request.body;

        if (tipo === "igual") {
          // Divisão igualitária
          const numPessoas = request.body.num_pessoas || 2;
          if (numPessoas < 2) return await reply.code(400).send({ error: "Número de pessoas deve ser pelo menos 2" });

          let divisao: any[];
          if (totalSemCobranca) {
            // Total é zero ou muito pequeno — sem cobrança
            divisao = Array.from({ length: numPessoas }, (_, i) => ({
              pessoa: i + 1,
              valor: 0,
            }));
          } else {
            const valorPorPessoa = Math.ceil(restante / numPessoas * 100) / 100;
            const ajuste = Math.round((valorPorPessoa * numPessoas - restante) * 100) / 100;

            divisao = Array.from({ length: numPessoas }, (_, i) => ({
              pessoa: i + 1,
              valor: i === numPessoas - 1 ? Math.round((valorPorPessoa - ajuste) * 100) / 100 : valorPorPessoa,
            }));
          }

          return await reply.code(200).send({
            tipo: "igual",
            total_comanda: totalComanda,
            desconto_valor: descontoEfetivo,
            gorjeta,
            total_com_gorjeta: totalComGorjeta,
            total_pago: totalPago,
            restante: totalSemCobranca ? 0 : restante,
            num_pessoas: numPessoas,
            divisao,
          });

        } else if (tipo === "por_itens") {
          // Divisão por itens
          const pessoas = request.body.pessoas;
          if (!pessoas || pessoas.length < 2) return await reply.code(400).send({ error: "Informe pelo menos 2 pessoas com seus pedido_ids" });

          // Mapear pedidos por ID
          const pedidoMap = new Map(pedidos.map((p: any) => [p.id, p]));

          // Calcular valor de cada pessoa
          const divisao = pessoas.map((pessoa: any) => {
            let subtotal = 0;
            const itens: any[] = [];

            for (const pedidoId of pessoa.pedido_ids) {
              const pedido = pedidoMap.get(pedidoId) as any;
              if (pedido) {
                const valor = parseFloat(pedido.precoUnitario) * pedido.quantidade;
                subtotal += valor;
                itens.push({ pedido_id: pedidoId, quantidade: pedido.quantidade, preco_unitario: parseFloat(pedido.precoUnitario), subtotal_item: valor });
              }
            }

            return { nome: pessoa.nome, itens, subtotal };
          });

          // Distribuir gorjeta e desconto proporcionalmente
          const totalItensAtribuidos = divisao.reduce((sum: number, d: any) => sum + d.subtotal, 0);
          const itensNaoAtribuidos = totalComanda - totalItensAtribuidos;

          const divisaoFinal = divisao.map((d: any) => {
            const proporcao = totalItensAtribuidos > 0 ? d.subtotal / totalItensAtribuidos : 1 / divisao.length;
            const gorjetaProporcional = Math.round(gorjeta * proporcao * 100) / 100;
            const rateiNaoAtribuido = Math.round(itensNaoAtribuidos * proporcao * 100) / 100;
            const descontoProporcional = Math.round(descontoEfetivo * proporcao * 100) / 100;

            let totalAPagar = 0;
            if (totalSemCobranca) {
              totalAPagar = 0;
            } else {
              totalAPagar = Math.round((d.subtotal + gorjetaProporcional + rateiNaoAtribuido - descontoProporcional) * 100) / 100;
            }

            return {
              nome: d.nome,
              itens: d.itens,
              subtotal_itens: d.subtotal,
              rateio_itens_nao_atribuidos: rateiNaoAtribuido,
              gorjeta_proporcional: gorjetaProporcional,
              desconto_proporcional: descontoProporcional,
              total_a_pagar: totalAPagar,
            };
          });

          return await reply.code(200).send({
            tipo: "por_itens",
            total_comanda: totalComanda,
            desconto_valor: descontoEfetivo,
            gorjeta,
            total_com_gorjeta: totalComGorjeta,
            total_pago: totalPago,
            restante: totalSemCobranca ? 0 : restante,
            itens_nao_atribuidos: itensNaoAtribuidos,
            num_pessoas: pessoas.length,
            divisao: divisaoFinal,
          });

        } else {
          return await reply.code(400).send({ error: "Tipo de divisão inválido. Use 'igual' ou 'por_itens'." });
        }
      } catch (err) {
        app.logger.error({ error: (err as any).message }, "Erro ao calcular divisão");
        return await reply.code(500).send({ error: "Erro interno do servidor" });
      }
    }
  );
}
