import React from "react";
import { View, Text, Pressable, ActivityIndicator } from "react-native";
import { kitchenStationTryNow, useKitchenStationState } from "@/utils/kitchenStation";

// Aviso discreto do estado da estacao de impressao. So aparece quando a estacao esta ativa
// neste aparelho (nunca para o garcom, que nao tem estacao).
export default function KitchenStationBanner() {
  const s = useKitchenStationState();
  if (!s.ativa) return null;

  if (s.semResposta) {
    const n = s.aguardando;
    return (
      <View
        style={{
          flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10,
          marginTop: 8, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10,
          backgroundColor: "#FEE2E2", borderWidth: 1, borderColor: "#FCA5A5",
        }}
      >
        <Text style={{ flex: 1, fontFamily: "Outfit_600SemiBold", fontSize: 13, color: "#991B1B" }}>
          Impressora sem resposta: {n} {n === 1 ? "ticket aguardando" : "tickets aguardando"}
        </Text>
        <Pressable
          onPress={kitchenStationTryNow}
          disabled={s.tentando}
          accessibilityRole="button"
          style={{ paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, backgroundColor: "#B91C1C", opacity: s.tentando ? 0.6 : 1, flexDirection: "row", gap: 6, alignItems: "center" }}
        >
          {s.tentando ? <ActivityIndicator size="small" color="#fff" /> : null}
          <Text style={{ fontFamily: "Outfit_700Bold", fontSize: 12, color: "#fff" }}>Tentar agora</Text>
        </Pressable>
      </View>
    );
  }

  if (s.ultimaOk) {
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 5, marginTop: 6 }}>
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: "#22C55E" }} />
        <Text style={{ fontFamily: "Outfit_400Regular", fontSize: 11, color: "#22C55E" }}>Impressora OK</Text>
      </View>
    );
  }
  return null;
}
