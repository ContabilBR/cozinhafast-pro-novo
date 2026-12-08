import { useCallback, useEffect, useRef } from "react";
import { AppState, Platform } from "react-native";
import { useAuth } from "@/contexts/AuthContext";
import { useRealtime, type RealtimeEvent } from "@/hooks/useRealtime";
import { onPrinterConfigChanged } from "@/utils/printer";
import { imprimirCozinha } from "@/utils/imprimirCozinha";
import { resetKitchenStationState, setKitchenStationRunner, setKitchenStationState } from "@/utils/kitchenStation";

// Estacao de impressao da cozinha: sem visual proprio. Fica montada no layout das abas e imprime
// os tickets pendentes em qualquer aba. A rotina de reservar, imprimir, confirmar e liberar fica em
// utils/imprimirCozinha.ts, que nunca roda duas rodadas ao mesmo tempo neste aparelho.

const PAPEIS_COZINHA = ["cozinheiro", "cozinha", "kitchen"];
const PAPEIS_GESTAO = ["gerente", "administrador", "admin", "manager"];
const INTERVALO_MS = 20000;
const JUNTAR_EVENTOS_MS = 1000;
const EVENTOS = ["pedido.created", "pedido.updated", "pedido.status_changed", "delivery.criado"];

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

  const umaRodada = useCallback(async (): Promise<boolean> => {
    const r = await imprimirCozinha({
      estacao: {
        permitido: (ligada) => ehCozinha || (ehGestao && ligada),
        vivo: () => vivoRef.current,
      },
    });
    return r.ok;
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
