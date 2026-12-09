import { PAPER_PROFILE_KITCHEN_80, type PaperProfile } from "@/utils/printer";

// Tickets de producao da cozinha (perfil de 80 mm, 48 colunas, fonte padrao; nunca a fonte B).
// Marcacoes da biblioteca: [C]/[L] alinham a linha, <font size='tall'> e altura dupla, <b> e negrito.
// Altura dupla mantem as 48 colunas por linha (largura dupla cairia para 24).

export type KitchenTicketItem = {
  quantidade: number;
  nome: string;
  observacao?: string | null;
  motivo?: string | null; // so no ticket de cancelamento
  alterado?: boolean; // item ja impresso que foi editado
};

export type KitchenTicketData = {
  tipo: "mesa" | "delivery";
  mesaNumero?: number | string | null;
  rotulo?: string | null;
  numeroComanda?: string | null; // numero do pedido (mesa e delivery)
  clienteNome?: string | null;
  garcomNome?: string | null;
  /** Texto completo da linha do responsavel ("Cancelado por: Ana"); sem ele, vale "Garcom: <garcomNome>". */
  linhaResponsavel?: string | null;
  lancadoEm?: Date | string | number | null; // hora do lancamento
  itens: KitchenTicketItem[];
};

export type KitchenTicketKind = "producao" | "cancelamento" | "reimpressao";

// Colchetes e sinais de menor/maior viram parenteses, para a biblioteca nao ler como marcacao.
export function sanitizeKitchenText(text: unknown): string {
  return String(text ?? "")
    .replace(/[\[<]/g, "(")
    .replace(/[\]>]/g, ")")
    .replace(/\s+/g, " ")
    .trim();
}

// Quebra por palavras em ate `width` caracteres; palavra maior que a linha e dividida.
export function wrapKitchenText(text: string, width: number): string[] {
  const words = text.split(" ").filter(Boolean);
  const lines: string[] = [];
  let atual = "";
  for (let w of words) {
    while (w.length > width) {
      if (atual) { lines.push(atual); atual = ""; }
      lines.push(w.slice(0, width));
      w = w.slice(width);
    }
    if (!atual) atual = w;
    else if (atual.length + 1 + w.length <= width) atual += " " + w;
    else { lines.push(atual); atual = w; }
  }
  if (atual) lines.push(atual);
  return lines.length ? lines : [""];
}

// HH:MM no horario de Brasilia (UTC-3, sem horario de verao).
export function horaBrasilia(valor?: Date | string | number | null): string {
  const d = valor === undefined || valor === null ? new Date() : new Date(valor);
  if (isNaN(d.getTime())) return "--:--";
  const b = new Date(d.getTime() - 3 * 60 * 60 * 1000);
  const p = (n: number) => (n < 10 ? "0" : "") + n;
  return p(b.getUTCHours()) + ":" + p(b.getUTCMinutes());
}

// DD/MM/AAAA HH:MM no horario de Brasilia.
export function dataHoraBrasilia(valor?: Date | string | number | null): string {
  const d = valor === undefined || valor === null ? new Date() : new Date(valor);
  if (isNaN(d.getTime())) return "--/--/---- --:--";
  const b = new Date(d.getTime() - 3 * 60 * 60 * 1000);
  const p = (n: number) => (n < 10 ? "0" : "") + n;
  return p(b.getUTCDate()) + "/" + p(b.getUTCMonth() + 1) + "/" + b.getUTCFullYear() + " " + horaBrasilia(valor);
}

const TALL = (t: string) => "<font size='tall'>" + t + "</font>"; // altura dupla (48 colunas)
const BIG = (t: string) => "<font size='big'>" + t + "</font>"; // largura e altura duplas (24 colunas)
const BOLD = (t: string) => "<b>" + t + "</b>";
const BIG_COLUMNS = 24;

function linhaCentro(texto: string): string {
  return "[C]" + texto;
}
function linhaEsq(texto: string): string {
  return "[L]" + texto;
}

function cabecalho(data: KitchenTicketData, kind: KitchenTicketKind, profile: PaperProfile): string[] {
  const cols = profile.columns;
  const out: string[] = [];
  out.push(linhaCentro(BOLD("COZINHA")));
  out.push(linhaEsq("=".repeat(cols)));
  if (kind === "cancelamento") out.push(linhaCentro(TALL(BOLD("*** CANCELADO ***"))));
  else if (kind === "reimpressao") out.push(linhaCentro(TALL(BOLD("REIMPRESSAO"))));
  else if (data.itens.some((i) => i.alterado)) out.push(linhaCentro(TALL(BOLD("*** ALTERACAO ***"))));

  const numPedido = sanitizeKitchenText(data.numeroComanda).replace(/^#+\s*/, "");
  if (data.tipo === "delivery") {
    out.push(linhaEsq(BIG("DELIVERY")));
  } else {
    const num = sanitizeKitchenText(data.mesaNumero);
    for (const l of wrapKitchenText(("MESA " + num).trim(), BIG_COLUMNS)) out.push(linhaEsq(BIG(l)));
  }
  if (numPedido) for (const l of wrapKitchenText("PEDIDO #" + numPedido, cols)) out.push(linhaEsq(TALL(BOLD(l))));

  if (data.tipo === "delivery") {
    const cli = sanitizeKitchenText(data.clienteNome);
    if (cli) for (const l of wrapKitchenText("Cliente: " + cli, cols)) out.push(linhaEsq(l));
  } else {
    const rot = sanitizeKitchenText(data.rotulo);
    if (rot) for (const l of wrapKitchenText("Comanda: " + rot, cols)) out.push(linhaEsq(l));
  }

  out.push("");
  const garcom = sanitizeKitchenText(data.garcomNome);
  const quando = dataHoraBrasilia(data.lancadoEm);
  const linha = sanitizeKitchenText(data.linhaResponsavel);
  const esq = linha || (garcom ? "Garcom: " + garcom : "");
  if (!esq) out.push("[R]" + quando);
  else if (esq.length + 1 + quando.length <= cols) out.push("[L]" + esq + "[R]" + quando);
  else {
    for (const l of wrapKitchenText(esq, cols)) out.push(linhaEsq(l));
    out.push("[R]" + quando);
  }
  return out;
}

export function buildKitchenTicket(
  data: KitchenTicketData,
  kind: KitchenTicketKind = "producao",
  profile: PaperProfile = PAPER_PROFILE_KITCHEN_80,
): string {
  const cols = profile.columns;
  const sep = linhaEsq("-".repeat(cols));
  const out = cabecalho(data, kind, profile);
  out.push(sep);
  out.push("");

  let totalItens = 0;
  data.itens.forEach((item, idx) => {
    if (idx > 0) out.push("", sep, "");
    const qtd = Math.max(0, Math.round(Number(item.quantidade) || 0));
    totalItens += qtd;
    const nome = (sanitizeKitchenText(item.nome) || "Prato").toUpperCase();
    const prefixo = (item.alterado && kind !== "cancelamento" ? "ALTERADO " : "") + qtd + "  ";
    // Altura dupla nao reduz as colunas; linhas seguintes alinham com o nome
    const linhas = wrapKitchenText(nome, Math.max(10, cols - prefixo.length));
    linhas.forEach((l, i) => out.push(linhaEsq(TALL(BOLD((i === 0 ? prefixo : " ".repeat(prefixo.length)) + l)))));

    if (kind === "cancelamento") {
      const motivo = sanitizeKitchenText(item.motivo);
      if (motivo) for (const l of wrapKitchenText("> Motivo: " + motivo, cols - 3)) out.push(linhaEsq("   " + l));
    } else {
      const obs = sanitizeKitchenText(item.observacao);
      if (obs) for (const l of wrapKitchenText("> " + obs, cols - 3)) out.push(linhaEsq("   " + BOLD(l)));
    }
  });

  out.push("");
  out.push("[L]" + totalItens + (totalItens === 1 ? " item" : " itens") + "[R]Impresso as " + horaBrasilia());
  out.push(linhaEsq("=".repeat(cols)));
  return out.join("\n");
}

export const buildProductionTicket = (data: KitchenTicketData, profile: PaperProfile = PAPER_PROFILE_KITCHEN_80) =>
  buildKitchenTicket(data, "producao", profile);
export const buildCancellationTicket = (data: KitchenTicketData, profile: PaperProfile = PAPER_PROFILE_KITCHEN_80) =>
  buildKitchenTicket(data, "cancelamento", profile);
export const buildReprintTicket = (data: KitchenTicketData, profile: PaperProfile = PAPER_PROFILE_KITCHEN_80) =>
  buildKitchenTicket(data, "reimpressao", profile);
