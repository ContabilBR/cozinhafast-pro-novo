import React, { useEffect, useState } from "react";
import { View, Text, ScrollView, Pressable, TextInput, ActivityIndicator, Platform, Keyboard, Switch } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import { useColors } from "@/hooks/useColors";
import { useAuth } from "@/contexts/AuthContext";
import { isAdmin } from "@/utils/helpers";
import {
  NETWORK_PRINTER_DEFAULT_PORT,
  PAPER_PROFILE_80,
  PAPER_PROFILE_KITCHEN_80,
  getNetworkPrinterConfig,
  saveNetworkPrinterConfig,
  printNetworkDetailed,
  getKitchenPrintStation,
  saveKitchenPrintStation,
  getNetworkFeedMm,
  saveNetworkFeedMm,
  validarAvancoMm,
  NETWORK_FEED_DEFAULT_MM,
  NETWORK_FEED_MIN_MM,
  NETWORK_FEED_MAX_MM,
} from "@/utils/printer";
import { buildProductionTicket } from "@/utils/kitchenTicket";

const IP_REGEX = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

const pad2 = (n: number) => (n < 10 ? "0" : "") + n;

function textoTeste(): string {
  const d = new Date();
  const dataHora = pad2(d.getDate()) + "/" + pad2(d.getMonth() + 1) + "/" + d.getFullYear() + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  const w = PAPER_PROFILE_80.columns;
  const centro = (t: string) => " ".repeat(Math.max(0, Math.floor((w - t.length) / 2))) + t;
  return [
    centro("CozinhaFast Pro"),
    centro(dataHora),
    "1234567890".repeat(5).slice(0, w),
    centro("Teste de impressora de rede"),
    "",
    "",
    "",
  ].join("\n");
}

export default function ImpressoraRedeScreen() {
  const COLORS = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { user } = useAuth();
  const [ip, setIp] = useState("");
  const [porta, setPorta] = useState(String(NETWORK_PRINTER_DEFAULT_PORT));
  const [erroIp, setErroIp] = useState<string | null>(null);
  const [erroPorta, setErroPorta] = useState<string | null>(null);
  const [resultado, setResultado] = useState<{ ok: boolean; texto: string } | null>(null);
  const [imprimindo, setImprimindo] = useState(false);
  const [estacao, setEstacao] = useState(false);
  const [imprimindoTicket, setImprimindoTicket] = useState(false);
  const [resultadoTicket, setResultadoTicket] = useState<{ ok: boolean; texto: string } | null>(null);
  const [avisoEstacao, setAvisoEstacao] = useState<string | null>(null);
  const [avanco, setAvanco] = useState(String(NETWORK_FEED_DEFAULT_MM));
  const [erroAvanco, setErroAvanco] = useState<string | null>(null);

  useEffect(() => {
    let vivo = true;
    getNetworkFeedMm().then((v) => { if (vivo) setAvanco(String(v)); });
    getKitchenPrintStation().then((v) => { if (vivo) setEstacao(v); });
    getNetworkPrinterConfig().then((c) => {
      if (!vivo) return;
      setIp(c.ip);
      setPorta(String(c.port));
    });
    return () => { vivo = false; };
  }, []);

  // Valida os campos; devolve a configuracao pronta ou null (mostrando o erro no campo).
  const validar = (): { ip: string; port: number } | null => {
    const ipLimpo = ip.trim();
    const portaTxt = porta.trim();
    let ok = true;
    if (!IP_REGEX.test(ipLimpo)) {
      setErroIp("Informe o IP com quatro números de 0 a 255 separados por ponto, por exemplo 192.168.0.50.");
      ok = false;
    } else setErroIp(null);
    const portaNum = portaTxt === "" ? NETWORK_PRINTER_DEFAULT_PORT : Number(portaTxt);
    if (!/^\d*$/.test(portaTxt) || !Number.isInteger(portaNum) || portaNum < 1 || portaNum > 65535) {
      setErroPorta("Informe uma porta entre 1 e 65535.");
      ok = false;
    } else setErroPorta(null);
    if (validarAvancoMm(avanco) === null) {
      setErroAvanco("Informe um número inteiro de " + NETWORK_FEED_MIN_MM + " a " + NETWORK_FEED_MAX_MM + " mm.");
      ok = false;
    } else setErroAvanco(null);
    return ok ? { ip: ipLimpo, port: portaNum } : null;
  };

  const gravarAvanco = async () => {
    const v = validarAvancoMm(avanco);
    if (v !== null) { await saveNetworkFeedMm(v); setAvanco(String(v)); }
  };

  if (!isAdmin(user?.role)) {
    return (
      <View style={{ flex: 1, backgroundColor: COLORS.background, alignItems: "center", justifyContent: "center", padding: 32, gap: 12 }}>
        <Ionicons name="lock-closed-outline" size={36} color={COLORS.textTertiary} />
        <Text style={{ fontFamily: "Outfit_700Bold", fontSize: 20, color: COLORS.text, textAlign: "center" }}>Sem permissão</Text>
        <Text style={{ fontFamily: "Outfit_400Regular", fontSize: 15, color: COLORS.textSecondary, textAlign: "center" }}>Esta área é restrita a gerentes e administradores.</Text>
      </View>
    );
  }

  const salvar = async () => {
    Keyboard.dismiss();
    const cfg = validar();
    if (!cfg) { setResultado(null); return; }
    try {
      await saveNetworkPrinterConfig(cfg);
      await gravarAvanco();
      setIp(cfg.ip);
      setPorta(String(cfg.port));
      setResultado({ ok: true, texto: "Configuração salva para todo o restaurante." });
    } catch (err: any) {
      setResultado({ ok: false, texto: "Não foi possível salvar: " + (err?.message || "erro desconhecido") });
    }
  };

  const imprimirTeste = async () => {
    Keyboard.dismiss();
    const cfg = validar();
    if (!cfg) { setResultado(null); return; }
    setImprimindo(true);
    setResultado(null);
    try {
      // O teste usa o que esta na tela: salva antes de imprimir.
      await saveNetworkPrinterConfig(cfg);
      const r = await printNetworkDetailed(textoTeste(), PAPER_PROFILE_80);
      setResultado(r.ok
        ? { ok: true, texto: "Teste enviado para a impressora (" + cfg.ip + ":" + cfg.port + ")." }
        : { ok: false, texto: r.motivo || "Não foi possível imprimir." });
    } catch (err: any) {
      setResultado({ ok: false, texto: "Não foi possível imprimir: " + (err?.message || "erro desconhecido") });
    } finally {
      setImprimindo(false);
    }
  };

  const alternarEstacao = async (ligar: boolean) => {
    setAvisoEstacao(null);
    if (ligar) {
      if (Platform.OS !== "android") {
        setAvisoEstacao("Só é possível ligar no Android.");
        return;
      }
      const salvo = await getNetworkPrinterConfig();
      if (!IP_REGEX.test(salvo.ip)) {
        setAvisoEstacao("Salve o IP da impressora antes de ligar.");
        return;
      }
    }
    try {
      await saveKitchenPrintStation(ligar);
      setEstacao(ligar);
    } catch (err: any) {
      setAvisoEstacao("Não foi possível salvar: " + (err?.message || "erro desconhecido"));
    }
  };

  const imprimirTicketTeste = async () => {
    Keyboard.dismiss();
    const cfg = validar();
    if (!cfg) { setResultadoTicket(null); return; }
    setImprimindoTicket(true);
    setResultadoTicket(null);
    try {
      await saveNetworkPrinterConfig(cfg);
      await gravarAvanco();
      const texto = buildProductionTicket({
        tipo: "mesa",
        mesaNumero: 12,
        garcomNome: "Teste",
        lancadoEm: new Date(),
        itens: [
          { quantidade: 2, nome: "Picanha na chapa com fritas" },
          { quantidade: 1, nome: "Risoto de camarão", observacao: "Sem cebola, ponto bem firme" },
        ],
      });
      const r = await printNetworkDetailed(texto, PAPER_PROFILE_KITCHEN_80);
      setResultadoTicket(r.ok
        ? { ok: true, texto: "Ticket de teste enviado para a impressora (" + cfg.ip + ":" + cfg.port + ")." }
        : { ok: false, texto: r.motivo || "Não foi possível imprimir." });
    } catch (err: any) {
      setResultadoTicket({ ok: false, texto: "Não foi possível imprimir: " + (err?.message || "erro desconhecido") });
    } finally {
      setImprimindoTicket(false);
    }
  };

  const inputStyle = (erro: boolean) => ({
    backgroundColor: COLORS.surface,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: erro ? "#EF4444" : COLORS.border,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 16,
    color: COLORS.text,
  });
  const label = { fontFamily: "Outfit_600SemiBold", fontSize: 13, color: COLORS.textSecondary, marginBottom: 6 } as const;
  const erroTxt = { fontFamily: "Outfit_400Regular", fontSize: 12, color: "#EF4444", marginTop: 4 } as const;

  return (
    <View style={{ flex: 1, backgroundColor: COLORS.background }}>
      <View style={{ paddingTop: insets.top + 8, paddingHorizontal: 16, paddingBottom: 8, flexDirection: "row", alignItems: "center" }}>
        <Pressable onPress={() => router.back()} accessibilityLabel="Voltar" style={{ marginRight: 10, padding: 4 }}>
          <Ionicons name="arrow-back" size={24} color={COLORS.text} />
        </Pressable>
        <Text style={{ fontFamily: "Outfit_700Bold", fontSize: 22, color: COLORS.text }}>Impressora de rede</Text>
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 40, gap: 16 }}>
        {Platform.OS !== "android" && (
          <View style={{ flexDirection: "row", gap: 10, padding: 14, borderRadius: 12, backgroundColor: "#FEF3C7", borderWidth: 1, borderColor: "#FCD34D" }}>
            <Ionicons name="warning-outline" size={20} color="#B45309" />
            <Text style={{ flex: 1, fontFamily: "Outfit_400Regular", fontSize: 14, color: "#92400E" }}>
              A impressão por rede só funciona no Android. Neste aparelho você pode guardar a configuração, mas o teste não vai imprimir.
            </Text>
          </View>
        )}

        <View style={{ flexDirection: "row", gap: 10, padding: 14, borderRadius: 12, backgroundColor: COLORS.surface, borderWidth: 1, borderColor: COLORS.border }}>
          <Ionicons name="storefront-outline" size={20} color={COLORS.textSecondary} />
          <Text style={{ flex: 1, fontFamily: "Outfit_600SemiBold", fontSize: 14, color: COLORS.text }}>Vale para todos os aparelhos do restaurante</Text>
        </View>

        <View>
          <Text style={label}>IP</Text>
          <TextInput
            value={ip}
            onChangeText={(t) => { setIp(t); setErroIp(null); setResultado(null); }}
            placeholder="192.168.0.50"
            placeholderTextColor={COLORS.textTertiary}
            keyboardType="numbers-and-punctuation"
            autoCapitalize="none"
            autoCorrect={false}
            style={inputStyle(!!erroIp)}
          />
          {erroIp ? <Text style={erroTxt}>{erroIp}</Text> : null}
        </View>

        <View>
          <Text style={label}>Porta</Text>
          <TextInput
            value={porta}
            onChangeText={(t) => { setPorta(t); setErroPorta(null); setResultado(null); }}
            placeholder={String(NETWORK_PRINTER_DEFAULT_PORT)}
            placeholderTextColor={COLORS.textTertiary}
            keyboardType="number-pad"
            style={inputStyle(!!erroPorta)}
          />
          {erroPorta ? <Text style={erroTxt}>{erroPorta}</Text> : null}
        </View>

        <View>
          <Text style={label}>Avanço antes do corte (mm)</Text>
          <TextInput
            value={avanco}
            onChangeText={(t) => { setAvanco(t); setErroAvanco(null); setResultado(null); setResultadoTicket(null); }}
            placeholder={String(NETWORK_FEED_DEFAULT_MM)}
            placeholderTextColor={COLORS.textTertiary}
            keyboardType="number-pad"
            accessibilityLabel="Avanço antes do corte em milímetros"
            style={inputStyle(!!erroAvanco)}
          />
          {erroAvanco ? <Text style={erroTxt}>{erroAvanco}</Text> : null}
          <Text style={{ fontFamily: "Outfit_400Regular", fontSize: 13, color: COLORS.textSecondary, marginTop: 6 }}>
            Aumente se o fim do ticket sair cortado; diminua se sobrar muito papel em branco embaixo.
          </Text>
        </View>

        <Pressable
          onPress={salvar}
          disabled={imprimindo}
          accessibilityRole="button"
          style={{ backgroundColor: COLORS.primary, borderRadius: 12, paddingVertical: 14, alignItems: "center", opacity: imprimindo ? 0.6 : 1 }}
        >
          <Text style={{ fontFamily: "Outfit_700Bold", fontSize: 16, color: "#fff" }}>Salvar</Text>
        </Pressable>

        <Pressable
          onPress={imprimirTeste}
          disabled={imprimindo}
          accessibilityRole="button"
          style={{ borderRadius: 12, paddingVertical: 14, alignItems: "center", flexDirection: "row", justifyContent: "center", gap: 8, borderWidth: 1, borderColor: COLORS.primary, opacity: imprimindo ? 0.6 : 1 }}
        >
          {imprimindo ? <ActivityIndicator color={COLORS.primary} /> : null}
          <Text style={{ fontFamily: "Outfit_700Bold", fontSize: 16, color: COLORS.primary }}>{imprimindo ? "Imprimindo..." : "Imprimir teste"}</Text>
        </Pressable>

        {resultado ? (
          <View style={{ flexDirection: "row", gap: 10, padding: 14, borderRadius: 12, backgroundColor: resultado.ok ? "#DCFCE7" : "#FEE2E2" }}>
            <Ionicons name={resultado.ok ? "checkmark-circle-outline" : "alert-circle-outline"} size={20} color={resultado.ok ? "#15803D" : "#B91C1C"} />
            <Text style={{ flex: 1, fontFamily: "Outfit_400Regular", fontSize: 14, color: resultado.ok ? "#166534" : "#991B1B" }}>{resultado.texto}</Text>
          </View>
        ) : null}

        <View style={{ height: 1, backgroundColor: COLORS.border, marginVertical: 4 }} />

        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <Text style={{ flex: 1, fontFamily: "Outfit_600SemiBold", fontSize: 15, color: COLORS.text }}>
            Imprimir os pedidos da cozinha também neste aparelho (cozinheiros já imprimem automaticamente)
          </Text>
          <Switch
            value={estacao}
            onValueChange={alternarEstacao}
            disabled={!estacao && Platform.OS !== "android"}
            accessibilityLabel="Imprimir os pedidos da cozinha também neste aparelho"
          />
        </View>
        <Text style={{ fontFamily: "Outfit_400Regular", fontSize: 13, color: COLORS.textSecondary, marginTop: -8 }}>
          Imprime automaticamente os pedidos que chegam na cozinha enquanto o app estiver aberto neste aparelho. Cada pedido sai em um só aparelho.
        </Text>
        {avisoEstacao ? <Text style={erroTxt}>{avisoEstacao}</Text> : null}

        <Pressable
          onPress={imprimirTicketTeste}
          disabled={imprimindoTicket || imprimindo}
          accessibilityRole="button"
          style={{ borderRadius: 12, paddingVertical: 14, alignItems: "center", flexDirection: "row", justifyContent: "center", gap: 8, borderWidth: 1, borderColor: COLORS.primary, opacity: imprimindoTicket || imprimindo ? 0.6 : 1 }}
        >
          {imprimindoTicket ? <ActivityIndicator color={COLORS.primary} /> : null}
          <Text style={{ fontFamily: "Outfit_700Bold", fontSize: 16, color: COLORS.primary }}>{imprimindoTicket ? "Imprimindo..." : "Imprimir ticket de teste"}</Text>
        </Pressable>

        {resultadoTicket ? (
          <View style={{ flexDirection: "row", gap: 10, padding: 14, borderRadius: 12, backgroundColor: resultadoTicket.ok ? "#DCFCE7" : "#FEE2E2" }}>
            <Ionicons name={resultadoTicket.ok ? "checkmark-circle-outline" : "alert-circle-outline"} size={20} color={resultadoTicket.ok ? "#15803D" : "#B91C1C"} />
            <Text style={{ flex: 1, fontFamily: "Outfit_400Regular", fontSize: 14, color: resultadoTicket.ok ? "#166534" : "#991B1B" }}>{resultadoTicket.texto}</Text>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}
