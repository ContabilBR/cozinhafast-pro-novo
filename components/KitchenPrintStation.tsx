import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useRef } from "react";
import { numeroPedidoTexto } from "@/utils/numeroPedido";
import { AppState, Platform } from "react-native";
import { useAuth } from "@/contexts/AuthContext";
import { useRealtime, type RealtimeEvent } from "@/hooks/useRealtime";
import { apiPost } from "@/utils/api";
import {
  PAPER_PROFILE_80,
  getDeviceId,
  getKitchenPrintStation,
  getNetworkPrinterConfig,
  onPrinterConfigChanged,
  printNetworkDetailed,
} from "@/utils/printer";
import { buildCancellationTicket, buildProductionTicket, type KitchenTicketData } from "@/utils/kitchenTicket";
import { resetKitchenStationState, setKitchenStationRunner, setKitchenStationState } from "@/utils/kitchenStation";

// Estacao de impressao da cozinha: sem visual proprio. Fica montada no layout das abas e imprime
// os tickets pendentes em qualquer aba. Nunca roda duas consultas/impressoes ao mesmo tempo.

const PAPEIS_COZINHA = ["cozinheiro", "cozinha", "kitchen"];
const PAPEIS_GESTAO = ["gerente", "administrador", "admin", "manager"];
const FILA_CONFIRMACAO_KEY = "@cozinhafast/tickets_confirmacao_pendente";
const INTERVALO_MS = 20000;
const JUNTAR_EVENTOS_MS = 1000;
const EVENTOS = ["pedido.created", "pedido.updated", "pedido.status_changed", "delivery.criado"];

type ItemNovo = { id: string; quantidade: number; prato_nome: string; observacao: string | null; created_at: string; ticket_alterado?: boolean };
type ItemCancelado = { id: string; quantidade: number; prato_nome: string; motivo: string | null };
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
      const dados: KitchenTicketData = {
        ...base,
        lancadoEm: mais_antigo,
        itens: c.itens_novos.map((i) => ({ quantidade: i.quantidade, nome: i.prato_nome, observacao: i.observacao, alterado: !!i.ticket_alterado })),
      };
      tickets.push({ kind: "producao", texto: buildProductionTicket(dados, PAPER_PROFILE_80), itens: c.itens_novos.map((i) => i.id), cancelamentos: [] });
    }
    if (c.cancelamentos.length > 0) {
      const dados: KitchenTicketData = {
        ...base,
        lancadoEm: new Date(),
        itens: c.cancelamentos.map((i) => ({ quantidade: i.quantidade, nome: i.prato_nome, motivo: i.motivo })),
      };
      tickets.push({ kind: "cancelamento", texto: buildCancellationTicket(dados, PAPER_PROFILE_80), itens: [], cancelamentos: c.cancelamentos.map((i) => i.id) });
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
    console.log("[estacao] Falha ao liberar tickets (a reserva expira sozinha em 60 s):", err?.message);
  }
}

export default function KitchenPrintStation() {
  const { user } = useAuth();
  const papel = String(user?.role ?? "").toLowerCase();
  const ehCozinha = PAPEIS_COZINHA.includes(papel);
  const ehGestao = PAPEIS_GESTAO.includes(papel);
  const papelOk = Platform.OS === "android" && !!user && (ehCozinha || ehGestao);

  const rodandoRef = useRef(false);
  const novaRodadaRef = useRef(false);
  const vivoRef = useRef(true);
  const juntarRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Confirmacoes que nao chegaram ao servidor: o ticket saiu na impressora, mas o servidor nao soube.
  const lerFila = async (): Promise<{ itens: string[]; cancelamentos: string[] }[]> => {
    try {
      const raw = await AsyncStorage.getItem(FILA_CONFIRMACAO_KEY);
      const f = raw ? JSON.parse(raw) : [];
      return Array.isArray(f) ? f : [];
    } catch {
      return [];
    }
  };
  const gravarFila = async (f: { itens: string[]; cancelamentos: string[] }[]) => {
    try { await AsyncStorage.setItem(FILA_CONFIRMACAO_KEY, JSON.stringify(f)); } catch {}
  };
  const confirmar = async (itens: string[], cancelamentos: string[]): Promise<boolean> => {
    for (let tentativa = 0; tentativa < 2; tentativa++) {
      try {
        await apiPost("/api/cozinha/tickets-impressos", { itens, cancelamentos });
        return true;
      } catch (err: any) {
        console.log("[estacao] Falha ao marcar tickets impressos:", err?.message);
      }
    }
    return false;
  };

  const umaRodada = useCallback(async (): Promise<boolean> => {
    // Le a configuracao a cada rodada: vale na hora o que o gerente salvou.
    const [ligada, cfg, dispositivo] = await Promise.all([getKitchenPrintStation(), getNetworkPrinterConfig(), getDeviceId()]);
    const ativa = Platform.OS === "android" && !!cfg.ip && (ehCozinha || (ehGestao && ligada));
    if (!ativa) {
      resetKitchenStationState();
      return true;
    }
    setKitchenStationState({ ativa: true });

    // 1) Antes de qualquer coisa, reenvia o que ja foi impresso e ainda nao foi confirmado.
    const fila = await lerFila();
    if (fila.length > 0) {
      const restante: typeof fila = [];
      for (const c of fila) {
        if (!(await confirmar(c.itens, c.cancelamentos))) restante.push(c);
      }
      await gravarFila(restante);
      if (restante.length > 0) return false; // nao imprime nada em cima de confirmacao pendente
    }

    // 2) Reserva os tickets para este aparelho.
    let comandas: ComandaPendente[];
    try {
      const r = await apiPost<{ comandas: ComandaPendente[] }>("/api/cozinha/tickets-reservar", { dispositivo });
      comandas = Array.isArray(r?.comandas) ? r.comandas : [];
    } catch (err: any) {
      // Falha ao falar com o servidor nao e falha da impressora: tenta de novo na proxima rodada.
      console.log("[estacao] Falha ao reservar tickets:", err?.message);
      return true;
    }

    const tickets = montarTickets(comandas);
    if (tickets.length === 0) {
      setKitchenStationState({ semResposta: false, aguardando: 0 });
      return true;
    }

    for (let i = 0; i < tickets.length; i++) {
      if (!vivoRef.current) {
        await liberar(dispositivo, tickets.slice(i));
        return true;
      }
      const t = tickets[i];
      const r = await printNetworkDetailed(t.texto, PAPER_PROFILE_80);
      if (!r.ok) {
        console.log("[estacao] Impressao falhou:", r.motivo);
        setKitchenStationState({ semResposta: true, ultimaOk: false, aguardando: tickets.length - i });
        await liberar(dispositivo, tickets.slice(i)); // libera na hora para outro aparelho tentar
        return false;
      }
      // Impressao deu certo: so agora avisa o servidor
      const marcado = await confirmar(t.itens, t.cancelamentos);
      setKitchenStationState({ semResposta: false, ultimaOk: true, aguardando: tickets.length - i - 1 });
      if (!marcado) {
        // Ja saiu no papel: guarda para reenviar antes de qualquer nova impressao
        await gravarFila([...(await lerFila()), { itens: t.itens, cancelamentos: t.cancelamentos }]);
        await liberar(dispositivo, tickets.slice(i + 1));
        return false;
      }
    }
    return true;
  }, [ehCozinha, ehGestao]);

  const rodar = useCallback(async () => {
    if (rodandoRef.current) {
      novaRodadaRef.current = true; // a proxima espera a atual terminar
      return;
    }
    rodandoRef.current = true;
    setKitchenStationState({ tentando: true });
    try {
      let ok = true;
      do {
        novaRodadaRef.current = false;
        try {
          ok = await umaRodada();
        } catch (err: any) {
          console.log("[estacao] Erro na rodada:", err?.message);
          ok = false;
        }
      } while (novaRodadaRef.current && ok && vivoRef.current);
    } finally {
      rodandoRef.current = false;
      novaRodadaRef.current = false;
      setKitchenStationState({ tentando: false });
    }
  }, [umaRodada]);

  const agendar = useCallback(() => {
    if (juntarRef.current) clearTimeout(juntarRef.current);
    juntarRef.current = setTimeout(() => {
      juntarRef.current = null;
      rodar();
    }, JUNTAR_EVENTOS_MS);
  }, [rodar]);

  useRealtime({
    enabled: papelOk,
    onEvent: (e: RealtimeEvent) => {
      if (EVENTOS.includes(e.type)) agendar();
    },
  });

  useEffect(() => {
    vivoRef.current = true;
    if (!papelOk) {
      resetKitchenStationState();
      return;
    }
    rodar();
    setKitchenStationRunner(() => { rodar(); });
    const timer = setInterval(() => { rodar(); }, INTERVALO_MS);
    const semConfig = onPrinterConfigChanged(() => { rodar(); });
    const appState = AppState.addEventListener("change", (s) => { if (s === "active") rodar(); });
    return () => {
      vivoRef.current = false;
      clearInterval(timer);
      semConfig();
      appState.remove();
      if (juntarRef.current) { clearTimeout(juntarRef.current); juntarRef.current = null; }
      setKitchenStationRunner(null);
      resetKitchenStationState();
    };
  }, [papelOk, rodar]);

  return null;
}
