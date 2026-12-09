import {
  pgTable,
  uuid,
  text,
  timestamp,
  boolean,
  integer,
  bigserial,
  numeric,
  jsonb,
  pgEnum,
  unique,
  index,
  uniqueIndex,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { user } from "./auth-schema.js";

// Enums
export const mesaStatusEnum = pgEnum("mesa_status", ["disponivel", "ocupada", "reservada"]);
export const comandaStatusEnum = pgEnum("comanda_status", ["aberta", "fechada", "cancelada"]);
export const tipoComandaEnum = pgEnum("tipo_comanda", ["mesa", "delivery", "balcao"]);
export const entregaStatusEnum = pgEnum("entrega_status", ["pendente", "preparando", "saiu_entrega", "entregue", "cancelada"]);
export const pedidoStatusEnum = pgEnum("pedido_status", [
  "pendente",
  "em_preparo",
  "pronto",
  "entregue",
  "cancelado",
]);
export const formaPagamentoEnum = pgEnum("forma_pagamento", ["pix", "dinheiro", "cartao_credito", "cartao_debito", "vale_refeicao"]);
export const pagamentoStatusEnum = pgEnum("pagamento_status", ["pendente", "confirmado", "cancelado"]);
export const nfceStatusEnum = pgEnum("nfce_status", ["pendente", "processando", "autorizada", "rejeitada", "cancelada", "erro"]);
export const unidadeMedidaEnum = pgEnum("unidade_medida", ["kg", "g", "l", "ml", "un", "cx", "pct", "dz"]);
export const movimentacaoTipoEnum = pgEnum("movimentacao_tipo", ["entrada", "saida", "ajuste"]);
export const tipoDocumentoFiscalEnum = pgEnum("tipo_documento_fiscal", ["nfce", "nfe", "nfse"]);
export const regimeTributarioEnum = pgEnum("regime_tributario", ["simples_nacional", "simples_excesso", "regime_normal", "mei"]);
export const planoEnum = pgEnum("plano", ["trial", "basico", "profissional", "enterprise"]);
export const assinaturaStatusEnum = pgEnum("assinatura_status", ["trial", "ativa", "inadimplente", "cancelada", "expirada"]);
export const modoComandaEnum = pgEnum("modo_comanda", ["mesa", "individual"]);
export const reservaStatusEnum = pgEnum("reserva_status", ["confirmada", "sentada", "cancelada", "nao_compareceu"]);

// Restaurante (Restaurant information) - Define early since many tables reference it
export const restaurante = pgTable("restaurante", {
  // O id do restaurante É o CNPJ (14 dígitos, sem pontuação). Exceção: a plataforma interna
  // usa o id fixo "00000000000000" (não é um CNPJ válido, então nunca colide com um real).
  id: text("id").primaryKey(),
  nome: text("nome").notNull(),
  filial: text("filial"),
  endereco: text("endereco"),
  cnpj: text("cnpj"),
  plano: planoEnum("plano").default("trial").notNull(),
  assinaturaStatus: assinaturaStatusEnum("assinatura_status").default("trial").notNull(),
  assinaturaAsaasId: text("assinatura_asaas_id"),
  trialExpiraEm: timestamp("trial_expira_em", { withTimezone: true }),
  // === Dados fiscais (Tier 2B.1) ===
  inscricaoEstadual: text("inscricao_estadual"),
  inscricaoMunicipal: text("inscricao_municipal"),
  regimeTributario: regimeTributarioEnum("regime_tributario"),
  cnaePrincipal: text("cnae_principal"),
  cscToken: text("csc_token"),
  cscId: text("csc_id"),
  ambienteFocus: integer("ambiente_focus").default(2).notNull(),
  ncmPadrao: text("ncm_padrao").default("21069090").notNull(),
  // === Endereço estruturado (Tier 2B.1) ===
  cep: text("cep"),
  logradouro: text("logradouro"),
  numeroEndereco: text("numero_endereco"),
  complemento: text("complemento"),
  bairro: text("bairro"),
  codigoMunicipioIbge: integer("codigo_municipio_ibge"),
  uf: text("uf"),
  telefone: text("telefone"),
  email: text("email"),
  ativo: boolean("ativo").default(true).notNull(),
  // Como o restaurante controla o consumo: "mesa" (uma comanda por mesa) ou "individual" (várias comandas por mesa, cada uma com nome)
  modoComanda: modoComandaEnum("modo_comanda").default("mesa").notNull(),
  // Fuso horário do restaurante (nome IANA do Brasil) e se um administrador ou gerente já o definiu/confirmou
  fusoHorario: text("fuso_horario").default("America/Sao_Paulo").notNull(),
  fusoHorarioConfirmado: boolean("fuso_horario_confirmado").default(false).notNull(),
  // Impressora de rede da cozinha (IP e porta; 9100 é a porta padrão de impressoras térmicas)
  impressoraIp: text("impressora_ip"),
  impressoraPorta: integer("impressora_porta").default(9100),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// Mesas (Tables)
export const mesas = pgTable("mesas", {
  id: uuid("id").primaryKey().defaultRandom(),
  numero: integer("numero").notNull(),
  status: mesaStatusEnum("status").default("disponivel").notNull(),
  capacidade: integer("capacidade").default(4).notNull(),
  qrToken: text("qr_token"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
}, (table) => ({
  unqNumeroRestaurante: unique().on(table.numero, table.restauranteId),
  qrTokenUnique: uniqueIndex("mesas_qr_token_uq").on(table.qrToken),
}));

// Categorias
export const categorias = pgTable("categorias", {
  id: uuid("id").primaryKey().defaultRandom(),
  nome: text("nome").notNull(),
  descricao: text("descricao"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
});

// Categoria Pratos (Dish Categories)
export const categoriaPratos = pgTable("categoria_pratos", {
  id: uuid("id").primaryKey().defaultRandom(),
  nome: text("nome").notNull(),
  descricao: text("descricao"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
});

// Pratos (Dishes)
export const pratos = pgTable("pratos", {
  id: uuid("id").primaryKey().defaultRandom(),
  nome: text("nome").notNull(),
  descricao: text("descricao"),
  preco: numeric("preco", { precision: 10, scale: 2 }).notNull(),
  categoriaId: uuid("categoria_id").references(() => categorias.id, { onDelete: "set null" }),
  imagemUrl: text("imagem_url"),
  imagemChave: text("imagem_chave"),
  disponivel: boolean("disponivel").default(true).notNull(),
  tempoPreparoMinutos: integer("tempo_preparo_min"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  // === Campos fiscais (Tier 2B.1) ===
  ncm: text("ncm"),
  cfop: text("cfop").default("5102").notNull(),
  cest: text("cest"),
  unidadeComercial: text("unidade_comercial").default("UN").notNull(),
  origemMercadoria: integer("origem_mercadoria").default(0).notNull(),
  csosn: text("csosn"),
  cstIcms: text("cst_icms"),
  aliquotaIcms: numeric("aliquota_icms", { precision: 5, scale: 2 }),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
}, (table) => ({
  idxRestauranteId: index("idx_pratos_restaurante_id").on(table.restauranteId),
}));

// Comandas (Orders/Bills)
export const comandas = pgTable("comandas", {
  id: uuid("id").primaryKey().defaultRandom(),
  mesaId: uuid("mesa_id").references(() => mesas.id, { onDelete: "restrict" }),
  tipo: tipoComandaEnum("tipo").default("mesa").notNull(),
  mesaNumero: integer("mesa_numero"),
  garcomId: text("garcom_id"),
  status: comandaStatusEnum("status").default("aberta").notNull(),
  total: numeric("total", { precision: 10, scale: 2 }).default("0").notNull(),
  subtotal: numeric("subtotal", { precision: 10, scale: 2 }).default("0").notNull(),
  gorjeta: numeric("gorjeta", { precision: 10, scale: 2 }).default("0").notNull(),
  descontoValor: numeric("desconto_valor", { precision: 10, scale: 2 }).default("0").notNull(),
  descontoTipo: text("desconto_tipo"),
  descontoMotivo: text("desconto_motivo"),
  descontoMotivoDetalhe: text("desconto_motivo_detalhe"),
  descontoPorId: text("desconto_por_id"),
  descontoPorNome: text("desconto_por_nome"),
  descontoAplicadoPorNome: text("desconto_aplicado_por_nome"),
  descontoEm: timestamp("desconto_em", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
  // Nome da comanda (modo individual). Nulo no modo "mesa".
  rotulo: text("rotulo"),
  // Número de pedido curto e sequencial por restaurante (só para exibição; a chave continua sendo o uuid).
  // Nulo nas comandas antigas.
  numeroPedido: integer("numero_pedido"),
}, (table) => ({
  idxRestauranteIdStatusClosedAt: index("idx_comandas_restaurante_id_status_closed_at").on(table.restauranteId, table.status, table.closedAt),
  idxRestauranteIdCreatedAt: index("idx_comandas_restaurante_id_created_at").on(table.restauranteId, table.createdAt),
  uqRestauranteNumeroPedido: uniqueIndex("uq_comandas_restaurante_numero_pedido").on(table.restauranteId, table.numeroPedido).where(sql`${table.numeroPedido} IS NOT NULL`),
}));

// Contador do número de pedido: uma linha por restaurante (último número usado).
export const contadorNumeroPedido = pgTable("contador_numero_pedido", {
  restauranteId: text("restaurante_id").primaryKey().references(() => restaurante.id, { onDelete: "restrict" }),
  ultimoNumero: integer("ultimo_numero").default(0).notNull(),
});

// Pedidos (Order Items)
export const pedidos = pgTable("pedidos", {
  id: uuid("id").primaryKey().defaultRandom(),
  comandaId: uuid("comanda_id").notNull().references(() => comandas.id, { onDelete: "cascade" }),
  pratoId: uuid("prato_id").references(() => pratos.id, { onDelete: "set null" }),
  quantidade: integer("quantidade").default(1).notNull(),
  precoUnitario: numeric("preco_unitario", { precision: 10, scale: 2 }).notNull(),
  observacao: text("observacao"),
  status: pedidoStatusEnum("status").default("pendente").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
  // Cancelamento do item: preenchido só quando status = 'cancelado'.
  // canceladoAposInicio = true quando o item já estava em preparo ou pronto (conta como perda, não como venda).
  canceladoEm: timestamp("cancelado_em", { withTimezone: true }),
  canceladoPorId: text("cancelado_por_id"),
  canceladoPorNome: text("cancelado_por_nome"),
  canceladoPorRole: text("cancelado_por_role"),
  motivoCancelamento: text("motivo_cancelamento"),
  motivoCancelamentoDetalhe: text("motivo_cancelamento_detalhe"),
  canceladoAposInicio: boolean("cancelado_apos_inicio"),
  // Quem lançou o item (usuário logado). Itens antigos ficam vazios; no pedido pelo QR da mesa o id fica vazio.
  lancadoPorId: text("lancado_por_id"),
  lancadoPorNome: text("lancado_por_nome"),
  iniciadoEm: timestamp("iniciado_em", { withTimezone: true }),
  prontoEm: timestamp("pronto_em", { withTimezone: true }),
  // Estação de impressão da cozinha: quando saiu o ticket de produção do item e o ticket de CANCELADO.
  ticketImpressoEm: timestamp("ticket_impresso_em", { withTimezone: true }),
  ticketCancelamentoImpressoEm: timestamp("ticket_cancelamento_impresso_em", { withTimezone: true }),
  // Reserva do ticket para um único aparelho (vence em 60 segundos)
  ticketReservaEm: timestamp("ticket_reserva_em", { withTimezone: true }),
  ticketReservaDispositivo: text("ticket_reserva_dispositivo"),
  // Item já impresso que foi editado: o novo ticket sai marcado como ALTERADO
  ticketAlterado: boolean("ticket_alterado").default(false),
}, (table) => ({
  idxRestauranteIdComandaId: index("idx_pedidos_restaurante_id_comanda_id").on(table.restauranteId, table.comandaId),
  idxComandaId: index("idx_pedidos_comanda_id").on(table.comandaId),
}));

// Pagamentos (Payments)
export const pagamentos = pgTable("pagamentos", {
  id: uuid("id").primaryKey().defaultRandom(),
  comandaId: uuid("comanda_id").notNull().references(() => comandas.id, { onDelete: "cascade" }),
  formaPagamento: formaPagamentoEnum("forma_pagamento").notNull(),
  status: pagamentoStatusEnum("status").default("pendente").notNull(),
  valor: numeric("valor", { precision: 10, scale: 2 }).notNull(),
  troco: numeric("troco", { precision: 10, scale: 2 }).default("0").notNull(),
  pixTxId: text("pix_tx_id"),
  pixQrCode: text("pix_qr_code"),
  pixQrCodeBase64: text("pix_qr_code_base64"),
  referencia: text("referencia"),
  confirmadoEm: timestamp("confirmado_em", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
}, (table) => ({
  idxComandaId: index("idx_pagamentos_comanda_id").on(table.comandaId),
}));

// Profiles for users
export const profiles = pgTable("profiles", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  role: text("role").notNull().default("garcom"),
  name: text("name"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
});

// Usuarios (App-level user management, separate from auth users)
export const usuarios = pgTable("usuarios", {
  id: text("id").primaryKey(),
  nome: text("nome").notNull(),
  email: text("email").notNull().unique(),
  senhaHash: text("senha_hash"),
  role: text("role").notNull().default("garcom"),
  ativo: boolean("ativo").default(true).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
});

// Usuarios Session (for custom auth token management)
export const usuariosSession = pgTable("usuarios_session", {
  id: uuid("id").primaryKey().defaultRandom(),
  token: text("token").notNull().unique(),
  userId: text("user_id").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
});

// Password Reset Tokens (for password reset flow)
export const passwordResetTokens = pgTable("password_reset_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  usuarioId: text("usuario_id").notNull().references(() => usuarios.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// Comandas Historico (Archived Orders)
export const comandasHistorico = pgTable("comandas_historico", {
  id: uuid("id").primaryKey(),
  mesaId: uuid("mesa_id"),
  mesaNumero: integer("mesa_numero"),
  garcomId: text("garcom_id"),
  status: text("status").notNull(),
  total: numeric("total", { precision: 10, scale: 2 }).default("0").notNull(),
  subtotal: numeric("subtotal", { precision: 10, scale: 2 }).default("0").notNull(),
  gorjeta: numeric("gorjeta", { precision: 10, scale: 2 }).default("0").notNull(),
  descontoValor: numeric("desconto_valor", { precision: 10, scale: 2 }).default("0").notNull(),
  descontoTipo: text("desconto_tipo"),
  descontoMotivo: text("desconto_motivo"),
  descontoMotivoDetalhe: text("desconto_motivo_detalhe"),
  descontoPorId: text("desconto_por_id"),
  descontoPorNome: text("desconto_por_nome"),
  descontoAplicadoPorNome: text("desconto_aplicado_por_nome"),
  descontoEm: timestamp("desconto_em", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  archivedAt: timestamp("archived_at", { withTimezone: true }).defaultNow().notNull(),
  fechadoPorId: text("fechado_por_id"),
  fechadoPorNome: text("fechado_por_nome"),
  fechadoPorRole: text("fechado_por_role"),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
  // Nome da comanda (modo individual). Nulo no modo "mesa".
  rotulo: text("rotulo"),
  // Número de pedido copiado da comanda (nulo nas antigas).
  numeroPedido: integer("numero_pedido"),
}, (table) => ({
  idxRestauranteIdStatusClosedAt: index("idx_comandas_historico_restaurante_id_status_closed_at").on(table.restauranteId, table.status, table.closedAt),
  uqRestauranteNumeroPedido: uniqueIndex("uq_comandas_historico_restaurante_numero_pedido").on(table.restauranteId, table.numeroPedido).where(sql`${table.numeroPedido} IS NOT NULL`),
}));

// Pedidos Historico (Archived Order Items)
export const pedidosHistorico = pgTable("pedidos_historico", {
  id: uuid("id").primaryKey(),
  comandaId: uuid("comanda_id").notNull(),
  pratoId: uuid("prato_id"),
  pratoNome: text("prato_nome"),
  quantidade: integer("quantidade").notNull(),
  precoUnitario: numeric("preco_unitario", { precision: 10, scale: 2 }).notNull(),
  observacao: text("observacao"),
  status: text("status").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  archivedAt: timestamp("archived_at", { withTimezone: true }).defaultNow().notNull(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
  canceladoEm: timestamp("cancelado_em", { withTimezone: true }),
  canceladoPorId: text("cancelado_por_id"),
  canceladoPorNome: text("cancelado_por_nome"),
  canceladoPorRole: text("cancelado_por_role"),
  motivoCancelamento: text("motivo_cancelamento"),
  motivoCancelamentoDetalhe: text("motivo_cancelamento_detalhe"),
  canceladoAposInicio: boolean("cancelado_apos_inicio"),
  iniciadoEm: timestamp("iniciado_em", { withTimezone: true }),
  prontoEm: timestamp("pronto_em", { withTimezone: true }),
}, (table) => ({
  idxRestauranteIdComandaId: index("idx_pedidos_historico_restaurante_id_comanda_id").on(table.restauranteId, table.comandaId),
}));

// Pagamentos Historico (Archived Payments)
export const pagamentosHistorico = pgTable("pagamentos_historico", {
  id: uuid("id").primaryKey(),
  comandaId: uuid("comanda_id").notNull(),
  formaPagamento: text("forma_pagamento").notNull(),
  status: text("status").notNull(),
  valor: numeric("valor", { precision: 10, scale: 2 }).notNull(),
  troco: numeric("troco", { precision: 10, scale: 2 }).default("0").notNull(),
  pixTxId: text("pix_tx_id"),
  referencia: text("referencia"),
  confirmadoEm: timestamp("confirmado_em", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  archivedAt: timestamp("archived_at", { withTimezone: true }).defaultNow().notNull(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
});

// Transações de terminal de cartão (maquininha). Cada tentativa de cobrança no terminal (Stone por
// Deeplink, Cielo LIO etc.) vira uma linha aqui ANTES de abrir o terminal, porque o resultado volta
// depois (o app não fica esperando). Quando a transação é confirmada, a rota cria o pagamento normal
// em `pagamentos` (forma de cartão, referencia = ATK) e preenche pagamento_id; o fechamento
// automático da comanda continua funcionando como hoje.
//
// SEM chave estrangeira para comandas nem pagamentos, de propósito: no fechamento a comanda e os
// pagamentos são arquivados em *_historico e apagados, e o ATK precisa continuar disponível para
// cancelar ou reimprimir depois. Por isso comanda_id e pagamento_id são só uuids de referência.
//
// status: iniciada (terminal aberto, sem retorno), confirmada (aprovada), recusada (negada ou
// abortada no terminal), cancelada (desfeita depois pelo cancelamento do terminal), sem_retorno
// (passou do prazo sem retorno: conferir no terminal ou extrato antes de cobrar de novo).
export const transacoesTerminal = pgTable("transacoes_terminal", {
  id: uuid("id").primaryKey().defaultRandom(),
  // Número enviado ao terminal como order_id. Os ids do sistema são UUID e a Stone espera um
  // inteiro de até 64 bits, então a tabela tem o próprio contador.
  orderId: bigserial("order_id", { mode: "number" }).notNull(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
  comandaId: uuid("comanda_id").notNull(),
  pagamentoId: uuid("pagamento_id"),
  provedor: text("provedor").default("stone_deeplink").notNull(),
  // Tipo enviado ao terminal: debit, credit, voucher, pix ou instant_payment (QR code)
  tipoTransacao: text("tipo_transacao").notNull(),
  // merchant (sem juros), issuer (com juros) ou none (à vista). Nulo quando não se aplica.
  tipoParcelamento: text("tipo_parcelamento"),
  parcelas: integer("parcelas"),
  // Valor em reais (o envio ao terminal converte para centavos)
  valor: numeric("valor", { precision: 10, scale: 2 }).notNull(),
  status: text("status").default("iniciada").notNull(),
  // ATK: código da transação na Stone. É a chave de cancelamento, captura e reimpressão.
  atk: text("atk"),
  itk: text("itk"),
  // Identificador da transação no provedor (Stone: o mesmo valor do atk; outros: o id que devolverem)
  idExterno: text("id_externo"),
  // Campos próprios de cada provedor que não cabem nas colunas comuns.
  // SEGURANÇA: dados_provedor e retorno_bruto NUNCA podem guardar número completo de cartão,
  // trilhas, CVV, senhas, tokens ou chaves.
  dadosProvedor: jsonb("dados_provedor"),
  // Retorno recebido do terminal, sem interpretação, para diagnóstico (mesma regra de segurança acima)
  retornoBruto: text("retorno_bruto"),
  retornoEm: timestamp("retorno_em", { withTimezone: true }),
  iniciadaPorId: text("iniciada_por_id"),
  iniciadaPorNome: text("iniciada_por_nome"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  orderIdUnique: uniqueIndex("transacoes_terminal_order_id_uq").on(table.orderId),
  // O mesmo ATK não pode ser registrado duas vezes no restaurante (retorno entregue em duplicidade)
  atkUnique: uniqueIndex("transacoes_terminal_restaurante_atk_uq").on(table.restauranteId, table.atk).where(sql`atk IS NOT NULL`),
  // A mesma transação do provedor não pode ser registrada duas vezes no restaurante
  idExternoUnique: uniqueIndex("transacoes_terminal_restaurante_provedor_id_externo_uq").on(table.restauranteId, table.provedor, table.idExterno).where(sql`id_externo IS NOT NULL`),
  idxRestauranteComanda: index("idx_transacoes_terminal_restaurante_comanda").on(table.restauranteId, table.comandaId),
  idxRestauranteStatusCreatedAt: index("idx_transacoes_terminal_restaurante_status_created_at").on(table.restauranteId, table.status, table.createdAt),
  ckStatus: check("ck_transacoes_terminal_status", sql`status IN ('iniciada', 'confirmada', 'recusada', 'cancelada', 'sem_retorno')`),
  ckValorPositivo: check("ck_transacoes_terminal_valor_positivo", sql`valor > 0`),
  ckParcelas: check("ck_transacoes_terminal_parcelas", sql`parcelas IS NULL OR parcelas >= 1`),
}));

// Mensagens de contato enviadas por usuários dentro do app (problema, sugestão ou dúvida).
// nome, papel e nome do restaurante são cópias do momento do envio. usuario_id vira nulo se o usuário
// for apagado. email_aviso_enviado e email_aviso_erro ficam reservados para o aviso por e-mail (etapa 3).
export const mensagensContato = pgTable("mensagens_contato", {
  id: uuid("id").primaryKey().defaultRandom(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
  usuarioId: text("usuario_id").references(() => usuarios.id, { onDelete: "set null" }),
  usuarioNome: text("usuario_nome").notNull(),
  usuarioPapel: text("usuario_papel").notNull(),
  restauranteNome: text("restaurante_nome").notNull(),
  tipo: text("tipo").notNull(),
  mensagem: text("mensagem").notNull(),
  versaoApp: text("versao_app"),
  plataforma: text("plataforma"),
  telaOrigem: text("tela_origem"),
  status: text("status").default("recebida").notNull(),
  emailAvisoEnviado: boolean("email_aviso_enviado").default(false).notNull(),
  emailAvisoErro: text("email_aviso_erro"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  idxRestauranteCreatedAt: index("idx_mensagens_contato_restaurante_created_at").on(table.restauranteId, table.createdAt),
  idxUsuarioCreatedAt: index("idx_mensagens_contato_usuario_created_at").on(table.usuarioId, table.createdAt),
  ckTipo: check("ck_mensagens_contato_tipo", sql`tipo IN ('problema', 'sugestao', 'duvida')`),
  ckStatus: check("ck_mensagens_contato_status", sql`status IN ('recebida', 'em_analise', 'resolvida')`),
  ckPlataforma: check("ck_mensagens_contato_plataforma", sql`plataforma IS NULL OR plataforma IN ('android', 'ios')`),
}));

export const notasFiscais = pgTable("notas_fiscais", {
  id: uuid("id").primaryKey().defaultRandom(),
  comandaHistoricoId: uuid("comanda_historico_id"),
  referenciaFocus: text("referencia_focus").notNull(),
  status: nfceStatusEnum("status").default("pendente").notNull(),
  // === Polimorfismo por tipo de documento (Tier 2B.1) ===
  tipoDocumento: tipoDocumentoFiscalEnum("tipo_documento").default("nfse").notNull(),
  modelo: text("modelo"),
  ambiente: integer("ambiente"),
  destinatarioSnapshot: jsonb("destinatario_snapshot"),
  valorTotal: numeric("valor_total", { precision: 10, scale: 2 }),
  emitidaEm: timestamp("emitida_em", { withTimezone: true }),
  // === Campos comuns ===
  chaveAcesso: text("chave_acesso"),
  numeroNota: integer("numero_nota"),
  serie: integer("serie"),
  xmlUrl: text("xml_url"),
  danfeUrl: text("danfe_url"),
  qrcodeUrl: text("qrcode_url"),
  urlConsulta: text("url_consulta"),
  protocolo: text("protocolo"),
  mensagemSefaz: text("mensagem_sefaz"),
  motivoCancelamento: text("motivo_cancelamento"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
}, (table) => ({
  idxRestauranteTipo: index("idx_notas_fiscais_restaurante_tipo").on(table.restauranteId, table.tipoDocumento),
  idxReferenciaFocus: index("idx_notas_fiscais_referencia_focus").on(table.referenciaFocus),
  idxRestauranteStatus: index("idx_notas_fiscais_restaurante_status").on(table.restauranteId, table.status),
}));

// === ESTOQUE ===
export const insumos = pgTable("insumos", {
  id: uuid("id").primaryKey().defaultRandom(),
  nome: text("nome").notNull(),
  descricao: text("descricao"),
  unidade: unidadeMedidaEnum("unidade").notNull(),
  estoqueAtual: numeric("estoque_atual", { precision: 10, scale: 3 }).default("0").notNull(),
  estoqueMinimo: numeric("estoque_minimo", { precision: 10, scale: 3 }).default("0").notNull(),
  custoUnitario: numeric("custo_unitario", { precision: 10, scale: 2 }).default("0").notNull(),
  ativo: boolean("ativo").default(true).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
});

// Histórico de custo do insumo: cada valor de custo com a data de início da vigência.
// Só é gravado (ponto inicial na subida do backend e a cada mudança de custo); nenhum relatório lê esta tabela ainda.
// usuario_id fica vazio no ponto inicial. origem: ponto_inicial, cadastro, edicao ou importacao.
export const insumoCustoHistorico = pgTable("insumo_custo_historico", {
  id: uuid("id").primaryKey().defaultRandom(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
  insumoId: uuid("insumo_id").notNull().references(() => insumos.id, { onDelete: "restrict" }),
  custo: numeric("custo", { precision: 10, scale: 2 }).notNull(),
  vigenciaInicio: timestamp("vigencia_inicio", { withTimezone: true }).defaultNow().notNull(),
  usuarioId: text("usuario_id"),
  origem: text("origem").notNull(),
}, (table) => ({
  idxInsumoVigencia: index("idx_insumo_custo_historico_insumo_vigencia").on(table.insumoId, table.vigenciaInicio),
  idxRestaurante: index("idx_insumo_custo_historico_restaurante").on(table.restauranteId),
}));

// Histórico do custo de cada insumo em cada ficha técnica (por prato). O histórico por insumo
// (insumo_custo_historico) segue como custo de referência do insumo.
export const pratoInsumoCustoHistorico = pgTable("prato_insumo_custo_historico", {
  id: uuid("id").primaryKey().defaultRandom(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
  pratoId: uuid("prato_id").notNull().references(() => pratos.id, { onDelete: "cascade" }),
  insumoId: uuid("insumo_id").notNull().references(() => insumos.id, { onDelete: "cascade" }),
  custo: numeric("custo", { precision: 10, scale: 2 }).notNull(),
  vigenciaInicio: timestamp("vigencia_inicio", { withTimezone: true }).defaultNow().notNull(),
  usuarioId: text("usuario_id"),
  origem: text("origem").notNull(),
}, (table) => ({
  idxPratoInsumoVigencia: index("idx_prato_insumo_custo_historico_prato_insumo_vigencia").on(table.pratoId, table.insumoId, table.vigenciaInicio),
  idxRestaurante: index("idx_prato_insumo_custo_historico_restaurante").on(table.restauranteId),
}));

export const movimentacoesEstoque = pgTable("movimentacoes_estoque", {
  id: uuid("id").primaryKey().defaultRandom(),
  insumoId: uuid("insumo_id").notNull().references(() => insumos.id, { onDelete: "restrict" }),
  tipo: movimentacaoTipoEnum("tipo").notNull(),
  quantidade: numeric("quantidade", { precision: 10, scale: 3 }).notNull(),
  estoqueAnterior: numeric("estoque_anterior", { precision: 10, scale: 3 }).notNull(),
  estoqueNovo: numeric("estoque_novo", { precision: 10, scale: 3 }).notNull(),
  motivo: text("motivo"),
  usuarioId: text("usuario_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
});

export const pratoInsumos = pgTable("prato_insumos", {
  id: uuid("id").primaryKey().defaultRandom(),
  pratoId: uuid("prato_id").notNull().references(() => pratos.id, { onDelete: "cascade" }),
  insumoId: uuid("insumo_id").notNull().references(() => insumos.id, { onDelete: "cascade" }),
  quantidadeUsada: numeric("quantidade_usada", { precision: 10, scale: 3 }).notNull(),
  // Custo unitário do insumo nesta ficha (vale só para este prato). Pode ficar vazio por compatibilidade.
  custoUnitario: numeric("custo_unitario", { precision: 10, scale: 2 }),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
}, (table) => ({
  // Um insumo aparece uma única vez na ficha técnica de cada prato
  pratoInsumoUnique: uniqueIndex("prato_insumos_prato_insumo_uq").on(table.pratoId, table.insumoId),
}));

export const entregas = pgTable("entregas", {
  id: uuid("id").primaryKey().defaultRandom(),
  comandaId: uuid("comanda_id").notNull().references(() => comandas.id, { onDelete: "cascade" }),
  status: entregaStatusEnum("status").default("pendente").notNull(),
  clienteNome: text("cliente_nome").notNull(),
  clienteTelefone: text("cliente_telefone").notNull(),
  endereco: text("endereco").notNull(),
  complemento: text("complemento"),
  bairro: text("bairro"),
  cidade: text("cidade"),
  cep: text("cep"),
  referencia: text("referencia"),
  taxaEntrega: numeric("taxa_entrega", { precision: 10, scale: 2 }).default("0").notNull(),
  tempoEstimado: integer("tempo_estimado"),
  entregadorNome: text("entregador_nome"),
  entregadorTelefone: text("entregador_telefone"),
  observacao: text("observacao"),
  saiuEm: timestamp("saiu_em", { withTimezone: true }),
  entregueEm: timestamp("entregue_em", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
}, (table) => ({
  idxRestauranteIdComandaId: index("idx_entregas_restaurante_id_comanda_id").on(table.restauranteId, table.comandaId),
}));

// Reservas (Table Reservations)
export const reservas = pgTable("reservas", {
  id: uuid("id").primaryKey().defaultRandom(),
  restauranteId: text("restaurante_id").notNull().references(() => restaurante.id, { onDelete: "restrict" }),
  mesaId: uuid("mesa_id").references(() => mesas.id, { onDelete: "restrict" }),
  grupoId: uuid("grupo_id"),
  nomePessoa: text("nome_pessoa").notNull(),
  telefone: text("telefone"),
  dataHora: timestamp("data_hora", { withTimezone: true }).notNull(),
  numeroPessoas: integer("numero_pessoas").notNull(),
  observacao: text("observacao"),
  status: reservaStatusEnum("status").default("confirmada").notNull(),
  duracao: integer("duracao").default(120).notNull(),
  comandaId: uuid("comanda_id").references(() => comandas.id, { onDelete: "restrict" }),
  criadoPor: text("criado_por").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  idxRestauranteDataHora: index("idx_reservas_restaurante_data_hora").on(table.restauranteId, table.dataHora),
  idxMesaDataHora: index("idx_reservas_mesa_data_hora").on(table.mesaId, table.dataHora),
  idxRestauranteGrupoId: index("idx_reservas_restaurante_grupo_id").on(table.restauranteId, table.grupoId),
  ckNumeroPessoas: check("ck_reservas_numero_pessoas", sql`numero_pessoas >= 1 AND numero_pessoas <= 50`),
  ckDuracaoPositiva: check("ck_reservas_duracao_positiva", sql`duracao > 0`),
}));
