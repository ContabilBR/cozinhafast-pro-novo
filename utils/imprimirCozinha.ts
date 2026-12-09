import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform, ToastAndroid } from "react-native";
import { apiPost } from "@/utils/api";
import { numeroPedidoTexto } from "@/utils/numeroPedido";
import {
  PAPER_PROFILE_KITCHEN_80,
  getDeviceId,
  getKitchenPrintStation,
  getNetworkPrinterConfig,
  printNetworkDetailed,
} from "@/utils/printer";
import { buildCancellationTicket, buildProductionTicket, type KitchenTicketData } from "@/utils/kitchenTicket";
import { resetKitchenStationState, setKitchenStationState } from "@/utils/kitchenStation";

// Rotina unica de impressao dos tickets da cozinha: reserva no servidor, imprime pela rede (80 mm),
// confirma e, se a impressora falhar, libera o ticket na hora. Usada pela estacao da cozinha e por
// quem envia pedido (garcom, gerente...). Roda so no Android e com IP configurado, e nunca em duas
// rodadas ao mesmo tempo neste aparelho: uma chamada feita durante uma rodada espera a atual terminar.

const FILA_CONFIRMACAO_KEY = "@cozinhafast/tickets_confirmacao_pendente";
export const MENSAGEM_IMPRESSORA_SEM_RESPOSTA = "Pedido enviado. A impressora da cozinha não respondeu.";

type ItemNovo = { id: string; quantidade: number; prato_nome: string; observacao: string | null; created_at: string; ticket_alterado?: boolean; lancado_por_nome?: string | null };
type ItemCancelado = { id: string; quantidade: number; prato_nome: string; motivo: string | null; cancelado_por_nome?: string | null };
type ComandaPendente = {
  id: string;
  tipo: string;
  mesa_numero: number | null;
  rotulo: string | null;
  garcom_nome: string | null;
  numero_comanda: string;
  numero_pedido_exibicao?: string | null;
  cliente_nome: string | null;
  itens_novos: ItemNovo[];
  cancelamentos: ItemCancelado[];
};
type Ticket = { kind: "producao" | "cancelamento"; texto: string; itens: string[]; cancelamentos: string[] };
type Confirmacao = { itens: string[]; cancelamentos: string[] };

export type OpcoesImpressaoCozinha = {
  /** Reserva so os itens e cancelamentos desta comanda. Sem ele, reserva tudo o que estiver pendente. */
  comandaId?: string | null;
  /** Presente so na estacao da cozinha: regra de quem imprime e sinais de estado da tela. */
  estacao?: {
    permitido: (interruptorLigado: boolean) => boolean;
    vivo: () => boolean;
  };
};

export type ResultadoImpressaoCozinha = {
  /** false quando a rodada parou antes de terminar (impressora, confirmacao pendente) */
  ok: boolean;
  /** true quando a impressora nao respondeu */
  impressoraFalhou: boolean;
};

function montarTickets(comandas: ComandaPendente[]): Ticket[] {
  const tickets: Ticket[] = [];
  for (const c of comandas) {
    const base = {
      tipo: (c.tipo === "delivery" ? "delivery" : "mesa") as "mesa" | "delivery",
      mesaNumero: c.mesa_numero,
      rotulo: c.rotulo,
      numeroComanda: numeroPedidoTexto(c),
      clienteNome: c.cliente_nome,
      garcomNome: c.garcom_nome,
    };
    if (c.itens_novos.length > 0) {
      const mais_antigo = c.itens_novos.reduce((m, i) => (new Date(i.created_at).getTime() < new Date(m).getTime() ? i.created_at : m), c.itens_novos[0].created_at);
      const lancador = (c.itens_novos[0].lancado_por_nome ?? "").trim();
      const dados: KitchenTicketData = {
        ...base,
        garcomNome: lancador && lancador !== "Cliente (QR)" ? lancador : c.garcom_nome,
        linhaResponsavel: lancador === "Cliente (QR)" ? "Pedido: Cliente (QR)" : null,
        lancadoEm: mais_antigo,
        itens: c.itens_novos.map((i) => ({ quantidade: i.quantidade, nome: i.prato_nome, observacao: i.observacao, alterado: !!i.ticket_alterado })),
      };
      tickets.push({ kind: "producao", texto: buildProductionTicket(dados, PAPER_PROFILE_KITCHEN_80), itens: c.itens_novos.map((i) => i.id), cancelamentos: [] });
    }
    if (c.cancelamentos.length > 0) {
      const cancelador = (c.cancelamentos[0].cancelado_por_nome ?? "").trim();
      const dados: KitchenTicketData = {
        ...base,
        linhaResponsavel: cancelador ? "Cancelado por: " + cancelador : null,
        lancadoEm: new Date(),
        itens: c.cancelamentos.map((i) => ({ quantidade: i.quantidade, nome: i.prato_nome, motivo: i.motivo })),
      };
      tickets.push({ kind: "cancelamento", texto: buildCancellationTicket(dados, PAPER_PROFILE_KITCHEN_80), itens: [], cancelamentos: c.cancelamentos.map((i) => i.id) });
    }
  }
  return tickets;
}

async function liberar(dispositivo: string, tickets: Ticket[]) {
  const ids = tickets.flatMap((t) => [...t.itens, ...t.cancelamentos]);
  if (ids.length === 0) return;
  try {
    await apiPost("/api/cozinha/tickets-liberar", { dispositivo, ids });
  } catch (err: any) {
    console.log("[impressao] Falha ao liberar tickets (a reserva expira sozinha em 60 s):", err?.message);
  }
}

// Confirmacoes que nao chegaram ao servidor: o ticket saiu na impressora, mas o servidor nao soube.
async function lerFila(): Promise<Confirmacao[]> {
  try {
    const raw = await AsyncStorage.getItem(FILA_CONFIRMACAO_KEY);
    const f = raw ? JSON.parse(raw) : [];
    return Array.isArray(f) ? f : [];
  } catch {
    return [];
  }
}
async function gravarFila(f: Confirmacao[]) {
  try { await AsyncStorage.setItem(FILA_CONFIRMACAO_KEY, JSON.stringify(f)); } catch {}
}
async function confirmar(itens: string[], cancelamentos: string[]): Promise<boolean> {
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    try {
      await apiPost("/api/cozinha/tickets-impressos", { itens, cancelamentos });
      return true;
    } catch (err: any) {
      console.log("[impressao] Falha ao marcar tickets impressos:", err?.message);
    }
  }
  return false;
}

async function umaRodada(opcoes: OpcoesImpressaoCozinha): Promise<ResultadoImpressaoCozinha> {
  const estacao = opcoes.estacao;
  const comandaId = opcoes.comandaId || undefined;
  const vivo = () => (estacao ? estacao.vivo() : true);

  if (Platform.OS !== "android") return { ok: true, impressoraFalhou: false };

  // Le a configuracao a cada rodada: vale na hora o que o gerente salvou.
  const [ligada, cfg, dispositivo] = await Promise.all([getKitchenPrintStation(), getNetworkPrinterConfig(), getDeviceId()]);
  const ativa = !!cfg.ip && (estacao ? estacao.permitido(ligada) : true);
  if (!ativa) {
    if (estacao) resetKitchenStationState();
    return { ok: true, impressoraFalhou: false };
  }
  if (estacao) setKitchenStationState({ ativa: true });

  // 1) Antes de qualquer coisa, reenvia o que ja foi impresso e ainda nao foi confirmado.
  const fila = await lerFila();
  if (fila.length > 0) {
    const restante: Confirmacao[] = [];
    for (const c of fila) {
      if (!(await confirmar(c.itens, c.cancelamentos))) restante.push(c);
    }
    await gravarFila(restante);
    if (restante.length > 0) return { ok: false, impressoraFalhou: false }; // nao imprime nada em cima de confirmacao pendente
  }

  // 2) Reserva os tickets para este aparelho (de uma comanda so, quando ela vier).
  let comandas: ComandaPendente[];
  try {
    const corpo: { dispositivo: string; comanda_id?: string } = { dispositivo };
    if (comandaId) corpo.comanda_id = comandaId;
    const r = await apiPost<{ comandas: ComandaPendente[] }>("/api/cozinha/tickets-reservar", corpo);
    comandas = Array.isArray(r?.comandas) ? r.comandas : [];
  } catch (err: any) {
    // Falha ao falar com o servidor nao e falha da impressora: tenta de novo na proxima rodada.
    console.log("[impressao] Falha ao reservar tickets:", err?.message);
    return { ok: true, impressoraFalhou: false };
  }

  const tickets = montarTickets(comandas);
  if (tickets.length === 0) {
    if (estacao) setKitchenStationState({ semResposta: false, aguardando: 0 });
    return { ok: true, impressoraFalhou: false };
  }

  for (let i = 0; i < tickets.length; i++) {
    if (!vivo()) {
      await liberar(dispositivo, tickets.slice(i));
      return { ok: true, impressoraFalhou: false };
    }
    const t = tickets[i];
    const r = await printNetworkDetailed(t.texto, PAPER_PROFILE_KITCHEN_80);
    if (!r.ok) {
      console.log("[impressao] Impressao falhou:", r.motivo);
      if (estacao) setKitchenStationState({ semResposta: true, ultimaOk: false, aguardando: tickets.length - i });
      await liberar(dispositivo, tickets.slice(i)); // libera na hora para outro aparelho tentar
      return { ok: false, impressoraFalhou: true };
    }
    // Impressao deu certo: so agora avisa o servidor
    const marcado = await confirmar(t.itens, t.cancelamentos);
    if (estacao) setKitchenStationState({ semResposta: false, ultimaOk: true, aguardando: tickets.length - i - 1 });
    if (!marcado) {
      // Ja saiu no papel: guarda para reenviar antes de qualquer nova impressao
      await gravarFila([...(await lerFila()), { itens: t.itens, cancelamentos: t.cancelamentos }]);
      await liberar(dispositivo, tickets.slice(i + 1));
      return { ok: false, impressoraFalhou: false };
    }
  }
  return { ok: true, impressoraFalhou: false };
}

// Uma rodada por vez neste aparelho: cada chamada entra no fim da cadeia.
let cadeia: Promise<unknown> = Promise.resolve();

export function imprimirCozinha(opcoes: OpcoesImpressaoCozinha = {}): Promise<ResultadoImpressaoCozinha> {
  const p = cadeia.then(async (): Promise<ResultadoImpressaoCozinha> => {
    try {
      return await umaRodada(opcoes);
    } catch (err: any) {
      console.log("[impressao] Erro na rodada:", err?.message);
      return { ok: false, impressoraFalhou: false };
    }
  });
  cadeia = p;
  return p;
}

/**
 * Para quem acabou de enviar um pedido: imprime em segundo plano, sem esperar e sem bloquear a tela.
 * Se a impressora nao responder, mostra so uma mensagem curta que some sozinha (nao ha alerta).
 */
export function imprimirCozinhaEmSegundoPlano(comandaId?: string | null): void {
  if (Platform.OS !== "android") return;
  imprimirCozinha({ comandaId })
    .then((r) => {
      if (r.impressoraFalhou) ToastAndroid.show(MENSAGEM_IMPRESSORA_SEM_RESPOSTA, ToastAndroid.LONG);
    })
    .catch(() => {});
}
