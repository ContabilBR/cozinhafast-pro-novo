// Numero do pedido mostrado em todas as telas e impressoes.
// Ordem: numero_pedido_exibicao, depois numero_comanda, depois os 8 ultimos caracteres do id.
type ComOuEntrega = {
  id?: string | number | null;
  numero_pedido_exibicao?: string | null;
  numero_comanda?: string | null;
  comanda?: { id?: string | number | null; numero_pedido_exibicao?: string | null; numero_comanda?: string | null } | null;
} | null | undefined;

function limpo(v: unknown): string {
  return v === null || v === undefined ? "" : String(v).trim().replace(/^#/, "");
}

export function numeroPedidoTexto(c: ComOuEntrega): string {
  if (!c) return "";
  const direto = limpo(c.numero_pedido_exibicao) || limpo(c.comanda?.numero_pedido_exibicao);
  if (direto) return direto;
  const cmd = limpo(c.numero_comanda) || limpo(c.comanda?.numero_comanda);
  if (cmd) return cmd;
  const id = limpo(c.comanda?.id) || limpo(c.id);
  return id ? id.slice(-8).toUpperCase() : "";
}

// "#012"
export function numeroPedidoCurto(c: ComOuEntrega): string {
  const t = numeroPedidoTexto(c);
  return t ? "#" + t : "";
}

// "Pedido 012"
export function numeroPedidoRotulo(c: ComOuEntrega): string {
  const t = numeroPedidoTexto(c);
  return t ? "Pedido " + t : "";
}

// Numero vindo como inteiro (ex.: numero_sequencial) com 3 digitos.
export function formatarNumeroInteiro(n: number | string | null | undefined): string {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return "";
  return String(Math.trunc(v)).padStart(3, "0");
}
