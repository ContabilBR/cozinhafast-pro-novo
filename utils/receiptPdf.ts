import { Platform } from 'react-native';
import { Asset } from 'expo-asset';
import * as FileSystem from 'expo-file-system/legacy';
import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';
import { PDFDocument, decodeFromBase64, encodeToBase64 } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { RECEIPT_COLUMNS, RECEIPT_WIDTH_MM, type PaperProfile } from './printer';

export type ReceiptPdf = { text: string; uri: string; html: string };
const MARGIN_MM = 3;
const MARGIN = MARGIN_MM * 72 / 25.4;
const mmToPt = (mm: number) => mm * 72 / 25.4;
let fontData: Promise<Uint8Array> | undefined;

function loadReceiptFont(): Promise<Uint8Array> {
  if (!fontData) {
    fontData = (async () => {
      const asset = Asset.fromModule(require('../assets/fonts/ReceiptMono.ttf'));
      await asset.downloadAsync();
      const uri = asset.localUri || asset.uri;
      if (Platform.OS === 'web') return new Uint8Array(await (await fetch(uri)).arrayBuffer());
      return decodeFromBase64(await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 }));
    })().catch(error => { fontData = undefined; throw error; });
  }
  return fontData;
}

// The source is never trimmed, re-formatted or regenerated when confirming print.
// Wrap only at the paper's column boundary (32 by default), including existing blank lines.
function paperLines(text: string, columns: number): string[] {
  return text.split('\n').flatMap(line => {
    const chars = Array.from(line.replace(/\r$/, ''));
    if (!chars.length) return [''];
    const result: string[] = [];
    for (let i = 0; i < chars.length; i += columns) result.push(chars.slice(i, i + columns).join(''));
    return result;
  });
}

// Browser/system-print HTML belongs here, never in the on-screen preview.
function receiptHtml(text: string, bytes: Uint8Array, size: number, widthMm: number): string {
  const fontBase64 = encodeToBase64(bytes);
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!doctype html><html><head><meta charset="utf-8"><style>@font-face{font-family:ReceiptMono;src:url(data:font/ttf;base64,${fontBase64})} @page{size:${widthMm}mm auto;margin:${MARGIN_MM}mm}html,body{margin:0;padding:0;color:#000;background:#fff}pre{font-family:ReceiptMono,monospace;font-size:${size}pt;line-height:${size * 1.35}pt;width:${widthMm - MARGIN_MM * 2}mm;white-space:pre;margin:0;font-variant-ligatures:none}</style></head><body><pre>${escape(text)}</pre></body></html>`;
}

/** Called only after confirming web print or choosing 'Imprimir pelo aparelho'. */
export async function printReceiptTextOnDevice(text: string, profile?: PaperProfile): Promise<void> {
  const widthMm = profile?.widthMm ?? RECEIPT_WIDTH_MM;
  const columns = profile?.columns ?? RECEIPT_COLUMNS;
  if (Platform.OS === 'web') {
    // The browser dialog needs HTML, not a PDF/Blob or temporary file.
    const bytes = await loadReceiptFont();
    const size = (mmToPt(widthMm) - MARGIN * 2) / (columns * (1233 / 2048));
    await Print.printAsync({ html: receiptHtml(text, bytes, size, widthMm) });
    return;
  }
  const pdf = await generateReceiptPdf(text, profile);
  try { await printReceiptOnDevice(pdf); }
  finally { await releaseReceiptPdf(pdf).catch(() => {}); }
}

/** PDF generation is retained only for system-print/share fallbacks, not preview. */
export async function generateReceiptPdf(text: string, profile?: PaperProfile): Promise<ReceiptPdf> {
  const widthMm = profile?.widthMm ?? RECEIPT_WIDTH_MM;
  const columns = profile?.columns ?? RECEIPT_COLUMNS;
  const WIDTH = mmToPt(widthMm);
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const bytes = await loadReceiptFont();
  const font = await doc.embedFont(bytes, { subset: true });
  const size = (WIDTH - MARGIN * 2) / font.widthOfTextAtSize('0'.repeat(columns), 1);
  const leading = size * 1.35;
  const lines = paperLines(text, columns);
  // PDF has a finite page limit. Very long checks continue onto full-width pages.
  const maxLines = Math.floor((14000 - MARGIN * 2) / leading);
  for (let start = 0; start < lines.length; start += maxLines) {
    const part = lines.slice(start, start + maxLines);
    const height = Math.max(72, MARGIN * 2 + part.length * leading);
    const page = doc.addPage([WIDTH, height]);
    part.forEach((line, index) => {
      if (line) page.drawText(line, { x: MARGIN, y: height - MARGIN - size - index * leading, size, font });
    });
  }
  const base64 = await doc.saveAsBase64();
  const html = receiptHtml(lines.join('\n'), bytes, size, widthMm);
  let uri: string;
  if (Platform.OS === 'web') {
    const buffer = Uint8Array.from(decodeFromBase64(base64)).buffer;
    uri = URL.createObjectURL(new Blob([buffer], { type: 'application/pdf' }));
  } else {
    const dir = FileSystem.cacheDirectory;
    if (!dir) throw new Error('Não foi possível acessar a pasta temporária do PDF.');
    uri = `${dir}via-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`;
    await FileSystem.writeAsStringAsync(uri, base64, { encoding: FileSystem.EncodingType.Base64 });
  }
  return { text, uri, html };
}

export async function shareReceiptPdf(pdf: ReceiptPdf): Promise<void> {
  if (Platform.OS !== 'web') {
    if (!await Sharing.isAvailableAsync()) throw new Error('O compartilhamento não está disponível neste aparelho.');
    await Sharing.shareAsync(pdf.uri, { mimeType: 'application/pdf', UTI: 'com.adobe.pdf', dialogTitle: 'Compartilhar PDF' });
    return;
  }
  const file = new File([await (await fetch(pdf.uri)).blob()], 'via-cozinhafast.pdf', { type: 'application/pdf' });
  if (navigator.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file], title: 'CozinhaFast Pro' });
  } else {
    const link = document.createElement('a');
    link.href = pdf.uri;
    link.download = file.name;
    link.click();
  }
}

export async function printReceiptOnDevice(pdf: ReceiptPdf): Promise<void> {
  if (Platform.OS === 'web') await Print.printAsync({ html: pdf.html });
  else await Print.printAsync({ uri: pdf.uri });
}

export async function releaseReceiptPdf(pdf: ReceiptPdf): Promise<void> {
  if (Platform.OS === 'web') URL.revokeObjectURL(pdf.uri);
  else await FileSystem.deleteAsync(pdf.uri, { idempotent: true });
}
