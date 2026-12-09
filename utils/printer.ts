import { Alert, Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { apiGet, apiPut } from "./api";

// Shared paper geometry for Bluetooth text, on-screen paper and device printing.
// 40 colunas com fonte B (menor) causaram papel em branco na impressora testada;
// por isso o padrao agora e 32 colunas sem fonte B.
export const RECEIPT_COLUMNS = 32;
export const RECEIPT_FONT_B = false;
export const RECEIPT_WIDTH_MM = 58;
// Espaco entre linhas no Bluetooth (comando ESC 3); valores maiores afastam as linhas; 0 nao envia o comando (padrao da impressora).
// 8 e 4 ainda sairam espacados demais e 0 enviado como espacamento zero deixou o papel em branco na impressora testada.
export const RECEIPT_LINE_SPACING_DOTS = 1;

// Perfis de papel: largura do papel, colunas por linha, fonte e espacamento entre linhas.
// O perfil de 58 mm repete os valores acima; o de 80 mm imprime 48 colunas na fonte padrao.
export type PaperProfile = {
  nome: string;
  widthMm: number;
  columns: number;
  fontB: boolean;
  lineSpacingDots: number;
};
export const PAPER_PROFILE_58: PaperProfile = {
  nome: "58 mm", widthMm: RECEIPT_WIDTH_MM, columns: RECEIPT_COLUMNS, fontB: RECEIPT_FONT_B, lineSpacingDots: RECEIPT_LINE_SPACING_DOTS,
};
export const PAPER_PROFILE_80: PaperProfile = {
  nome: "80 mm", widthMm: 80, columns: 48, fontB: false, lineSpacingDots: RECEIPT_LINE_SPACING_DOTS,
};
// Tickets da cozinha: igual ao de 80 mm (48 colunas, fonte padrao, nunca a fonte B), com mais espaco entre linhas.
export const KITCHEN_LINE_SPACING_DOTS = 40;
export const PAPER_PROFILE_KITCHEN_80: PaperProfile = {
  ...PAPER_PROFILE_80, nome: "80 mm cozinha", lineSpacingDots: KITCHEN_LINE_SPACING_DOTS,
};

// Tempo limite do lado do app: a parte nativa da biblioteca nem sempre responde (ex.: pedido de permissao Bluetooth que nunca devolve).
export const PRINT_APP_TIMEOUT_MS = 15000;
const ehTempoEsgotado = (err: any) => !!err && err.tempoEsgotado === true;
function comTempoLimite<T>(promessa: Promise<T>, etapa: string, ms: number = PRINT_APP_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      console.log("[printer] Tempo esgotado (" + ms / 1000 + " s) na etapa: " + etapa);
      reject(Object.assign(new Error("Tempo esgotado: " + etapa), { tempoEsgotado: true }));
    }, ms);
    promessa.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

let ThermalPrinterModule: any = null;

export async function loadPrinterModule() {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    ThermalPrinterModule = (await import("react-native-thermal-printer" as any)).default;
  } catch (e) {
    console.log("Módulo de impressora não disponível");
  }
}

// Texto para a impressora Bluetooth: ASCII puro (as tabelas de caracteres das termicas imprimem lixo nos acentos).
export function toBluetoothText(text: string, profile?: PaperProfile): string {
  const fontB = profile ? profile.fontB : RECEIPT_FONT_B;
  const dots = profile ? profile.lineSpacingDots : RECEIPT_LINE_SPACING_DOTS;
  const plain = String(text ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\n\x20-\x7e]/g, "");
  const spacing = dots > 0 ? "\x1b3" + String.fromCharCode(Math.min(255, dots)) : "";
  return spacing + (fontB ? "\x1bM\x01" : "") + plain;
}

export async function printBluetooth(payload: string, profile?: PaperProfile): Promise<boolean> {
  try {
    let mod: any = null;
    try {
      mod = (await import("react-native-thermal-printer" as any)).default;
    } catch {
      return false;
    }
    if (!mod || !mod.printBluetooth) return false;
    const config: any = { payload: toBluetoothText(payload, profile), printerWidthMM: profile ? profile.widthMm : RECEIPT_WIDTH_MM };
    // Sem perfil (ou com o de 58 mm, 32 colunas) nada muda; com outra largura informa as colunas por linha.
    if (RECEIPT_FONT_B || (profile && (profile.fontB || profile.columns !== RECEIPT_COLUMNS))) config.printerNbrCharactersPerLine = profile ? profile.columns : 48;
    await comTempoLimite(mod.printBluetooth(config), "impressao Bluetooth");
    return true;
  } catch (err: any) {
    if (!ehTempoEsgotado(err)) console.log("[printer] Falha na impressao Bluetooth:", err?.message || err);
    return false;
  }
}

// Impressora de rede (TCP): configuracao guardada so no aparelho. A biblioteca imprime por rede apenas no Android.
const NETWORK_PRINTER_KEY = "@cozinhafast/impressora_rede";
export const NETWORK_PRINTER_DEFAULT_PORT = 9100;
export const NETWORK_PRINT_TIMEOUT_MS = 10000;
export type NetworkPrinterConfig = { ip: string; port: number };

// Avisa quem depende da configuracao (a estacao de impressao) que o IP ou a opcao mudou.
const printerConfigListeners = new Set<() => void>();
export function onPrinterConfigChanged(cb: () => void): () => void {
  printerConfigListeners.add(cb);
  return () => { printerConfigListeners.delete(cb); };
}
function notifyPrinterConfigChanged() {
  printerConfigListeners.forEach((cb) => { try { cb(); } catch {} });
}

// A impressora e do restaurante: o IP fica no servidor e vale para todos os aparelhos.
// O aparelho guarda uma copia (backup) para quando o servidor nao responde.
let ultimaBuscaEm = 0;
let buscaEmAndamento: Promise<NetworkPrinterConfig | null> | null = null;
const REVALIDAR_MS = 60000;

function lerConfig(p: any): NetworkPrinterConfig {
  const port = Number(p?.port);
  return { ip: String(p?.ip ?? "").trim(), port: Number.isInteger(port) && port > 0 ? port : NETWORK_PRINTER_DEFAULT_PORT };
}

async function gravarCache(config: NetworkPrinterConfig): Promise<void> {
  await AsyncStorage.setItem(NETWORK_PRINTER_KEY, JSON.stringify(config));
}

// Busca no servidor e atualiza a copia do aparelho. Devolve null se o servidor nao respondeu.
export async function refreshNetworkPrinterConfig(): Promise<NetworkPrinterConfig | null> {
  if (buscaEmAndamento) return buscaEmAndamento;
  buscaEmAndamento = (async () => {
    try {
      const r = await apiGet<{ impressora_ip?: string; impressora_porta?: number }>("/api/restaurante/impressora");
      const config = lerConfig({ ip: r?.impressora_ip, port: r?.impressora_porta });
      const antes = await lerCache();
      await gravarCache(config);
      ultimaBuscaEm = Date.now();
      if (antes.ip !== config.ip || antes.port !== config.port) notifyPrinterConfigChanged();
      return config;
    } catch (err) {
      console.log("[printer] Servidor sem resposta para a impressora do restaurante; usando a copia do aparelho.");
      return null;
    } finally {
      buscaEmAndamento = null;
    }
  })();
  return buscaEmAndamento;
}

// Grava no servidor (gerente/administrador). Lanca erro com a mensagem do servidor se recusar.
export async function saveNetworkPrinterConfig(config: { ip: string; port?: number }): Promise<void> {
  const port = Number.isInteger(config.port) && (config.port as number) > 0 ? (config.port as number) : NETWORK_PRINTER_DEFAULT_PORT;
  const ip = String(config.ip ?? "").trim();
  const r = await apiPut<{ impressora_ip?: string; impressora_porta?: number }>("/api/restaurante/impressora", {
    impressora_ip: ip,
    impressora_porta: port,
  });
  await gravarCache(lerConfig({ ip: r?.impressora_ip ?? ip, port: r?.impressora_porta ?? port }));
  ultimaBuscaEm = Date.now();
  notifyPrinterConfigChanged();
}

async function lerCache(): Promise<NetworkPrinterConfig> {
  try {
    const raw = await AsyncStorage.getItem(NETWORK_PRINTER_KEY);
    if (raw) return lerConfig(JSON.parse(raw));
  } catch (err) {
    console.log("[printer] Falha ao ler a configuracao da impressora de rede:", err);
  }
  return { ip: "", port: NETWORK_PRINTER_DEFAULT_PORT };
}

export async function getNetworkPrinterConfig(): Promise<NetworkPrinterConfig> {
  if (Date.now() - ultimaBuscaEm > REVALIDAR_MS) {
    const doServidor = await refreshNetworkPrinterConfig();
    if (doServidor) return doServidor;
    ultimaBuscaEm = Date.now() - REVALIDAR_MS + 10000; // servidor fora: nova tentativa em 10 s
  }
  return lerCache();
}

// Ao sair da conta: apaga a copia (outro restaurante pode entrar neste aparelho).
export async function clearNetworkPrinterConfigCache(): Promise<void> {
  ultimaBuscaEm = 0;
  try { await AsyncStorage.removeItem(NETWORK_PRINTER_KEY); } catch {}
  notifyPrinterConfigChanged();
}

// Identificador fixo deste aparelho, gerado uma vez. Usado nas reservas de tickets.
const DEVICE_ID_KEY = "@cozinhafast/dispositivo_id";
let deviceIdMemoria: string | null = null;
export async function getDeviceId(): Promise<string> {
  if (deviceIdMemoria) return deviceIdMemoria;
  try {
    const salvo = await AsyncStorage.getItem(DEVICE_ID_KEY);
    if (salvo) return (deviceIdMemoria = salvo);
  } catch {}
  const novo = "d" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 8);
  deviceIdMemoria = novo;
  try { await AsyncStorage.setItem(DEVICE_ID_KEY, novo); } catch {}
  return novo;
}

// Opcao "estacao de impressao da cozinha": fica no aparelho (nao no usuario), desligada por padrao.
const KITCHEN_STATION_KEY = "@cozinhafast/estacao_impressao_cozinha";

export async function getKitchenPrintStation(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(KITCHEN_STATION_KEY)) === "1";
  } catch (err) {
    console.log("[printer] Falha ao ler a estacao de impressao da cozinha:", err);
    return false;
  }
}

export async function saveKitchenPrintStation(ligada: boolean): Promise<void> {
  await AsyncStorage.setItem(KITCHEN_STATION_KEY, ligada ? "1" : "0");
  notifyPrinterConfigChanged();
}

// Avanco de papel antes do corte (mm) na impressora de rede: fica so neste aparelho.
const NETWORK_FEED_KEY = "@cozinhafast/impressora_rede_avanco_mm";
export const NETWORK_FEED_DEFAULT_MM = 30;
export const NETWORK_FEED_MIN_MM = 10;
export const NETWORK_FEED_MAX_MM = 60;

export function validarAvancoMm(valor: unknown): number | null {
  const n = Number(valor);
  if (typeof valor === "string" && valor.trim() === "") return null;
  if (!Number.isInteger(n) || n < NETWORK_FEED_MIN_MM || n > NETWORK_FEED_MAX_MM) return null;
  return n;
}

export async function getNetworkFeedMm(): Promise<number> {
  try {
    const raw = await AsyncStorage.getItem(NETWORK_FEED_KEY);
    const v = raw === null ? null : validarAvancoMm(raw);
    if (v !== null) return v;
  } catch (err) {
    console.log("[printer] Falha ao ler o avanço de papel:", err);
  }
  return NETWORK_FEED_DEFAULT_MM;
}

export async function saveNetworkFeedMm(mm: number): Promise<void> {
  const v = validarAvancoMm(mm);
  if (v === null) throw new Error("Avanço fora do intervalo de " + NETWORK_FEED_MIN_MM + " a " + NETWORK_FEED_MAX_MM + " mm.");
  await AsyncStorage.setItem(NETWORK_FEED_KEY, String(v));
}

export type NetworkPrintResult = { ok: boolean; motivo?: string };

// Mesma impressao de printNetwork, mas devolvendo o motivo da falha para a tela de configuracao.
export async function printNetworkDetailed(payload: string, profile?: PaperProfile): Promise<NetworkPrintResult> {
  const falha = (motivo: string, err?: unknown): NetworkPrintResult => {
    console.log("[printer] Impressao por rede nao realizada: " + motivo, err ?? "");
    return { ok: false, motivo };
  };
  try {
    if (Platform.OS !== "android") return falha("A impressão por rede só funciona no Android.");
    const { ip, port } = await getNetworkPrinterConfig();
    if (!ip) return falha("Nenhum IP salvo para a impressora de rede.");
    let mod: any = null;
    try {
      mod = (await import("react-native-thermal-printer" as any)).default;
    } catch (err) {
      return falha("Módulo de impressora indisponível neste aparelho.", err);
    }
    if (!mod || !mod.printTcp) return falha("Módulo de impressora sem suporte à impressão por rede.");
    const mmFeedPaper = await getNetworkFeedMm();
    await comTempoLimite(mod.printTcp({
      ip,
      port,
      autoCut: true,
      mmFeedPaper,
      timeout: NETWORK_PRINT_TIMEOUT_MS,
      payload: toBluetoothText(payload, profile),
      printerWidthMM: profile ? profile.widthMm : RECEIPT_WIDTH_MM,
      printerNbrCharactersPerLine: profile ? profile.columns : RECEIPT_COLUMNS,
    }), "impressao por rede");
    return { ok: true };
  } catch (err: any) {
    if (ehTempoEsgotado(err)) return { ok: false, motivo: "A impressora de rede não respondeu em 15 segundos" };
    return falha("Falha ao imprimir na impressora de rede: " + (err?.message || "erro desconhecido"), err);
  }
}

export async function printNetwork(payload: string, profile?: PaperProfile): Promise<boolean> {
  return (await printNetworkDetailed(payload, profile)).ok;
}

export type ReceiptRestaurante = {
  nome?: string | null; logradouro?: string | null; numero_endereco?: string | null; endereco?: string | null;
  bairro?: string | null; uf?: string | null; cep?: string | null; cnpj?: string | null; telefone?: string | null;
};

export type ReceiptParams = {
  restaurante?: ReceiptRestaurante | null;
  mesa?: number | string;
  rotulo?: string | null;
  abertura?: string | Date | null;
  impressoPor?: string | null;
  itens: { quantidade: number; nome: string; preco: number; precoUnitario?: number }[];
  subtotal: number;
  desconto?: number;
  descontoRotulo?: string;
  gorjeta: number;
  total: number;
  divisao?: { pessoas: number; valorPorPessoa: number } | null;
};

const ascii = (t: any) => String(t ?? "").normalize("NFC").replace(/[\s]+/g, " ").replace(/[^\x20-\x7e\u00a0-\u00ff]/g, "").trim();

const money = (n: number) => {
  const [int, dec] = Math.abs(n).toFixed(2).split(".");
  return int.replace(/\B(?=(\d{3})+(?!\d))/g, ".") + "," + dec;
};

const pad2 = (n: number) => (n < 10 ? "0" : "") + n;
const dataHora = (v: string | Date | null | undefined) => {
  if (!v) return "";
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d.getTime())) return "";
  return pad2(d.getDate()) + "/" + pad2(d.getMonth() + 1) + "/" + d.getFullYear() + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
};

// Quebra em linhas sem cortar palavras (palavra maior que a largura e dividida, pois nenhuma linha passa do limite).
function wrap(text: string, widthOf: (i: number) => number): string[] {
  const out: string[] = [];
  let cur = "";
  for (let word of text.split(" ").filter(Boolean)) {
    while (word.length > widthOf(out.length)) {
      if (cur) { out.push(cur); cur = ""; }
      const cut = widthOf(out.length);
      out.push(word.slice(0, cut));
      word = word.slice(cut);
    }
    const max = widthOf(out.length);
    if (!cur) cur = word;
    else if ((cur + " " + word).length <= max) cur += " " + word;
    else { out.push(cur); cur = word; }
  }
  if (cur) out.push(cur);
  return out;
}

export function formatReceipt(params: ReceiptParams): string {
  const w = RECEIPT_COLUMNS;
  const lines: string[] = [];
  const center = (text: string) => wrap(ascii(text), () => w).map((l) => " ".repeat(Math.floor((w - l.length) / 2)) + l);
  const eq = () => "=".repeat(w);
  const dash = () => "-".repeat(w);
  const row = (left: string, right: string) => left + " ".repeat(Math.max(1, w - left.length - right.length)) + right;
  const r = params.restaurante || {};
  const digits = (v: any) => String(v ?? "").replace(/\D/g, "");

  lines.push(eq());
  lines.push(...center((ascii(r.nome) || "Cozinha Fast Pro").toLocaleUpperCase("pt-BR")));
  const logr = ascii(r.logradouro) || ascii(r.endereco);
  const num = ascii(r.numero_endereco);
  if (logr) lines.push(...center(ascii(r.logradouro) && num ? logr + ", " + num : logr));
  const bairro = ascii(r.bairro), uf = ascii(r.uf).toLocaleUpperCase("pt-BR");
  if (bairro || uf) lines.push(...center(bairro && uf ? bairro + " - " + uf : bairro || uf));
  const cep = digits(r.cep);
  if (cep.length === 8) lines.push(...center("CEP " + cep.slice(0, 5) + "-" + cep.slice(5)));
  const cnpj = digits(r.cnpj);
  if (cnpj.length === 14) lines.push(...center("CNPJ " + cnpj.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5")));
  const tel = digits(r.telefone);
  if (tel.length === 11) lines.push(...center("Tel (" + tel.slice(0, 2) + ") " + tel.slice(2, 7) + "-" + tel.slice(7)));
  else if (tel.length === 10) lines.push(...center("Tel (" + tel.slice(0, 2) + ") " + tel.slice(2, 6) + "-" + tel.slice(6)));
  lines.push(eq());
  lines.push(...center("CONFERÊNCIA DE CONTA"));
  lines.push(...center("*** NÃO É DOCUMENTO FISCAL ***"));
  lines.push(eq());

  const ident: string[] = [];
  if (params.mesa !== undefined && params.mesa !== null && String(params.mesa) !== "") ident.push("Mesa: " + ascii(params.mesa));
  if (ascii(params.rotulo)) ident.push("Comanda: " + ascii(params.rotulo));
  const ab = dataHora(params.abertura);
  if (ab) ident.push("Abertura:  " + ab);
  ident.push("Impressão: " + dataHora(new Date()));
  if (ascii(params.impressoPor)) ident.push("Impresso por: " + ascii(params.impressoPor));
  for (const l of ident) {
    if (l.length <= w) lines.push(l);
    else lines.push(...wrap(l, (i) => (i === 0 ? w : w - 2)).map((x, i) => (i === 0 ? x : "  " + x)));
  }
  lines.push(dash());
  lines.push(row("QTD DESCRIÇÃO", "VALOR"));
  lines.push(dash());

  let unidades = 0;
  for (const item of params.itens) {
    const q = item.quantidade || 1;
    unidades += q;
    const prefix = q + "x ";
    const right = money(item.preco);
    const nome = ascii(item.nome) || "Item";
    const parts = wrap(nome, (i) => (i === 0 ? w - prefix.length - right.length - 1 : w - prefix.length));
    const first = parts.shift() || "";
    lines.push(row(prefix + first, right));
    for (const p of parts) lines.push(" ".repeat(prefix.length) + p);
    if (q > 1) lines.push(" ".repeat(prefix.length) + "(" + money(item.precoUnitario ?? item.preco / q) + " cada)");
  }
  lines.push(dash());
  lines.push(unidades + (unidades === 1 ? " item" : " itens"));
  lines.push(row("Subtotal", "R$ " + money(params.subtotal)));
  if (params.desconto && params.desconto > 0) lines.push(row(params.descontoRotulo || "Desconto", "- R$ " + money(params.desconto)));
  if (params.gorjeta > 0) {
    const pct = params.subtotal > 0 ? Math.round((params.gorjeta / params.subtotal) * 1000) / 10 : 0;
    const pctTxt = (Number.isInteger(pct) ? String(pct) : pct.toFixed(1)).replace(".", ",");
    lines.push(row("Gorjeta (" + pctTxt + "%)", "R$ " + money(params.gorjeta)));
  }
  lines.push(eq());
  lines.push(row("TOTAL", "R$ " + money(params.total)));
  lines.push(eq());
  if (params.divisao && params.divisao.pessoas > 1) {
    lines.push(...center("Dividido por " + params.divisao.pessoas + " pessoas"));
    lines.push(...center("R$ " + money(params.divisao.valorPorPessoa) + " por pessoa"));
    lines.push(dash());
  }
  if (params.gorjeta > 0) lines.push(...center("Gorjeta sugerida e opcional."));
  lines.push(...center("Confira os itens antes de pagar."));
  lines.push("");
  lines.push(...center("Obrigado pela visita!"));
  lines.push(...center("Volte sempre!"));
  lines.push("", "", "");

  return lines.join("\n");
}
