import { useEffect, useState } from "react";

// Estado compartilhado da estacao de impressao da cozinha (lido pelos avisos discretos das telas).
export type KitchenStationState = {
  ativa: boolean; // a estacao esta funcionando neste aparelho (Android, IP, opcao ligada, perfil certo)
  ultimaOk: boolean; // a ultima impressao deu certo
  semResposta: boolean; // a ultima tentativa falhou
  aguardando: number; // tickets que ficaram esperando na ultima rodada
  tentando: boolean;
};

const INICIAL: KitchenStationState = { ativa: false, ultimaOk: false, semResposta: false, aguardando: 0, tentando: false };

let estado: KitchenStationState = INICIAL;
let tentarAgoraFn: (() => void) | null = null;
const ouvintes = new Set<() => void>();

export function setKitchenStationState(parcial: Partial<KitchenStationState>) {
  estado = { ...estado, ...parcial };
  ouvintes.forEach((cb) => cb());
}

export function resetKitchenStationState() {
  estado = INICIAL;
  ouvintes.forEach((cb) => cb());
}

export function setKitchenStationRunner(fn: (() => void) | null) {
  tentarAgoraFn = fn;
}

export function kitchenStationTryNow() {
  tentarAgoraFn?.();
}

export function useKitchenStationState(): KitchenStationState {
  const [s, setS] = useState<KitchenStationState>(estado);
  useEffect(() => {
    const cb = () => setS(estado);
    ouvintes.add(cb);
    cb();
    return () => { ouvintes.delete(cb); };
  }, []);
  return s;
}
