import { PAPER_PROFILE_80, type PaperProfile } from "@/utils/printer";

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

const TALL = (t: string) => "<font size='tall'>" + t + "</font>";
const BOLD = (t: string) => "<b>" + t + "</b>";

function linhaCentro(texto: string): string {
  return "[C]" + texto;
}
function linhaEsq(texto: string): string {
  return "[L]" + texto;
}

function cabecalho(data: KitchenTicketData, kind: KitchenTicketKind, profile: PaperProfile): string[] {
  const cols = profile.columns;
  const out: string[] = [];
  out.push(linhaCentro(BOLD("PRODUCAO")));
  if (kind === "producao" && data.itens.some((i) => i.alterado)) out.push(linhaCentro(TALL(BOLD("*** ALTERACAO ***"))));
  if (kind === "cancelamento") out.push(linhaCentro(TALL(BOLD("*** CANCELADO ***"))));
  if (kind === "reimpressao") out.push(linhaCentro(BOLD("REIMPRESSAO")));

  // Titulo da comanda em altura dupla (as 48 colunas continuam valendo)
  let titulo: string;
  const numPedido = sanitizeKitchenText(data.numeroComanda).replace(/^#+\s*/, "");
  const numTxt = numPedido ? "#" + numPedido : "";
  if (data.tipo === "delivery") {
    const cli = sanitizeKitchenText(data.clienteNome);
    titulo = ["DELIVERY", numTxt, cli].filter(Boolean).join(" ");
  } else {
    const rot = sanitizeKitchenText(data.rotulo);
    const num = data.mesaNumero !== null && data.mesaNumero !== undefined && String(data.mesaNumero) !== "" ? sanitizeKitchenText(data.mesaNumero) : "";
    titulo = ["MESA " + (rot || num), numTxt].join(" ").trim();
  }
  for (const l of wrapKitchenText(titulo, cols)) out.push(linhaEsq(TALL(l)));

  const garcom = sanitizeKitchenText(data.garcomNome);
  const hora = horaBrasilia(data.lancadoEm);
  const sub = garcom ? garcom + "  " + hora : hora;
  for (const l of wrapKitchenText(sub, cols)) out.push(linhaEsq(l));
  return out;
}

export function buildKitchenTicket(
  data: KitchenTicketData,
  kind: KitchenTicketKind = "producao",
  profile: PaperProfile = PAPER_PROFILE_80,
): string {
  const cols = profile.columns;
  const sep = linhaEsq("-".repeat(cols));
  const out = cabecalho(data, kind, profile);
  out.push(sep);

  for (const item of data.itens) {
    const qtd = Math.max(0, Math.round(Number(item.quantidade) || 0));
    const nome = sanitizeKitchenText(item.nome) || "Prato";
    const prefixo = qtd + "x ";
    // Altura dupla nao reduz as colunas; quebra pelo limite do perfil
    const linhas = wrapKitchenText((item.alterado && kind !== "cancelamento" ? "ALTERADO " : "") + prefixo + nome, cols);
    for (const l of linhas) out.push(linhaEsq(TALL(BOLD(l))));

    if (kind === "cancelamento") {
      const motivo = sanitizeKitchenText(item.motivo);
      if (motivo) for (const l of wrapKitchenText("Motivo: " + motivo, cols)) out.push(linhaEsq(l));
    } else {
      const obs = sanitizeKitchenText(item.observacao);
      if (obs) for (const l of wrapKitchenText("OBS: " + obs, cols)) out.push(linhaEsq(BOLD(l)));
    }
  }

  out.push(sep);
  out.push("", "", "", "");
  return out.join("\n");
}

export const buildProductionTicket = (data: KitchenTicketData, profile: PaperProfile = PAPER_PROFILE_80) =>
  buildKitchenTicket(data, "producao", profile);
export const buildCancellationTicket = (data: KitchenTicketData, profile: PaperProfile = PAPER_PROFILE_80) =>
  buildKitchenTicket(data, "cancelamento", profile);
export const buildReprintTicket = (data: KitchenTicketData, profile: PaperProfile = PAPER_PROFILE_80) =>
  buildKitchenTicket(data, "reimpressao", profile);
