import { useCallback, useEffect, useRef } from "react";
import { numeroPedidoTexto } from "@/utils/numeroPedido";
import { AppState, Platform } from "react-native";
import { useAuth } from "@/contexts/AuthContext";
import { useRealtime, type RealtimeEvent } from "@/hooks/useRealtime";
import { apiGet, apiPost } from "@/utils/api";
import {
  PAPER_PROFILE_80,
  getKitchenPrintStation,
  getNetworkPrinterConfig,
  onPrinterConfigChanged,
  printNetworkDetailed,
} from "@/utils/printer";
import { buildCancellationTicket, buildProductionTicket, type KitchenTicketData } from "@/utils/kitchenTicket";
import { resetKitchenStationState, setKitchenStationRunner, setKitchenStationState } from "@/utils/kitchenStation";

// Estacao de impressao da cozinha: sem visual proprio. Fica montada no layout das abas e imprime
// os tickets pendentes em qualquer aba. Nunca roda duas consultas/impressoes ao mesmo tempo.

const PAPEIS_ESTACAO = ["cozinheiro", "cozinha", "kitchen", "gerente", "administrador", "admin", "manager"];
const INTERVALO_MS = 20000;
const JUNTAR_EVENTOS_MS = 1000;
const EVENTOS = ["pedido.created", "pedido.status_changed", "delivery.criado"];

type ItemNovo = { id: string; quantidade: number; prato_nome: string; observacao: string | null; created_at: string };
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
        itens: c.itens_novos.map((i) => ({ quantidade: i.quantidade, nome: i.prato_nome, observacao: i.observacao })),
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

export default function KitchenPrintStation() {
  const { user } = useAuth();
  const papelOk = Platform.OS === "android" && !!user && PAPEIS_ESTACAO.includes(String(user.role));

  const rodandoRef = useRef(false);
  const novaRodadaRef = useRef(false);
  const vivoRef = useRef(true);
  const juntarRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const umaRodada = useCallback(async (): Promise<boolean> => {
    // Le a configuracao do aparelho a cada rodada: vale na hora o que o gerente salvou.
    const [ligada, cfg] = await Promise.all([getKitchenPrintStation(), getNetworkPrinterConfig()]);
    if (!ligada || !cfg.ip) {
      resetKitchenStationState();
      return true;
    }
    setKitchenStationState({ ativa: true });

    let comandas: ComandaPendente[];
    try {
      const r = await apiGet<{ comandas: ComandaPendente[] }>("/api/cozinha/tickets-pendentes");
      comandas = Array.isArray(r?.comandas) ? r.comandas : [];
    } catch (err: any) {
      // Falha ao consultar o servidor nao e falha da impressora: tenta de novo na proxima rodada.
      console.log("[estacao] Falha ao consultar tickets pendentes:", err?.message);
      return true;
    }

    const tickets = montarTickets(comandas);
    if (tickets.length === 0) {
      setKitchenStationState({ semResposta: false, aguardando: 0 });
      return true;
    }

    for (let i = 0; i < tickets.length; i++) {
      if (!vivoRef.current) return true;
      const t = tickets[i];
      const r = await printNetworkDetailed(t.texto, PAPER_PROFILE_80);
      if (!r.ok) {
        console.log("[estacao] Impressao falhou:", r.motivo);
        setKitchenStationState({ semResposta: true, ultimaOk: false, aguardando: tickets.length - i });
        return false; // nada marcado; a proxima rodada tenta de novo
      }
      // Impressao deu certo: so agora avisa o servidor (uma nova tentativa se falhar)
      let marcado = false;
      for (let tentativa = 0; tentativa < 2 && !marcado; tentativa++) {
        try {
          await apiPost("/api/cozinha/tickets-impressos", { itens: t.itens, cancelamentos: t.cancelamentos });
          marcado = true;
        } catch (err: any) {
          console.log("[estacao] Falha ao marcar tickets impressos:", err?.message);
        }
      }
      setKitchenStationState({ semResposta: false, ultimaOk: true, aguardando: tickets.length - i - 1 });
      if (!marcado) return false; // nao segue para nao imprimir em cima de um servidor fora do ar
    }
    return true;
  }, []);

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
