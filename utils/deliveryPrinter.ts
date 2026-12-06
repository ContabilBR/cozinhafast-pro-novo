import { getNetworkPrinterConfig, printBluetooth, printNetwork, PAPER_PROFILE_80, type PaperProfile } from "./printer";
import { Platform } from "react-native";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ViaEntregaParams {
  restaurante: string;
  codigo: string;
  criadoEm: string;
  horarioLimite?: string;
  clienteNome: string;
  clienteTelefone?: string;
  endereco?: string;
  bairro?: string;
  complemento?: string;
  cep?: string;
  referencia?: string;
  observacaoGeral?: string;
  itens: {
    quantidade: number;
    nome: string;
    preco: number;
    observacao?: string;
    cancelado?: boolean;
  }[];
  subtotal: number;
  taxaEntrega: number;
  total: number;
  pagamento: {
    jaFoiPago: boolean;
    forma: string;
    trocoParaRef?: string;
    troco?: number;
  };
  entregadorNome?: string;
  saiuEm?: string;
}

export interface EtiquetaParams {
  codigo: string;
  clienteNome: string;
  bairro?: string;
  pagamento: { jaFoiPago: boolean; total: number };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

// O delivery imprime em papel de 80 mm (48 colunas).
const W = PAPER_PROFILE_80.columns;

function removeAcentos(text: string): string {
  return text
    .replace(/[áàãâä]/g, "a")
    .replace(/[ÁÀÃÂÄ]/g, "A")
    .replace(/[éèêë]/g, "e")
    .replace(/[ÉÈÊË]/g, "E")
    .replace(/[íìîï]/g, "i")
    .replace(/[ÍÌÎÏ]/g, "I")
    .replace(/[óòõôö]/g, "o")
    .replace(/[ÓÒÕÔÖ]/g, "O")
    .replace(/[úùûü]/g, "u")
    .replace(/[ÚÙÛÜ]/g, "U")
    .replace(/[ç]/g, "c")
    .replace(/[Ç]/g, "C")
    .replace(/[ñ]/g, "n")
    .replace(/[Ñ]/g, "N");
}

// Quebra por palavras, sem cortar palavra; palavra maior que a largura e dividida.
// widthOf(i) e a largura da linha i (permite recuo nas linhas de continuacao).
function wrapWords(text: string, widthOf: (i: number) => number): string[] {
  const out: string[] = [];
  let cur = "";
  for (let word of text.split(/\s+/).filter(Boolean)) {
    while (word.length > widthOf(out.length)) {
      if (cur) { out.push(cur); cur = ""; }
      const cut = widthOf(out.length);
      out.push(word.slice(0, cut));
      word = word.slice(cut);
    }
    if (!cur) cur = word;
    else if ((cur + " " + word).length <= widthOf(out.length)) cur += " " + word;
    else { out.push(cur); cur = word; }
  }
  if (cur) out.push(cur);
  return out;
}

// Texto livre (sem acentos) quebrado na largura do papel; devolve as linhas unidas por \n.
function wrapText(text: string): string {
  return wrapWords(removeAcentos(text), () => W).join("\n");
}

function center(text: string): string {
  return wrapWords(removeAcentos(text), () => W)
    .map((l) => " ".repeat(Math.max(0, Math.floor((W - l.length) / 2))) + l)
    .join("\n");
}

function row(left: string, right: string): string {
  const l = removeAcentos(left);
  const r = removeAcentos(right);
  const space = Math.max(1, W - l.length - r.length);
  return l + " ".repeat(space) + r;
}

function sep(): string {
  return "-".repeat(W);
}

function sepDouble(): string {
  return "=".repeat(W);
}

function formatMoney(value: number): string {
  return "R$ " + Number(value).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yyyy = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${dd}/${mm}/${yyyy} ${hh}:${min}`;
}

function formatHHMM(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${min}`;
}

function formaLabel(forma: string): string {
  const map: Record<string, string> = {
    pix: "Pix",
    dinheiro: "Dinheiro",
    "cartao de credito": "Cartao de credito",
    "cartao de debito": "Cartao de debito",
    credito: "Cartao de credito",
    debito: "Cartao de debito",
  };
  const key = removeAcentos(forma.toLowerCase());
  return map[key] || removeAcentos(forma);
}

// ─── formatViaEntrega ─────────────────────────────────────────────────────────

export function formatViaEntrega(params: ViaEntregaParams): string {
  console.log("[deliveryPrinter] formatViaEntrega called for codigo:", params.codigo);
  const lines: string[] = [];

  // 1. Cabeçalho
  lines.push(center(params.restaurante));
  lines.push(center("DELIVERY"));
  lines.push(sep());

  // 2. Pedido
  lines.push(center("PEDIDO #" + params.codigo.toUpperCase()));
  lines.push(wrapText(formatDateTime(params.criadoEm)));
  if (params.horarioLimite) {
    lines.push(wrapText("Entrega ate " + params.horarioLimite));
  }

  // 3. Cliente e endereço
  lines.push(sep());
  lines.push(removeAcentos("CLIENTE E ENDERECO:"));
  lines.push(wrapText(params.clienteNome));
  if (params.clienteTelefone) lines.push(wrapText(params.clienteTelefone));
  if (params.endereco) lines.push(wrapText(params.endereco));
  if (params.bairro) lines.push(wrapText(params.bairro));
  if (params.complemento) lines.push(wrapText(params.complemento));
  if (params.cep) lines.push(wrapText("CEP: " + params.cep));
  if (params.referencia) lines.push(wrapText("Ref: " + params.referencia));
  if (params.observacaoGeral) {
    lines.push(wrapText("** OBS: " + params.observacaoGeral + " **"));
  }

  // 4. Itens
  lines.push(sep());
  lines.push("ITENS:");
  const itensAtivos = params.itens.filter((i) => !i.cancelado);
  for (const item of itensAtivos) {
    const prefix = item.quantidade + "x ";
    const indent = " ".repeat(prefix.length);
    const precoTotal = formatMoney(item.preco * item.quantidade);
    const nomeLinhas = wrapWords(removeAcentos(item.nome), (i) => (i === 0 ? W - prefix.length - precoTotal.length - 1 : W - prefix.length));
    const primeira = nomeLinhas.shift() || "";
    lines.push(row(prefix + primeira, precoTotal));
    for (const l of nomeLinhas) lines.push(indent + l);
    if (item.quantidade > 1) lines.push(indent + "(" + formatMoney(item.preco) + " cada)");
    if (item.observacao) {
      // Continuacao recuada, alinhada depois do sinal de maior
      const obsLinhas = wrapWords(removeAcentos(item.observacao), (i) => W - 4);
      obsLinhas.forEach((l, i) => lines.push((i === 0 ? "  > " : "    ") + l));
    }
  }

  // 5. Totais
  lines.push(sep());
  lines.push(row("Subtotal:", formatMoney(params.subtotal)));
  lines.push(row("Taxa de entrega:", formatMoney(params.taxaEntrega)));
  lines.push(row("TOTAL:", formatMoney(params.total)));

  // 6. Pagamento
  lines.push(sepDouble());
  const pag = params.pagamento;
  const forma = formaLabel(pag.forma);
  if (pag.jaFoiPago) {
    lines.push(center("JA PAGO"));
    lines.push(center(forma));
    lines.push(center("NAO COBRAR NA ENTREGA"));
  } else {
    lines.push(center("COBRAR NA ENTREGA:"));
    lines.push(center(formatMoney(params.total)));
    const formaLower = removeAcentos(pag.forma.toLowerCase());
    if (formaLower === "dinheiro") {
      lines.push(center("Forma: Dinheiro"));
      if (pag.trocoParaRef) {
        // Parse "Troco para R$ X,XX" or "Troco para R$ X.XX"
        const match = pag.trocoParaRef.match(/[\d.,]+/);
        const trocoParaVal = match ? parseFloat(match[0].replace(",", ".")) : 0;
        const trocoDevolver = trocoParaVal > 0 ? trocoParaVal - params.total : 0;
        lines.push(wrapText("Cliente paga com " + formatMoney(trocoParaVal)));
        if (trocoDevolver > 0) {
          lines.push(wrapText("Levar troco de " + formatMoney(trocoDevolver)));
        } else {
          lines.push(center("Levar troco"));
        }
      }
    } else if (formaLower === "pix") {
      lines.push(center("Forma: Pix"));
      lines.push(center("Cliente paga por Pix"));
    } else {
      lines.push(center("Forma: " + forma));
      lines.push(center("Levar a maquininha"));
    }
  }

  // 7. Entregador
  lines.push(sep());
  lines.push("ENTREGADOR:");
  if (params.entregadorNome) {
    lines.push(wrapText(params.entregadorNome));
    if (params.saiuEm) {
      lines.push(wrapText("Saiu: " + formatHHMM(params.saiuEm)));
    }
  } else {
    lines.push("Nome: " + "_".repeat(W - 6 - 2));
  }

  // 8. Rodapé
  lines.push(sep());
  lines.push("Conferido por: " + "_".repeat(W - 15 - 2));
  lines.push("");
  const primeiroNome = removeAcentos(params.clienteNome.split(" ")[0] || params.clienteNome);
  lines.push(center("Bom apetite, " + primeiroNome + "!"));
  lines.push("");
  lines.push(center("Documento sem valor fiscal"));
  lines.push("");
  lines.push("");
  lines.push("");
  lines.push("");

  return lines.join("\n");
}

// ─── formatEtiquetaLacre ──────────────────────────────────────────────────────

export function formatEtiquetaLacre(params: EtiquetaParams): string {
  console.log("[deliveryPrinter] formatEtiquetaLacre called for codigo:", params.codigo);
  const lines: string[] = [];

  lines.push(sepDouble());
  lines.push(center("PEDIDO #" + params.codigo.toUpperCase()));
  lines.push(center(params.clienteNome));
  if (params.bairro) {
    lines.push(center(params.bairro));
  }
  if (params.pagamento.jaFoiPago) {
    lines.push(center("** PAGO **"));
  } else {
    lines.push(center("COBRAR " + formatMoney(params.pagamento.total)));
  }
  lines.push(sepDouble());
  lines.push("");
  lines.push("");

  return lines.join("\n");
}

// ─── imprimirViaDelivery ──────────────────────────────────────────────────────

/** Direct printing is reserved for the seal label. Delivery slips use the preview. */
export async function imprimirViaDelivery(texto: string, perfil?: PaperProfile): Promise<"rede" | "bluetooth" | "fallback" | "erro"> {
  try {
    if (Platform.OS === "web") {
      const { printReceiptTextOnDevice } = await import("./receiptPdf");
      await printReceiptTextOnDevice(texto, perfil);
      return "fallback";
    }
    // Impressora de rede configurada (so Android): tenta primeiro; se falhar segue o caminho atual.
    if (Platform.OS === "android" && (await getNetworkPrinterConfig()).ip && (await printNetwork(texto, perfil))) return "rede";
    if (await printBluetooth(texto, perfil)) return "bluetooth";
    const { generateReceiptPdf, releaseReceiptPdf, shareReceiptPdf } = await import("./receiptPdf");
    const pdf = await generateReceiptPdf(texto, perfil);
    try {
      await shareReceiptPdf(pdf);
      return "fallback";
    } finally { await releaseReceiptPdf(pdf).catch(() => {}); }
  } catch (err) {
    console.error("[deliveryPrinter] imprimirViaDelivery error:", err);
    return "erro";
  }
}
