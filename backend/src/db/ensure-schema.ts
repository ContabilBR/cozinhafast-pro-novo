/**
 * Garantia de colunas na inicialização do backend.
 *
 * Por que existe: as migrações do Drizzle (backend/drizzle) não rodam sozinhas quando o
 * backend sobe, e o Database Viewer do Specular não aceita comandos de estrutura
 * (ALTER TABLE). Se o código novo for para o ar antes da migração, toda consulta a
 * `pedidos` falha ("column ... does not exist").
 *
 * O que faz: confere no banco se as colunas de cancelamento de item existem e cria só as
 * que faltam (ALTER TABLE ... ADD COLUMN IF NOT EXISTS). É idempotente e segura para rodar
 * junto com a migração 20260929175938_cancelamento_pedido: os dois usam IF NOT EXISTS.
 * Nas inicializações normais (colunas já existem) só faz uma consulta de leitura.
 *
 * Quando remover: assim que as migrações passarem a ser aplicadas de forma confiável no deploy.
 */
import { sql } from "drizzle-orm";
import type { App } from "../index.js";

const TABELAS = ["pedidos", "pedidos_historico"] as const;

const COLUNAS_CANCELAMENTO: Array<[coluna: string, tipo: string]> = [
  ["cancelado_em", "timestamp with time zone"],
  ["cancelado_por_id", "text"],
  ["cancelado_por_nome", "text"],
  ["cancelado_por_role", "text"],
  ["motivo_cancelamento", "text"],
  ["motivo_cancelamento_detalhe", "text"],
  ["cancelado_apos_inicio", "boolean"],
];

function linhasDe(resultado: any): any[] {
  if (Array.isArray(resultado)) return resultado;
  return resultado?.rows ?? [];
}

/** Devolve quantas colunas foram criadas (0 quando o banco já estava em dia). */
export async function garantirColunasDeCancelamento(app: App): Promise<number> {
  const db = app.db as any;
  let criadas = 0;

  try {
    const nomes = COLUNAS_CANCELAMENTO.map(([coluna]) => coluna);
    let existentes: any[] = [];

    try {
      const result = await db.execute(
        sql`SELECT table_name, column_name
            FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name IN ('pedidos', 'pedidos_historico')
              AND column_name IN (${sql.join(nomes.map((n) => sql`${n}`), sql`, `)})`
      );
      existentes = linhasDe(result);
    } catch (queryErr) {
      app.logger.warn({ err: queryErr }, "Failed to query information_schema at startup - proceeding anyway");
      // Continue without checking existing columns - ALTER TABLE will use IF NOT EXISTS
    }

    const jaExiste = new Set(existentes.map((r: any) => `${r.table_name}.${r.column_name}`));

    for (const tabela of TABELAS) {
      for (const [coluna, tipo] of COLUNAS_CANCELAMENTO) {
        if (jaExiste.has(`${tabela}.${coluna}`)) continue;
        try {
          await db.execute(sql.raw(`ALTER TABLE "${tabela}" ADD COLUMN IF NOT EXISTS "${coluna}" ${tipo}`));
          criadas++;
        } catch (err) {
          // Não derruba o backend: o erro aparece no log e as demais colunas seguem
          app.logger.error({ err, tabela, coluna }, "Failed to add missing column at startup");
        }
      }
    }

    if (criadas > 0) {
      app.logger.warn({ criadas }, "Missing cancelamento columns were created at startup");
    } else {
      app.logger.debug("Cancelamento columns already present");
    }
  } catch (err) {
    app.logger.error({ err }, "Failed to check cancelamento columns at startup");
  }

  return criadas;
}

/**
 * Comanda individual (modo de comanda do restaurante e nome da comanda).
 *
 * Cria, só se faltarem, o tipo `modo_comanda` e as colunas:
 *  - restaurante.modo_comanda (NOT NULL, padrão 'mesa': restaurantes existentes ficam em "mesa");
 *  - comandas.rotulo e comandas_historico.rotulo (texto, opcional);
 *  - restaurante.fuso_horario (texto NOT NULL, padrão 'America/Sao_Paulo') e restaurante.fuso_horario_confirmado
 *    (boolean NOT NULL, padrão false).
 * Idempotente: confere o information_schema antes e usa IF NOT EXISTS, então convive com
 * colunas já criadas à mão no banco e com uma eventual migração do Drizzle.
 * Devolve quantas colunas foram criadas (0 quando o banco já estava em dia).
 */
const COLUNAS_MODO_COMANDA: Array<[tabela: string, coluna: string, definicao: string]> = [
  ["restaurante", "modo_comanda", "modo_comanda NOT NULL DEFAULT 'mesa'"],
  ["restaurante", "fuso_horario", "text NOT NULL DEFAULT 'America/Sao_Paulo'"],
  ["restaurante", "fuso_horario_confirmado", "boolean NOT NULL DEFAULT false"],
  ["comandas", "rotulo", "text"],
  ["comandas_historico", "rotulo", "text"],
];

export async function garantirColunasDeModoComanda(app: App): Promise<number> {
  const db = app.db as any;
  let criadas = 0;

  try {
    let existentes: any[] = [];

    try {
      const result = await db.execute(
        sql`SELECT table_name, column_name
            FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND ((table_name = 'restaurante' AND column_name IN ('modo_comanda', 'fuso_horario', 'fuso_horario_confirmado'))
                OR (table_name IN ('comandas', 'comandas_historico') AND column_name = 'rotulo'))`
      );
      existentes = linhasDe(result);
    } catch (queryErr) {
      app.logger.warn({ err: queryErr }, "Failed to query information_schema for modo_comanda columns - proceeding anyway");
    }

    const jaExiste = new Set(existentes.map((r: any) => `${r.table_name}.${r.column_name}`));
    const faltando = COLUNAS_MODO_COMANDA.filter(([tabela, coluna]) => !jaExiste.has(`${tabela}.${coluna}`));

    if (faltando.length === 0) {
      app.logger.debug("Modo comanda columns already present");
      return 0;
    }

    // O tipo precisa existir antes da coluna que o usa
    if (faltando.some(([, coluna]) => coluna === "modo_comanda")) {
      try {
        await db.execute(
          sql.raw(
            `DO $$ BEGIN IF to_regtype('modo_comanda') IS NULL THEN CREATE TYPE modo_comanda AS ENUM ('mesa', 'individual'); END IF; END $$;`
          )
        );
      } catch (err) {
        app.logger.error({ err }, "Failed to create modo_comanda type at startup");
      }
    }

    for (const [tabela, coluna, definicao] of faltando) {
      try {
        await db.execute(sql.raw(`ALTER TABLE "${tabela}" ADD COLUMN IF NOT EXISTS "${coluna}" ${definicao}`));
        criadas++;
      } catch (err) {
        // Não derruba o backend: o erro aparece no log e as demais colunas seguem
        app.logger.error({ err, tabela, coluna }, "Failed to add missing modo_comanda column at startup");
      }
    }

    if (criadas > 0) {
      app.logger.warn({ criadas }, "Missing modo_comanda columns were created at startup");
    }
  } catch (err) {
    app.logger.error({ err }, "Failed to check modo_comanda columns at startup");
  }

  return criadas;
}

/**
 * Desconto/cortesia (etapa 1a).
 *
 * Cria, só se faltarem, sete colunas nas tabelas `comandas` e `comandas_historico`:
 *  - desconto_valor numeric(10,2) NOT NULL DEFAULT 0
 *  - desconto_tipo text NULL
 *  - desconto_motivo text NULL
 *  - desconto_motivo_detalhe text NULL
 *  - desconto_por_id text NULL
 *  - desconto_por_nome text NULL
 *  - desconto_em timestamp with time zone NULL
 * Idempotente: confere o information_schema antes e usa IF NOT EXISTS, então convive com
 * colunas já criadas à mão no banco e com uma eventual migração do Drizzle.
 * Devolve quantas colunas foram criadas (0 quando o banco já estava em dia).
 */
const COLUNAS_DESCONTO: Array<[coluna: string, tipo: string]> = [
  ["desconto_valor", "numeric(10,2) NOT NULL DEFAULT 0"],
  ["desconto_tipo", "text"],
  ["desconto_motivo", "text"],
  ["desconto_motivo_detalhe", "text"],
  ["desconto_por_id", "text"],
  ["desconto_por_nome", "text"],
  ["desconto_em", "timestamp with time zone"],
];

const TABELAS_DESCONTO = ["comandas", "comandas_historico"] as const;

export async function garantirColunasContinuasDeDesconto(app: App): Promise<number> {
  const db = app.db as any;
  let criadas = 0;

  try {
    const nomes = COLUNAS_DESCONTO.map(([coluna]) => coluna);
    let existentes: any[] = [];

    try {
      const result = await db.execute(
        sql`SELECT table_name, column_name
            FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name IN ('comandas', 'comandas_historico')
              AND column_name IN (${sql.join(nomes.map((n) => sql`${n}`), sql`, `)})`
      );
      existentes = linhasDe(result);
    } catch (queryErr) {
      app.logger.warn({ err: queryErr }, "Failed to query information_schema for discount columns - proceeding anyway");
      // Continue without checking existing columns - ALTER TABLE will use IF NOT EXISTS
    }

    const jaExiste = new Set(existentes.map((r: any) => `${r.table_name}.${r.column_name}`));

    for (const tabela of TABELAS_DESCONTO) {
      for (const [coluna, tipo] of COLUNAS_DESCONTO) {
        if (jaExiste.has(`${tabela}.${coluna}`)) continue;
        try {
          await db.execute(sql.raw(`ALTER TABLE "${tabela}" ADD COLUMN IF NOT EXISTS "${coluna}" ${tipo}`));
          criadas++;
        } catch (err) {
          // Não derruba o backend: o erro aparece no log e as demais colunas seguem
          app.logger.error({ err, tabela, coluna }, "Failed to add missing discount column at startup");
        }
      }
    }

    if (criadas > 0) {
      app.logger.warn({ criadas }, "Missing discount columns were created at startup");
    } else {
      app.logger.debug("Discount columns already present");
    }
  } catch (err) {
    app.logger.error({ err }, "Failed to check discount columns at startup");
  }

  return criadas;
}

/**
 * Backfill qrToken for existing mesas that have NULL qr_token.
 * Single atomic SQL operation: generates 32-char hex tokens (UUID without hyphens).
 * Idempotent - already-filled mesas are never changed.
 * Does not throw; logs outcome and continues startup.
 */
export async function backfillQrTokens(app: App): Promise<void> {
  const db = app.db as any;

  try {
    const result = await db.execute(
      sql`WITH preenchidas AS (
            UPDATE mesas
            SET qr_token = replace(gen_random_uuid()::text, '-', '')
            WHERE qr_token IS NULL
            RETURNING 1
          )
          SELECT count(*)::int AS quantidade FROM preenchidas`
    );

    const rows = Array.isArray(result) ? result : (result as any)?.rows || [];
    const quantidade = rows[0]?.quantidade ?? 0;

    if (quantidade > 0) {
      app.logger.info({ quantidade }, "QR tokens backfilled for mesas");
    } else {
      app.logger.debug("No mesas needed qr_token backfill");
    }
  } catch (err) {
    // Extract safe SQLSTATE if available
    const sqlstate = (err as any)?.cause?.code || (err as any)?.code || "UNKNOWN";
    app.logger.warn({ codigo: sqlstate, mensagem: "Falha ao preencher tokens das mesas" }, "Backfill QR tokens");
    // Do not throw - continue startup
  }
}

/**
 * Reservations table (ETAPA 1 - Sistema de Reservas).
 *
 * Ensures the reservas table structure is complete and consistent:
 *  - Creates reserva_status enum type if missing (confirmada, sentada, cancelada, nao_compareceu)
 *  - Creates reservas table if missing
 *  - Ensures all CHECK constraints exist (numero_pessoas and duracao)
 *  - Ensures all indices exist with exact names from migrations
 * Idempotent: checks catalog before creating; uses IF NOT EXISTS for all DDL.
 * Does not throw; logs outcome and continues startup.
 */
export async function garantirTabelaReservas(app: App): Promise<void> {
  const db = app.db as any;

  try {
    // 1) Check if enum type exists (using pg_type catalog; no IF NOT EXISTS in Postgres)
    let tipoExiste = false;
    try {
      const tipoResult = await db.execute(
        sql`SELECT 1 FROM pg_type WHERE typname = 'reserva_status' AND typnamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())`
      );
      const tipoRows = Array.isArray(tipoResult) ? tipoResult : (tipoResult as any)?.rows || [];
      tipoExiste = tipoRows.length > 0;
    } catch (e) {
      app.logger.warn({ err: e }, "Could not check if reserva_status enum exists; will attempt to create");
    }

    // Create enum if missing
    if (!tipoExiste) {
      try {
        await db.execute(
          sql.raw(`CREATE TYPE reserva_status AS ENUM ('confirmada', 'sentada', 'cancelada', 'nao_compareceu')`)
        );
        app.logger.info("Created reserva_status enum type");
      } catch (err) {
        // May already exist if created between check and create; log and continue
        app.logger.debug({ err }, "Enum creation failed (may already exist)");
      }
    }

    // 2) Check if reservas table exists
    let tabelaExiste = false;
    try {
      const tabelaResult = await db.execute(
        sql`SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'reservas'`
      );
      const tabelaRows = Array.isArray(tabelaResult) ? tabelaResult : (tabelaResult as any)?.rows || [];
      tabelaExiste = tabelaRows.length > 0;
    } catch (e) {
      app.logger.warn({ err: e }, "Could not check if reservas table exists");
    }

    // Create table if missing
    if (!tabelaExiste) {
      try {
        await db.execute(
          sql.raw(`
            CREATE TABLE reservas (
              id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
              restaurante_id text NOT NULL,
              mesa_id uuid,
              nome_pessoa text NOT NULL,
              telefone text,
              data_hora timestamp with time zone NOT NULL,
              numero_pessoas integer NOT NULL,
              observacao text,
              status reserva_status NOT NULL DEFAULT 'confirmada',
              duracao integer NOT NULL DEFAULT 120,
              comanda_id uuid,
              criado_por text NOT NULL,
              created_at timestamp with time zone NOT NULL DEFAULT now(),
              updated_at timestamp with time zone NOT NULL DEFAULT now(),
              CONSTRAINT fk_reservas_restaurante FOREIGN KEY (restaurante_id) REFERENCES restaurante(id) ON DELETE RESTRICT,
              CONSTRAINT fk_reservas_mesa FOREIGN KEY (mesa_id) REFERENCES mesas(id) ON DELETE RESTRICT,
              CONSTRAINT fk_reservas_comanda FOREIGN KEY (comanda_id) REFERENCES comandas(id) ON DELETE RESTRICT,
              CONSTRAINT ck_reservas_numero_pessoas CHECK (numero_pessoas >= 1 AND numero_pessoas <= 50),
              CONSTRAINT ck_reservas_duracao_positiva CHECK (duracao > 0)
            )
          `)
        );
        app.logger.info("Created reservas table");

        // Create indices for the new table
        try {
          await db.execute(
            sql.raw(`CREATE INDEX IF NOT EXISTS idx_reservas_restaurante_data_hora ON reservas(restaurante_id, data_hora)`)
          );
          app.logger.debug("Created index idx_reservas_restaurante_data_hora");
        } catch (err) {
          app.logger.warn({ err }, "Could not create idx_reservas_restaurante_data_hora");
        }

        try {
          await db.execute(
            sql.raw(`CREATE INDEX IF NOT EXISTS idx_reservas_mesa_data_hora ON reservas(mesa_id, data_hora)`)
          );
          app.logger.debug("Created index idx_reservas_mesa_data_hora");
        } catch (err) {
          app.logger.warn({ err }, "Could not create idx_reservas_mesa_data_hora");
        }
      } catch (err) {
        // May have been created concurrently; log and continue
        app.logger.debug({ err }, "Table creation failed (may already exist)");
      }
    } else {
      // Table exists; ensure constraints and indices are present
      try {
        // Check and create CHECK constraints if missing
        const constraintsResult = await db.execute(
          sql`SELECT conname FROM pg_constraint WHERE conrelid = 'reservas'::regclass AND conname IN ('ck_reservas_numero_pessoas', 'ck_reservas_duracao_positiva')`
        );
        const constraintRows = Array.isArray(constraintsResult) ? constraintsResult : (constraintsResult as any)?.rows || [];
        const existingConstraints = new Set(constraintRows.map((r: any) => r.conname));

        if (!existingConstraints.has('ck_reservas_numero_pessoas')) {
          try {
            await db.execute(
              sql.raw(`ALTER TABLE reservas ADD CONSTRAINT ck_reservas_numero_pessoas CHECK (numero_pessoas >= 1 AND numero_pessoas <= 50)`)
            );
            app.logger.info("Added CHECK constraint ck_reservas_numero_pessoas");
          } catch (err) {
            app.logger.warn({ err }, "Could not add ck_reservas_numero_pessoas (may exist or rows violate)");
          }
        }

        if (!existingConstraints.has('ck_reservas_duracao_positiva')) {
          try {
            await db.execute(
              sql.raw(`ALTER TABLE reservas ADD CONSTRAINT ck_reservas_duracao_positiva CHECK (duracao > 0)`)
            );
            app.logger.info("Added CHECK constraint ck_reservas_duracao_positiva");
          } catch (err) {
            app.logger.warn({ err }, "Could not add ck_reservas_duracao_positiva (may exist or rows violate)");
          }
        }
      } catch (err) {
        app.logger.debug({ err }, "Could not check/add CHECK constraints");
      }

      // Ensure indices exist with exact names from migrations
      try {
        const indicesResult = await db.execute(
          sql`SELECT indexname FROM pg_indexes WHERE tablename = 'reservas' AND indexname IN ('idx_reservas_restaurante_data_hora', 'idx_reservas_mesa_data_hora')`
        );
        const indexRows = Array.isArray(indicesResult) ? indicesResult : (indicesResult as any)?.rows || [];
        const existingIndices = new Set(indexRows.map((r: any) => r.indexname));

        if (!existingIndices.has('idx_reservas_restaurante_data_hora')) {
          try {
            await db.execute(
              sql.raw(`CREATE INDEX IF NOT EXISTS idx_reservas_restaurante_data_hora ON reservas(restaurante_id, data_hora)`)
            );
            app.logger.info("Created index idx_reservas_restaurante_data_hora");
          } catch (err) {
            app.logger.warn({ err }, "Could not create idx_reservas_restaurante_data_hora");
          }
        }

        if (!existingIndices.has('idx_reservas_mesa_data_hora')) {
          try {
            await db.execute(
              sql.raw(`CREATE INDEX IF NOT EXISTS idx_reservas_mesa_data_hora ON reservas(mesa_id, data_hora)`)
            );
            app.logger.info("Created index idx_reservas_mesa_data_hora");
          } catch (err) {
            app.logger.warn({ err }, "Could not create idx_reservas_mesa_data_hora");
          }
        }
      } catch (err) {
        app.logger.debug({ err }, "Could not check/add indices");
      }

      // Ensure grupo_id column exists
      try {
        const grupoIdResult = await db.execute(
          sql`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'reservas' AND column_name = 'grupo_id'`
        );
        const grupoIdRows = Array.isArray(grupoIdResult) ? grupoIdResult : (grupoIdResult as any)?.rows || [];

        if (grupoIdRows.length === 0) {
          try {
            await db.execute(
              sql.raw(`ALTER TABLE reservas ADD COLUMN IF NOT EXISTS grupo_id uuid`)
            );
            app.logger.info("Added column grupo_id to reservas");
          } catch (err) {
            app.logger.warn({ err }, "Could not add grupo_id column");
          }
        }
      } catch (err) {
        app.logger.debug({ err }, "Could not check grupo_id column");
      }

      // Ensure grupo_id index exists
      try {
        const grupoIdIndexResult = await db.execute(
          sql`SELECT indexname FROM pg_indexes WHERE tablename = 'reservas' AND indexname = 'idx_reservas_restaurante_grupo_id'`
        );
        const indexRows = Array.isArray(grupoIdIndexResult) ? grupoIdIndexResult : (grupoIdIndexResult as any)?.rows || [];

        if (indexRows.length === 0) {
          try {
            await db.execute(
              sql.raw(`CREATE INDEX IF NOT EXISTS idx_reservas_restaurante_grupo_id ON reservas (restaurante_id, grupo_id)`)
            );
            app.logger.info("Created index idx_reservas_restaurante_grupo_id");
          } catch (err) {
            app.logger.warn({ err }, "Could not create idx_reservas_restaurante_grupo_id");
          }
        }
      } catch (err) {
        app.logger.debug({ err }, "Could not check grupo_id index");
      }
    }

    app.logger.debug("Reservas table structure verified");
  } catch (err) {
    // Extract safe SQLSTATE if available
    const sqlstate = (err as any)?.cause?.code || (err as any)?.code || "UNKNOWN";
    app.logger.warn(
      { codigo: sqlstate, mensagem: "Falha ao garantir tabela de reservas" },
      "Ensure reservas table"
    );
    // Do not throw - continue startup
  }
}

/**
 * Garante a tabela de transações de terminal de cartão (maquininha), usada pela integração
 * com a Stone por Deeplink e por outros terminais. Cada tentativa de cobrança no terminal é
 * registrada aqui antes de abrir o terminal, porque o resultado volta depois.
 *
 * Mesma estrutura da migração 20261105190046_transacoes_terminal (mesmos nomes de constraints
 * e de índices), então as duas podem rodar em qualquer ordem: tudo usa IF NOT EXISTS.
 * Os comandos rodam numa única transação (tudo ou nada). Nas inicializações normais, com a
 * tabela já criada, só faz uma consulta de leitura. Não lança erro: se falhar, registra o
 * código SQLSTATE e a subida continua.
 */
export async function garantirTabelaTransacoesTerminal(app: App): Promise<void> {
  const db = app.db as any;

  try {
    const existente = await db.execute(
      sql`SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'transacoes_terminal'`
    );
    // Colunas e índice neutros de provedor (migração 20261112171745_transacoes_terminal_neutra).
    // Tudo idempotente: o preenchimento de id_externo só toca linhas com id_externo vazio e atk preenchido.
    const neutros: string[] = [
      `ALTER TABLE "transacoes_terminal" ADD COLUMN IF NOT EXISTS "id_externo" text`,
      `ALTER TABLE "transacoes_terminal" ADD COLUMN IF NOT EXISTS "dados_provedor" jsonb`,
      `UPDATE "transacoes_terminal" SET "id_externo" = "atk" WHERE ("id_externo" IS NULL OR "id_externo" = '') AND "atk" IS NOT NULL AND "atk" <> ''`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "transacoes_terminal_restaurante_provedor_id_externo_uq" ON "transacoes_terminal" USING btree ("restaurante_id","provedor","id_externo") WHERE id_externo IS NOT NULL`,
    ];

    if (linhasDe(existente).length > 0) {
      // Tabela já criada: só aplica o que falta (uma leitura quando a coluna nova já existe)
      const coluna = await db.execute(
        sql`SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'transacoes_terminal' AND column_name = 'id_externo'`
      );
      if (linhasDe(coluna).length > 0) {
        app.logger.debug("Transacoes_terminal table structure verified");
        return;
      }
      await db.transaction(async (tx: any) => {
        for (const comando of neutros) {
          await tx.execute(sql.raw(comando));
        }
      });
      app.logger.info("Updated transacoes_terminal with provider-neutral columns");
      return;
    }

    const comandos: string[] = [
      `CREATE TABLE IF NOT EXISTS "transacoes_terminal" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "order_id" bigserial NOT NULL,
        "restaurante_id" text NOT NULL,
        "comanda_id" uuid NOT NULL,
        "pagamento_id" uuid,
        "provedor" text DEFAULT 'stone_deeplink' NOT NULL,
        "tipo_transacao" text NOT NULL,
        "tipo_parcelamento" text,
        "parcelas" integer,
        "valor" numeric(10, 2) NOT NULL,
        "status" text DEFAULT 'iniciada' NOT NULL,
        "atk" text,
        "itk" text,
        "retorno_bruto" text,
        "retorno_em" timestamp with time zone,
        "iniciada_por_id" text,
        "iniciada_por_nome" text,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL,
        "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
        CONSTRAINT "ck_transacoes_terminal_status" CHECK (status IN ('iniciada', 'confirmada', 'recusada', 'cancelada', 'sem_retorno')),
        CONSTRAINT "ck_transacoes_terminal_valor_positivo" CHECK (valor > 0),
        CONSTRAINT "ck_transacoes_terminal_parcelas" CHECK (parcelas IS NULL OR parcelas >= 1)
      )`,
      `DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'transacoes_terminal_restaurante_id_restaurante_id_fk'
          AND conrelid = 'transacoes_terminal'::regclass
        ) THEN
          ALTER TABLE "transacoes_terminal" ADD CONSTRAINT "transacoes_terminal_restaurante_id_restaurante_id_fk" FOREIGN KEY ("restaurante_id") REFERENCES "restaurante"("id") ON DELETE restrict ON UPDATE no action;
        END IF;
      END $$`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "transacoes_terminal_order_id_uq" ON "transacoes_terminal" USING btree ("order_id")`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "transacoes_terminal_restaurante_atk_uq" ON "transacoes_terminal" USING btree ("restaurante_id","atk") WHERE atk IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "idx_transacoes_terminal_restaurante_comanda" ON "transacoes_terminal" USING btree ("restaurante_id","comanda_id")`,
      `CREATE INDEX IF NOT EXISTS "idx_transacoes_terminal_restaurante_status_created_at" ON "transacoes_terminal" USING btree ("restaurante_id","status","created_at")`,
      ...neutros,
    ];

    await db.transaction(async (tx: any) => {
      for (const comando of comandos) {
        await tx.execute(sql.raw(comando));
      }
    });
    app.logger.info("Created transacoes_terminal table");
  } catch (err) {
    const sqlstate = (err as any)?.cause?.code || (err as any)?.code || "UNKNOWN";
    app.logger.warn(
      { codigo: sqlstate, mensagem: "Falha ao garantir tabela de transações de terminal" },
      "Ensure transacoes_terminal table"
    );
    // Não lança: a subida continua
  }
}

/**
 * Garante a tabela de mensagens de contato (problemas, sugestões e dúvidas enviados pelo app).
 *
 * Mesma estrutura da migração 20261112031359_mensagens_contato (mesmos nomes de constraints e
 * de índices), então as duas podem rodar em qualquer ordem: tudo usa IF NOT EXISTS.
 * Roda numa única transação. Com a tabela já criada, só faz uma consulta de leitura.
 * Não lança erro: se falhar, registra o código SQLSTATE e a subida continua.
 */
export async function garantirTabelaMensagensContato(app: App): Promise<void> {
  const db = app.db as any;

  try {
    const existente = await db.execute(
      sql`SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'mensagens_contato'`
    );
    if (linhasDe(existente).length > 0) {
      app.logger.debug("Mensagens_contato table structure verified");
      return;
    }

    const comandos: string[] = [
      `CREATE TABLE IF NOT EXISTS "mensagens_contato" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "restaurante_id" text NOT NULL,
        "usuario_id" text,
        "usuario_nome" text NOT NULL,
        "usuario_papel" text NOT NULL,
        "restaurante_nome" text NOT NULL,
        "tipo" text NOT NULL,
        "mensagem" text NOT NULL,
        "versao_app" text,
        "plataforma" text,
        "tela_origem" text,
        "status" text DEFAULT 'recebida' NOT NULL,
        "email_aviso_enviado" boolean DEFAULT false NOT NULL,
        "email_aviso_erro" text,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL,
        "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
        CONSTRAINT "ck_mensagens_contato_tipo" CHECK (tipo IN ('problema', 'sugestao', 'duvida')),
        CONSTRAINT "ck_mensagens_contato_status" CHECK (status IN ('recebida', 'em_analise', 'resolvida')),
        CONSTRAINT "ck_mensagens_contato_plataforma" CHECK (plataforma IS NULL OR plataforma IN ('android', 'ios'))
      )`,
      `DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'mensagens_contato_restaurante_id_restaurante_id_fk'
          AND conrelid = 'mensagens_contato'::regclass
        ) THEN
          ALTER TABLE "mensagens_contato" ADD CONSTRAINT "mensagens_contato_restaurante_id_restaurante_id_fk" FOREIGN KEY ("restaurante_id") REFERENCES "restaurante"("id") ON DELETE restrict ON UPDATE no action;
        END IF;
      END $$`,
      `DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'mensagens_contato_usuario_id_usuarios_id_fk'
          AND conrelid = 'mensagens_contato'::regclass
        ) THEN
          ALTER TABLE "mensagens_contato" ADD CONSTRAINT "mensagens_contato_usuario_id_usuarios_id_fk" FOREIGN KEY ("usuario_id") REFERENCES "usuarios"("id") ON DELETE set null ON UPDATE no action;
        END IF;
      END $$`,
      `CREATE INDEX IF NOT EXISTS "idx_mensagens_contato_restaurante_created_at" ON "mensagens_contato" USING btree ("restaurante_id","created_at")`,
      `CREATE INDEX IF NOT EXISTS "idx_mensagens_contato_usuario_created_at" ON "mensagens_contato" USING btree ("usuario_id","created_at")`,
    ];

    await db.transaction(async (tx: any) => {
      for (const comando of comandos) {
        await tx.execute(sql.raw(comando));
      }
    });
    app.logger.info("Created mensagens_contato table");
  } catch (err) {
    const sqlstate = (err as any)?.cause?.code || (err as any)?.code || "UNKNOWN";
    app.logger.warn(
      { codigo: sqlstate, mensagem: "Falha ao garantir tabela de mensagens de contato" },
      "Ensure mensagens_contato table"
    );
    // Não lança: a subida continua
  }
}

/**
 * Garante o índice único de prato_insumos (um insumo só aparece uma vez na ficha de cada prato),
 * sem arriscar a subida: o banco pode já ter pares repetidos e o índice único falharia.
 * Com o índice já criado, faz só uma consulta leve. Sem o índice, conta os pares repetidos:
 * zero cria o índice; mais que zero NÃO cria e avisa no log (só números, nunca nomes).
 * Nunca apaga nem altera registros. Não lança erro: se falhar, registra o código SQLSTATE e a
 * subida continua.
 */
export async function garantirIndiceUnicoPratoInsumos(app: App): Promise<void> {
  const db = app.db as any;

  try {
    const existente = await db.execute(
      sql`SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'prato_insumos' AND indexname = 'prato_insumos_prato_insumo_uq'`
    );
    if (linhasDe(existente).length > 0) {
      app.logger.debug("Prato_insumos unique index verified");
      return;
    }

    const contagem = await db.execute(
      sql`SELECT count(*)::int AS pares FROM (SELECT 1 FROM "prato_insumos" GROUP BY "prato_id", "insumo_id" HAVING count(*) > 1) AS repetidos`
    );
    const pares = Number(linhasDe(contagem)[0]?.pares ?? 0);

    if (pares > 0) {
      app.logger.warn(
        { paresRepetidos: pares },
        "O índice único de prato_insumos não foi criado por haver duplicatas; elas precisam ser resolvidas manualmente"
      );
      return;
    }

    await db.execute(
      sql.raw(`CREATE UNIQUE INDEX IF NOT EXISTS "prato_insumos_prato_insumo_uq" ON "prato_insumos" USING btree ("prato_id","insumo_id")`)
    );
    app.logger.info("Created prato_insumos unique index");
  } catch (err) {
    const sqlstate = (err as any)?.cause?.code || (err as any)?.code || "UNKNOWN";
    app.logger.warn(
      { codigo: sqlstate, mensagem: "Falha ao garantir índice único de prato_insumos" },
      "Ensure prato_insumos unique index"
    );
    // Não lança: a subida continua
  }
}

/**
 * Garante o valor 'vale_refeicao' no tipo enumerado forma_pagamento (idempotente).
 * Só acrescenta o valor se ainda não existir; nunca apaga nem altera registros.
 * Não lança erro: se falhar, registra o código SQLSTATE e a subida continua.
 */
export async function garantirFormaPagamentoValeRefeicao(app: App): Promise<void> {
  const db = app.db as any;

  try {
    await db.execute(
      sql.raw(`ALTER TYPE "forma_pagamento" ADD VALUE IF NOT EXISTS 'vale_refeicao'`)
    );
  } catch (err) {
    const sqlstate = (err as any)?.cause?.code || (err as any)?.code || "UNKNOWN";
    app.logger.warn(
      { codigo: sqlstate, mensagem: "Falha ao garantir o valor vale_refeicao em forma_pagamento" },
      "Ensure forma_pagamento vale_refeicao"
    );
    // Não lança: a subida continua
  }
}

/**
 * Garante a estrutura do número de pedido sequencial (idempotente, só cria o que falta):
 * a tabela contador_numero_pedido (uma linha por restaurante), a coluna numero_pedido em comandas
 * e em comandas_historico e os índices únicos parciais (restaurante + número, só com número).
 *
 * Mesmos nomes da migração 20261207163057_concerned_black_crow, então as duas podem rodar em
 * qualquer ordem. Nunca preenche número em comandas existentes, nunca apaga nem altera registros.
 * Não lança erro: se falhar, registra o código SQLSTATE e a subida continua.
 */
export async function garantirNumeroPedido(app: App): Promise<void> {
  const db = app.db as any;

  try {
    const comandos: string[] = [
      `CREATE TABLE IF NOT EXISTS "contador_numero_pedido" (
        "restaurante_id" text PRIMARY KEY NOT NULL,
        "ultimo_numero" integer DEFAULT 0 NOT NULL
      )`,
      `DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'contador_numero_pedido_restaurante_id_restaurante_id_fk'
          AND conrelid = 'contador_numero_pedido'::regclass
        ) THEN
          ALTER TABLE "contador_numero_pedido" ADD CONSTRAINT "contador_numero_pedido_restaurante_id_restaurante_id_fk" FOREIGN KEY ("restaurante_id") REFERENCES "restaurante"("id") ON DELETE restrict ON UPDATE no action;
        END IF;
      END $$`,
      `ALTER TABLE "comandas" ADD COLUMN IF NOT EXISTS "numero_pedido" integer`,
      `ALTER TABLE "comandas_historico" ADD COLUMN IF NOT EXISTS "numero_pedido" integer`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_comandas_restaurante_numero_pedido" ON "comandas" USING btree ("restaurante_id","numero_pedido") WHERE "comandas"."numero_pedido" IS NOT NULL`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_comandas_historico_restaurante_numero_pedido" ON "comandas_historico" USING btree ("restaurante_id","numero_pedido") WHERE "comandas_historico"."numero_pedido" IS NOT NULL`,
    ];

    await db.transaction(async (tx: any) => {
      for (const comando of comandos) {
        await tx.execute(sql.raw(comando));
      }
    });
    app.logger.debug("Numero_pedido structure verified");
  } catch (err) {
    const sqlstate = (err as any)?.cause?.code || (err as any)?.code || "UNKNOWN";
    app.logger.warn(
      { codigo: sqlstate, mensagem: "Falha ao garantir a estrutura do número de pedido" },
      "Ensure numero_pedido"
    );
    // Não lança: a subida continua
  }
}

/**
 * Impressão dos tickets da cozinha: colunas `pedidos.ticket_impresso_em` e
 * `pedidos.ticket_cancelamento_impresso_em` (migração 20261207135511_fluffy_shiva) e as colunas da
 * impressora de rede do restaurante (`restaurante.impressora_ip` e `restaurante.impressora_porta`).
 * Confere o information_schema e cria só o que falta (ADD COLUMN IF NOT EXISTS). Idempotente.
 * Não lança erro: se falhar, registra no log e a subida continua.
 * Devolve quantas colunas foram criadas.
 */
const COLUNAS_IMPRESSAO: Array<[tabela: string, coluna: string, definicao: string]> = [
  ["pedidos", "ticket_impresso_em", "timestamp with time zone"],
  ["pedidos", "ticket_cancelamento_impresso_em", "timestamp with time zone"],
  ["pedidos", "ticket_reserva_em", "timestamp with time zone"],
  ["pedidos", "ticket_reserva_dispositivo", "text"],
  ["pedidos", "ticket_alterado", "boolean DEFAULT false"],
  ["restaurante", "impressora_ip", "text"],
  ["restaurante", "impressora_porta", "integer DEFAULT 9100"],
];

export async function garantirColunasDeImpressao(app: App): Promise<number> {
  const db = app.db as any;
  let criadas = 0;

  try {
    let existentes: any[] = [];
    try {
      const result = await db.execute(
        sql`SELECT table_name, column_name
            FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND ((table_name = 'pedidos' AND column_name IN ('ticket_impresso_em', 'ticket_cancelamento_impresso_em'))
                OR (table_name = 'restaurante' AND column_name IN ('impressora_ip', 'impressora_porta')))`
      );
      existentes = linhasDe(result);
    } catch (queryErr) {
      app.logger.warn({ err: queryErr }, "Failed to query information_schema for print columns - proceeding anyway");
    }

    const jaExiste = new Set(existentes.map((r: any) => `${r.table_name}.${r.column_name}`));

    for (const [tabela, coluna, definicao] of COLUNAS_IMPRESSAO) {
      if (jaExiste.has(`${tabela}.${coluna}`)) continue;
      try {
        await db.execute(sql.raw(`ALTER TABLE "${tabela}" ADD COLUMN IF NOT EXISTS "${coluna}" ${definicao}`));
        criadas++;
      } catch (err) {
        app.logger.error({ err, tabela, coluna }, "Failed to add missing print column at startup");
      }
    }

    if (criadas > 0) {
      app.logger.warn({ criadas }, "Missing print columns were created at startup");
    } else {
      app.logger.debug("Print columns already present");
    }
  } catch (err) {
    app.logger.error({ err }, "Failed to check print columns at startup");
  }

  return criadas;
}
