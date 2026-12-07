/**
 * Número de pedido: curto, sequencial por restaurante, só para exibição (a chave de tudo continua
 * sendo o uuid da comanda).
 *
 * proximoNumeroPedido: UM único comando no banco (INSERT ... ON CONFLICT DO UPDATE ... RETURNING)
 * que cria a linha do contador do restaurante com 1 ou soma 1 e devolve o novo valor. O banco
 * serializa as duas pontas sobre a mesma linha, então duas comandas simultâneas nunca recebem o
 * mesmo número. Nunca use o maior número da tabela de comandas (comandas fechadas saem dela).
 * Precisa rodar na MESMA transação que grava a comanda; número consumido não volta (cancelar ou
 * apagar a comanda deixa um buraco, o que é aceito).
 *
 * formatarNumeroPedido: única regra de exibição. Mínimo de 3 dígitos com zeros à esquerda
 * (1 -> 001, 42 -> 042); acima de 999 mostra todos os dígitos. Comanda antiga, sem número, mostra
 * o código antigo: os 8 últimos caracteres do uuid em maiúsculas.
 */
import { sql } from "drizzle-orm";

export async function proximoNumeroPedido(tx: any, restauranteId: string): Promise<number> {
  const resultado = await tx.execute(
    sql`INSERT INTO contador_numero_pedido (restaurante_id, ultimo_numero)
        VALUES (${restauranteId}, 1)
        ON CONFLICT (restaurante_id)
        DO UPDATE SET ultimo_numero = contador_numero_pedido.ultimo_numero + 1
        RETURNING ultimo_numero`
  );
  const linhas: any[] = Array.isArray(resultado) ? resultado : resultado?.rows ?? [];
  const numero = Number(linhas[0]?.ultimo_numero);
  if (!Number.isInteger(numero) || numero < 1) {
    throw new Error("Não foi possível gerar o número do pedido.");
  }
  return numero;
}

export function formatarNumeroPedido(numeroPedido: number | null | undefined, comandaId: string): string {
  if (typeof numeroPedido === "number" && Number.isInteger(numeroPedido) && numeroPedido > 0) {
    return String(numeroPedido).padStart(3, "0");
  }
  return String(comandaId ?? "").slice(-8).toUpperCase();
}

/** Campos acrescentados a toda resposta que devolve uma comanda. */
export function camposNumeroPedido(c: { id?: any; comandaId?: any; numeroPedido?: number | null; numero_pedido?: number | null }) {
  const numero = c.numeroPedido ?? c.numero_pedido ?? null;
  const id = String(c.id ?? c.comandaId ?? "");
  return { numero_pedido: numero, numero_pedido_exibicao: formatarNumeroPedido(numero, id) };
}
