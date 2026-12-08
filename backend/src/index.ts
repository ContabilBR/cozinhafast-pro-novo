import { createApplication } from "@specific-dev/framework";
import * as appSchema from './db/schema/schema.js';
import * as authSchema from './db/schema/auth-schema.js';
import { seedTestAdmin } from './config/test-mode.js';
import { registerCustomAuthRoutes } from './routes/auth-custom.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerDishRoutes } from './routes/dishes.js';
import { registerTableRoutes } from './routes/tables.js';
import { registerOrderRoutes } from './routes/orders.js';
import { registerCozinhaTicketsRoutes } from './routes/cozinha-tickets.js';
import { registerOrderItemRoutes } from './routes/order-items.js';
import { registerCategoriasRoutes } from './routes/categorias.js';
import { registerUsuariosRoutes } from './routes/usuarios.js';
import { registerRelatoriosRoutes } from './routes/relatorios.js';
import { registerGarconRoutes } from './routes/garcons.js';
import { registerHistoricoRoutes } from './routes/historico.js';
import { registerComandasDiaRoutes } from './routes/comandas-dia.js';
import { registerRestauranteRoutes } from './routes/restaurante.js';
import { registerRestauranteSignupRoutes } from './routes/restaurante-signup.js';
import { registerPagamentoRoutes } from './routes/pagamentos.js';
import { registerFiscalRoutes } from './routes/fiscal.js';
import { registerFiscalNfceRoutes } from './routes/fiscal-nfce.js';
import { registerAssinaturaRoutes } from './routes/assinatura.js';
import { registerLgpdRoutes } from './routes/lgpd.js';
import { registerDeliveryRoutes } from './routes/delivery.js';
import { registerRealtimeRoutes } from './routes/realtime.js';
import { registerCardapioPublicoRoutes } from './routes/cardapio-publico.js';
import { registerEstoqueRoutes } from './routes/estoque.js';
import { registerImportarCadastrosRoutes } from './routes/importar-cadastros.js';
import { registerSuperAdminRoutes } from './routes/superadmin.js';
import { registerReservasRoutes } from './routes/reservas.js';
import { registerTransacoesTerminalRoutes } from './routes/transacoes-terminal.js';
import { registerMensagensContatoRoutes } from './routes/mensagens-contato.js';
import { registerRenovacaoDeImagens, preencherChavesDeImagemDosPratos } from './utils/imagem-assinada.js';
import { enableSelectRetry } from './db/withRetry.js';
import { garantirColunasDeCancelamento, garantirColunasDeModoComanda, garantirColunasContinuasDeDesconto, backfillQrTokens, garantirTabelaReservas, garantirTabelaTransacoesTerminal, garantirTabelaMensagensContato, garantirIndiceUnicoPratoInsumos, garantirFormaPagamentoValeRefeicao, garantirNumeroPedido, garantirColunasDeImpressao } from './db/ensure-schema.js';
import { garantirRestauranteIdTexto } from './db/ensure-restaurante-id.js';
import { garantirPontoInicialHistoricoCusto } from './db/historico-custo.js';
import { garantirCustoInicialDasFichas } from './db/historico-custo-ficha.js';

// Combine schemas
const schema = { ...appSchema, ...authSchema };

// Create application with schema for full database type support
export const app = await createApplication(schema);

// Add process-level error handlers for unhandled rejections
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  app.logger.fatal({ reason, promise }, 'Unhandled promise rejection');
  process.exit(1);
});

process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  app.logger.fatal({ err: error }, 'Uncaught exception');
  process.exit(1);
});

// Enable automatic retry logic for all SELECT queries on connection errors
// This transparently handles transient connection failures without requiring
// changes to individual query call sites
enableSelectRetry(app.db);

// O id do restaurante é o CNPJ (texto): converte bancos antigos (uuid) antes de qualquer consulta
try {
  await garantirRestauranteIdTexto(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to convert restaurante.id to text');
  throw error; // sem a conversão o código novo não funciona; melhor falhar na subida
}

// Garante as colunas de cancelamento de item (as migrações não rodam sozinhas no deploy)
try {
  await garantirColunasDeCancelamento(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to ensure schema columns');
  // Don't exit - this is not critical
}

// Garante o modo de comanda do restaurante e o nome da comanda (comanda individual)
try {
  await garantirColunasDeModoComanda(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to ensure modo_comanda columns');
  // Don't exit - this is not critical
}

// Garante as colunas de desconto/cortesia (etapa 1a)
try {
  await garantirColunasContinuasDeDesconto(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to ensure discount columns');
  // Don't exit - this is not critical
}

// Garante as colunas de impressão (tickets da cozinha em pedidos e impressora do restaurante)
try {
  await garantirColunasDeImpressao(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to ensure print columns');
  // Don't exit - this is not critical
}

// Preenche imagem_chave dos pratos antigos (idempotente; não altera imagem_url nem apaga nada)
try {
  await preencherChavesDeImagemDosPratos(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to backfill pratos.imagem_chave');
  // Don't exit - this is not critical
}

// Backfill QR tokens for existing mesas (non-critical; handles errors internally)
await backfillQrTokens(app);

// Garante a tabela de reservas (ETAPA 1 - Sistema de Reservas)
try {
  await garantirTabelaReservas(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to ensure reservas table');
  // Don't exit - this is not critical
}

// Garante a tabela de transações de terminal de cartão (maquininha)
try {
  await garantirTabelaTransacoesTerminal(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to ensure transacoes_terminal table');
  // Don't exit - this is not critical
}

// Garante a tabela de mensagens de contato (problemas, sugestões e dúvidas enviados pelo app)
try {
  await garantirTabelaMensagensContato(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to ensure mensagens_contato table');
  // Don't exit - this is not critical
}

// Garante o índice único de prato_insumos, sem apagar nada (avisa no log se houver duplicatas)
try {
  await garantirIndiceUnicoPratoInsumos(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to ensure prato_insumos unique index');
  // Don't exit - this is not critical
}

// Garante o valor vale_refeicao no tipo forma_pagamento (idempotente)
try {
  await garantirFormaPagamentoValeRefeicao(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to ensure vale_refeicao payment form');
}

// Número de pedido sequencial: contador, colunas e índices (idempotente; só cria o que falta)
try {
  await garantirNumeroPedido(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to ensure numero_pedido structure');
}

// Ponto inicial do histórico de custo dos insumos (idempotente; só insere o que falta)
try {
  await garantirPontoInicialHistoricoCusto(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to ensure insumo cost history initial point');
  // Don't exit - this is not critical
}

// Custo próprio de cada ficha técnica: copia o custo atual do insumo para as linhas sem custo (idempotente)
try {
  await garantirCustoInicialDasFichas(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to ensure ficha tecnica initial cost');
  // Don't exit - this is not critical
}

// Seed test admin and restaurante if test mode is enabled
try {
  await seedTestAdmin(app);
} catch (error) {
  app.logger.error({ err: error }, 'Failed to seed test admin');
  // Don't exit - this is not critical
}

app.withStorage();

// Configure Better Auth with minimal settings
// The framework version doesn't expose additionalFields config
// Better Auth will auto-detect the user table columns (role, active)
app.withAuth();

// Export App type for use in route files
export type App = typeof app;

// Add global error handler for debugging - only catch unexpected errors
app.fastify.setErrorHandler((error: any, request, reply) => {
  // Let Fastify handle validation errors (FST_ERR_*) and other framework errors
  if (error.statusCode && error.statusCode < 500) {
    return reply.code(error.statusCode).send({ error: error.message });
  }

  // Log unexpected 5xx errors with full stack trace
  app.logger.error(
    {
      err: error,
      cause: error.cause, // Drizzle wraps the real driver/Postgres error here
      stack: error.stack,
      url: request.url,
      method: request.method,
    },
    'Global error handler'
  );
  console.error('Full error stack:', error.stack);
  if (error.cause) console.error('Underlying cause:', error.cause);

  // Never leak raw SQL, bound params, or driver internals to the client
  reply.code(500).send({ error: 'Erro interno do servidor. Tente novamente em instantes.' });
});

// Register routes - IMPORTANT: Always use registration functions to avoid circular dependency issues
// Register custom auth routes FIRST so they take priority
// Renova as URLs assinadas das fotos (valem só 15 min) em toda resposta. Deve vir ANTES das rotas.
registerRenovacaoDeImagens(app);

registerCustomAuthRoutes(app);
registerAuthRoutes(app);
registerDishRoutes(app);
registerTableRoutes(app);
registerOrderRoutes(app);
registerCozinhaTicketsRoutes(app);
registerOrderItemRoutes(app);
registerCategoriasRoutes(app);
registerUsuariosRoutes(app);
registerRelatoriosRoutes(app);
registerGarconRoutes(app);
registerHistoricoRoutes(app);
registerComandasDiaRoutes(app);
registerRestauranteRoutes(app);
registerRestauranteSignupRoutes(app);
registerPagamentoRoutes(app);
registerFiscalRoutes(app);
registerFiscalNfceRoutes(app);
registerAssinaturaRoutes(app);
registerLgpdRoutes(app);
registerDeliveryRoutes(app);
registerRealtimeRoutes(app);
registerCardapioPublicoRoutes(app);
registerEstoqueRoutes(app);
registerImportarCadastrosRoutes(app);
registerSuperAdminRoutes(app);
registerReservasRoutes(app);
registerTransacoesTerminalRoutes(app);
registerMensagensContatoRoutes(app);

// A criação automática dos usuários de demonstração (seed) está desativada: nada é criado no início.

try {
  app.logger.info('Starting application...');
  await app.run();
  app.logger.info('Application running successfully on port ' + (process.env.PORT || 3000));
} catch (error) {
  console.error('Fatal error during app.run():', error);
  app.logger.fatal({ err: error, stack: error instanceof Error ? error.stack : 'no stack' }, 'Fatal error during app.run()');
  process.exit(1);
}
