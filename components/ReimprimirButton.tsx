import React, { useEffect, useState } from "react";
import { Platform, Pressable, Text, View, ActivityIndicator } from "react-native";
import { PAPER_PROFILE_KITCHEN_80, getNetworkPrinterConfig, onPrinterConfigChanged, printNetworkDetailed } from "@/utils/printer";
import { numeroPedidoTexto } from "@/utils/numeroPedido";
import { buildReprintTicket, type KitchenTicketData } from "@/utils/kitchenTicket";

// Botao "Reimprimir" do cartao da cozinha: so no Android com IP salvo. Nao chama o backend.
export type ReimprimirComanda = {
  id: string;
  numero_comanda?: string;
  numero_pedido_exibicao?: string | null;
  rotulo?: string | null;
  mesa_numero?: number | null;
  tipo?: string;
  garcom_nome?: string | null;
  entrega_cliente_nome?: string | null;
  created_at: string;
  pedidos?: Array<{ quantidade: number; prato_nome: string; observacao: string | null; status: string; created_at: string }>;
};

export function useTemImpressoraSalva(): boolean {
  const [tem, setTem] = useState(false);
  useEffect(() => {
    if (Platform.OS !== "android") return;
    let vivo = true;
    const ler = () => getNetworkPrinterConfig().then((c) => { if (vivo) setTem(!!c.ip); });
    ler();
    const off = onPrinterConfigChanged(ler);
    return () => { vivo = false; off(); };
  }, []);
  return tem;
}

export default function ReimprimirButton({ comanda }: { comanda: ReimprimirComanda }) {
  const tem = useTemImpressoraSalva();
  const [imprimindo, setImprimindo] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; texto: string } | null>(null);

  if (Platform.OS !== "android" || !tem) return null;

  const reimprimir = async () => {
    setImprimindo(true);
    setMsg(null);
    try {
      const itens = (Array.isArray(comanda.pedidos) ? comanda.pedidos : []).filter((p) => p.status !== "cancelado" && p.status !== "entregue");
      if (itens.length === 0) {
        setMsg({ ok: false, texto: "Não há itens para reimprimir." });
        return;
      }
      const dados: KitchenTicketData = {
        tipo: comanda.tipo === "delivery" ? "delivery" : "mesa",
        mesaNumero: comanda.mesa_numero ?? null,
        rotulo: comanda.rotulo ?? null,
        numeroComanda: numeroPedidoTexto(comanda),
        clienteNome: comanda.entrega_cliente_nome ?? null,
        garcomNome: comanda.garcom_nome ?? null,
        lancadoEm: comanda.created_at,
        itens: itens.map((p) => ({ quantidade: p.quantidade, nome: p.prato_nome, observacao: p.observacao })),
      };
      const r = await printNetworkDetailed(buildReprintTicket(dados, PAPER_PROFILE_KITCHEN_80), PAPER_PROFILE_KITCHEN_80);
      setMsg(r.ok ? { ok: true, texto: "Ticket enviado" } : { ok: false, texto: r.motivo || "Não foi possível imprimir." });
    } catch (err: any) {
      setMsg({ ok: false, texto: "Não foi possível imprimir: " + (err?.message || "erro desconhecido") });
    } finally {
      setImprimindo(false);
    }
  };

  return (
    <View style={{ paddingHorizontal: 14, paddingBottom: 10, gap: 6 }}>
      <Pressable
        onPress={reimprimir}
        disabled={imprimindo}
        accessibilityRole="button"
        style={{ alignSelf: "flex-start", flexDirection: "row", gap: 6, alignItems: "center", paddingHorizontal: 12, paddingVertical: 7, borderRadius: 8, borderWidth: 1, borderColor: "#94A3B8", opacity: imprimindo ? 0.6 : 1 }}
      >
        {imprimindo ? <ActivityIndicator size="small" color="#64748B" /> : null}
        <Text style={{ fontFamily: "Outfit_600SemiBold", fontSize: 12, color: "#475569" }}>Reimprimir</Text>
      </Pressable>
      {msg ? (
        <Text style={{ fontFamily: "Outfit_400Regular", fontSize: 12, color: msg.ok ? "#15803D" : "#B91C1C" }}>{msg.texto}</Text>
      ) : null}
    </View>
  );
}
