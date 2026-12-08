import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View,
  Text,
  FlatList,
  ScrollView,
  Pressable,
  TextInput,
  ActivityIndicator,
  Alert,
  StyleSheet,
  Platform,
} from 'react-native';
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { Image } from 'expo-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter, useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { apiGet, apiPost, apiDelete } from '@/utils/api';
import { imprimirCozinhaEmSegundoPlano } from '@/utils/imprimirCozinha';
import { useAuth } from '@/contexts/AuthContext';
import { useColors } from '@/hooks/useColors';
import { CancelarItemModal } from '@/components/CancelarItemModal';
import { CancelarComandaModal } from '@/components/CancelarComandaModal';
import { cancelarItem, cancelarComanda, permissaoCancelarItem, permissaoCancelarComanda, subtotalItensAtivos } from '@/utils/cancelamento';
import { DescontoModal } from '@/components/DescontoModal';
import { aplicarDesconto, removerDesconto, calcularTotalComDesconto, podeAbrirFluxoDesconto, exigeAutorizacaoGerente, MOTIVOS_DESCONTO } from '@/utils/desconto';

type Prato = {
  id: string;
  nome: string;
  descricao?: string;
  preco: number | string;
  imagem_url?: string;
  disponivel?: boolean;
  categoria?: { id?: string; nome: string };
  categoria_id?: string;
};

type StagedItem = {
  pratoId: string;
  pratoNome: string;
  pratoPreco: number;
  quantidade: number;
  observacao: string;
};

type Pedido = {
  id: string;
  comanda_id: string;
  prato_id: string;
  quantidade: number;
  preco_unitario: number | string;
  observacao?: string;
  status: string;
};

type Comanda = {
  id: string;
  mesa_id: string;
  mesa_numero: number;
  mesa_capacidade?: number;
  rotulo?: string | null;
  status: string;
  total: number | string;
  desconto_valor: number;
  desconto_tipo: string | null;
  desconto_motivo: string | null;
};

// Brazilian currency formatter: 1234.5 → "R$ 1.234,50"
function formatBRL(value: number): string {
  const fixed = value.toFixed(2);
  const [intPart, decPart] = fixed.split('.');
  const intFormatted = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `R$ ${intFormatted},${decPart}`;
}

// ─── Prato Card (Waiter) ──────────────────────────────────────────────────────

function PratoCardWaiter({
  item,
  stagedObservacao,
  onAdd,
  onUpdateObservacao,
  onFocusObservacao,
  COLORS,
}: {
  item: Prato;
  stagedObservacao: string | undefined;
  onAdd: (observacao: string) => void;
  onUpdateObservacao: (text: string) => void;
  onFocusObservacao?: () => void;
  COLORS: any;
}) {
  const [pendingObservacao, setPendingObservacao] = useState('');
  const isStaged = stagedObservacao !== undefined;
  const formatPrice = (price: number | string) =>
    `R$ ${Number(price).toFixed(2).replace('.', ',')}`;

  return (
    <View style={styles.pratoCard}>
      {item.imagem_url ? (
        <Image
          source={{ uri: item.imagem_url }}
          style={styles.pratoImage}
          contentFit="cover"
        />
      ) : (
        <View style={styles.pratoImagePlaceholder}>
          <Ionicons name="restaurant-outline" size={28} color="#9ca3af" />
        </View>
      )}
      <View style={{ flex: 1, marginHorizontal: 10 }}>
        <Text style={styles.pratoNome}>{item.nome}</Text>
        {item.descricao ? (
          <Text style={styles.pratoDesc} numberOfLines={2}>
            {item.descricao}
          </Text>
        ) : null}
        <Text style={styles.pratoPreco}>{formatPrice(item.preco)}</Text>
        <TextInput
          style={[styles.obsInput, { marginTop: 8 }]}
          value={isStaged ? stagedObservacao : pendingObservacao}
          onChangeText={(text) => {
            if (isStaged) {
              onUpdateObservacao(text);
            } else {
              setPendingObservacao(text);
            }
          }}
          onFocus={onFocusObservacao}
          placeholder="Observação (opcional)"
          placeholderTextColor="#9ca3af"
        />
      </View>
      <Pressable
        onPress={() => {
          console.log('[ComandaDetail] PratoCardWaiter add pressed', { pratoId: item.id, pratoNome: item.nome, observacao: pendingObservacao });
          onAdd(pendingObservacao);
          setPendingObservacao('');
        }}
        style={styles.addBtn}
      >
        <Text style={styles.addBtnText}>
          {isStaged ? '✓ Adicionado' : '+ Adicionar'}
        </Text>
      </Pressable>
    </View>
  );
}

type NavBarProps = {
  title: string;
  semConsumo: boolean;
  canFechar: boolean;
  encerrando: boolean;
  comandaId: string;
  onEncerrar: () => void;
  onFechar: () => void;
};

function NavBar({ title, semConsumo, canFechar, encerrando, comandaId, onEncerrar, onFechar }: NavBarProps) {
  const router = useRouter();

  return (
    <View style={styles.navBar}>
      <Pressable onPress={() => {
        console.log('[ComandaDetail] back pressed');
        if (router.canGoBack()) {
          router.back();
        } else {
          router.replace('/(tabs)/(mesas)');
        }
      }} hitSlop={10} style={styles.backBtn}>
        <Ionicons name="arrow-back" size={22} color="#007AFF" />
        <Text style={styles.backText}>Voltar</Text>
      </Pressable>
      <Text style={styles.navTitle} numberOfLines={1}>{title}</Text>
      {semConsumo ? (
        <View style={{ width: 60 }} />
      ) : canFechar ? (
        <Pressable
          onPress={() => { console.log('[ComandaDetail] Fechar header button pressed', { comandaId }); onFechar(); }}
          style={styles.fecharHeaderBtn}
        >
          <Text style={styles.fecharHeaderBtnText}>Fechar</Text>
        </Pressable>
      ) : (
        <View style={{ width: 60 }} />
      )}
    </View>
  );
}

// ─── Main Screen ─────────────────────────────────────────────────────────────

export default function ComandaDetailScreen() {
  const { id, mesa_numero: mesaNumeroParam, mesa_id: mesaIdParam } = useLocalSearchParams<{ id: string; mesa_numero?: string; mesa_id?: string }>();
  const router = useRouter();
  const { user } = useAuth();
  const isManager = user?.role === 'gerente' || user?.role === 'admin' || user?.role === 'administrador';

  const COLORS = useColors();
  const pratosListRef = useRef<FlatList<Prato>>(null);
  const [comanda, setComanda] = useState<Comanda | null>(null);
  const [descontoVisible, setDescontoVisible] = useState(false);
  const [pratos, setPratos] = useState<Prato[]>([]);
  const [pedidosEnviados, setPedidosEnviados] = useState<Pedido[]>([]);
  const [itemParaCancelar, setItemParaCancelar] = useState<{ id: string; nome: string; aposInicio: boolean; quantidade: number; exigeAutorizacao: boolean } | null>(null);
  const [stagedItems, setStagedItems] = useState<StagedItem[]>([]);
  const [activeTab, setActiveTab] = useState<'cardapio' | 'pedido'>('cardapio');
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('Todos');

  // Resolved mesa number — seeded immediately from route param so the title
  // shows the correct number even before the API call completes.
  const seedNum = mesaNumeroParam ? Number(mesaNumeroParam) : null;
  const [mesaNumero, setMesaNumero] = useState<number | null>(
    seedNum != null && !isNaN(seedNum) ? seedNum : null
  );

  const fetchData = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError('');
    try {
      console.log('[ComandaDetail] GET /api/comandas/' + id);
      const [comandaRes, pratosRes, pedidosRes] = await Promise.all([
        apiGet<any>(`/api/comandas/${id}`),
        apiGet<any>('/api/pratos'),
        apiGet<any>('/api/pedidos?comanda_id=' + id),
      ]);

      // Support both direct object and wrapped { comanda: ... }
      const raw: any = comandaRes?.id ? comandaRes : comandaRes?.comanda ?? null;
      console.log('[ComandaDetail] comanda raw response:', JSON.stringify(comandaRes));

      // Attempt 1: field directly on the comanda object
      let resolvedMesaNumero: number | undefined =
        raw?.mesa_numero != null ? Number(raw.mesa_numero) :
        raw?.mesa?.numero != null ? Number(raw.mesa?.numero) :
        mesaNumeroParam ? Number(mesaNumeroParam) :
        undefined;

      // Determine the best mesa_id to use for fallback lookups
      const fallbackMesaId = raw?.mesa_id ?? mesaIdParam ?? null;

      // Attempt 2: if still missing and we have mesa_id, fetch the mesa directly
      if ((resolvedMesaNumero === undefined || isNaN(resolvedMesaNumero)) && fallbackMesaId) {
        console.log('[ComandaDetail] mesa_numero missing — fetching GET /api/mesas/' + fallbackMesaId);
        try {
          const mesaRes = await apiGet<any>(`/api/mesas/${fallbackMesaId}`);
          const mesaRaw: any = mesaRes?.mesa ?? mesaRes;
          const num = mesaRaw?.numero ?? mesaRaw?.mesa_numero;
          if (num != null) {
            resolvedMesaNumero = Number(num);
            console.log('[ComandaDetail] mesa_numero resolved from /api/mesas/:id:', resolvedMesaNumero);
          }
        } catch (mesaErr) {
          console.warn('[ComandaDetail] Could not fetch mesa for mesa_numero:', mesaErr);
        }
      }

      // Attempt 3: scan /api/mesas list as last resort
      if ((resolvedMesaNumero === undefined || isNaN(resolvedMesaNumero)) && fallbackMesaId) {
        console.log('[ComandaDetail] mesa_numero still missing — scanning GET /api/mesas');
        try {
          const mesasRes = await apiGet<any>('/api/mesas');
          const mesasList: any[] = Array.isArray(mesasRes) ? mesasRes : mesasRes?.mesas ?? [];
          const found = mesasList.find((m: any) => String(m.id) === String(fallbackMesaId));
          if (found?.numero != null) {
            resolvedMesaNumero = Number(found.numero);
            console.log('[ComandaDetail] mesa_numero resolved from /api/mesas list:', resolvedMesaNumero);
          }
        } catch (listErr) {
          console.warn('[ComandaDetail] Could not scan mesas list:', listErr);
        }
      }

      const found: Comanda | null = raw
        ? {
            ...raw,
            mesa_numero: resolvedMesaNumero,
            desconto_valor: raw.desconto_valor ?? 0,
            desconto_tipo: raw.desconto_tipo ?? null,
            desconto_motivo: raw.desconto_motivo ?? null,
          }
        : null;

      console.log('[ComandaDetail] comanda loaded:', found?.id, 'mesa_numero:', found?.mesa_numero, '(raw mesa_numero:', raw?.mesa_numero, ', mesa.numero:', raw?.mesa?.numero, ', param:', mesaNumeroParam, ')');
      setComanda(found);
      if (resolvedMesaNumero != null && !isNaN(resolvedMesaNumero)) {
        setMesaNumero(resolvedMesaNumero);
      }

      const allPratos: Prato[] = Array.isArray(pratosRes)
        ? pratosRes
        : pratosRes?.pratos ?? [];
      setPratos(allPratos.filter((p) => p.disponivel !== false));

      const allPedidos: Pedido[] = Array.isArray(pedidosRes)
        ? pedidosRes
        : pedidosRes?.pedidos ?? [];
      setPedidosEnviados(allPedidos.filter((p) => p.comanda_id === id));
    } catch (e: any) {
      setError('Não foi possível carregar a comanda.');
    } finally {
      setLoading(false);
    }
  }, [id, mesaNumeroParam, mesaIdParam]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Ao voltar para a comanda (ex.: ao sair do fechamento de conta) recarrega os dados; a 1a vez ja foi carregada acima.
  const primeiroFocoRef = useRef(true);
  useFocusEffect(useCallback(() => {
    if (primeiroFocoRef.current) { primeiroFocoRef.current = false; return; }
    fetchData();
  }, [fetchData]));

  const addToStaging = (prato: Prato, initialObservacao = '') => {
    console.log('[ComandaDetail] addToStaging pressed', { pratoId: prato.id, pratoNome: prato.nome, observacao: initialObservacao });
    setStagedItems((prev) => {
      const existing = prev.find((i) => i.pratoId === prato.id);
      if (existing) {
        return prev.map((i) =>
          i.pratoId === prato.id ? { ...i, quantidade: i.quantidade + 1 } : i
        );
      }
      return [
        ...prev,
        {
          pratoId: prato.id,
          pratoNome: prato.nome,
          pratoPreco: Number(prato.preco),
          quantidade: 1,
          observacao: initialObservacao,
        },
      ];
    });
  };

  const increaseQty = (pratoId: string) =>
    setStagedItems((prev) =>
      prev.map((i) => (i.pratoId === pratoId ? { ...i, quantidade: i.quantidade + 1 } : i))
    );

  const decreaseQty = (pratoId: string) =>
    setStagedItems((prev) => {
      const item = prev.find((i) => i.pratoId === pratoId);
      if (!item) return prev;
      if (item.quantidade <= 1) return prev.filter((i) => i.pratoId !== pratoId);
      return prev.map((i) =>
        i.pratoId === pratoId ? { ...i, quantidade: i.quantidade - 1 } : i
      );
    });

  const removeFromStaging = (pratoId: string) =>
    setStagedItems((prev) => prev.filter((i) => i.pratoId !== pratoId));

  const updateObservacao = (pratoId: string, text: string) =>
    setStagedItems((prev) =>
      prev.map((i) => (i.pratoId === pratoId ? { ...i, observacao: text } : i))
    );

  const handleEnviarPedido = async () => {
    if (stagedItems.length === 0 || !id) return;
    console.log('[ComandaDetail] handleEnviarPedido pressed', { comandaId: id, itemCount: stagedItems.length });
    setSending(true);
    try {
      console.log('[ComandaDetail] POST /api/comandas/' + id + '/pedidos (lote único)', stagedItems.length, 'items');
      // Uma única chamada: o servidor grava todos os itens ou nenhum e usa o preço do cadastro do prato
      await apiPost('/api/comandas/' + id + '/pedidos', {
        items: stagedItems.map((item) => ({
          prato_id: item.pratoId,
          quantidade: item.quantidade,
          preco_unitario: item.pratoPreco,
          ...(item.observacao?.trim() ? { observacao: item.observacao.trim() } : {}),
        })),
      });
      setStagedItems([]);
      imprimirCozinhaEmSegundoPlano(id); // imprime na cozinha sem esperar
      console.log('[ComandaDetail] GET /api/pedidos (refresh after send)');
      const pedidosRes = await apiGet<any>('/api/pedidos?comanda_id=' + id);
      const allPedidos: Pedido[] = Array.isArray(pedidosRes)
        ? pedidosRes
        : pedidosRes?.pedidos ?? [];
      setPedidosEnviados(allPedidos.filter((p) => p.comanda_id === id));
      // O servidor pode recalcular/limitar o desconto ao incluir novos itens.
      await fetchData();
      Alert.alert('Sucesso', 'Pedido enviado para a cozinha!');
      setActiveTab('pedido');
    } catch (e: any) {
      // Mostra o motivo vindo do servidor (comanda fechada, sem permissão, prato indisponível...); erros de validação técnica ficam na mensagem genérica
      const motivo = [400, 403, 404, 409].includes(e?.status) && typeof e?.message === 'string' && !/^(body|params|querystring)\b/.test(e.message) ? e.message : null;
      Alert.alert('Erro', motivo ?? 'Não foi possível enviar o pedido. Tente novamente.');
    } finally {
      setSending(false);
    }
  };

  const formatPrice = (price: number | string) =>
    `R$ ${Number(price).toFixed(2).replace('.', ',')}`;

  const statusColor = (status: string) => {
    switch (status) {
      case 'pendente': return '#f59e0b';
      case 'em_preparo': return '#f97316';
      case 'pronto': return '#22c55e';
      case 'entregue': return '#9ca3af';
      default: return '#6b7280';
    }
  };

  // Item cancelado não é venda: fica fora do total
  const total = subtotalItensAtivos(pedidosEnviados);
  const totalDisplay = `R$ ${total.toFixed(2).replace(".", ",")}`;
  const temDesconto = comanda?.desconto_tipo === 'desconto' || comanda?.desconto_tipo === 'cortesia';
  const { descontoEfetivo, total: totalComDesconto } = calcularTotalComDesconto(total, comanda?.desconto_tipo, comanda?.desconto_valor);
  const motivoDesconto = MOTIVOS_DESCONTO.find((m) => m.value === comanda?.desconto_motivo)?.label;
  const podeAbrirDesconto = podeAbrirFluxoDesconto(user?.role) && comanda?.status === 'aberta' && total > 0;
  const [footerHeight, setFooterHeight] = useState(120);

  const resumoDesconto = (
    <View style={{ gap: 8, paddingVertical: 12 }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
        <Text style={{ color: COLORS.textSecondary }}>Subtotal</Text>
        <Text style={{ color: COLORS.text }}>{formatBRL(total)}</Text>
      </View>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
        <View style={{ flex: 1 }}>
          <Text style={{ color: COLORS.text }}>Desconto</Text>
          {motivoDesconto ? <Text style={{ fontSize: 12, color: COLORS.textSecondary, marginTop: 2 }}>{motivoDesconto}</Text> : null}
        </View>
        <Text style={{ color: COLORS.danger }}>− {formatBRL(descontoEfetivo)}</Text>
      </View>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
        <Text style={{ color: COLORS.text, fontSize: 16, fontWeight: '700' }}>Total</Text>
        <Text style={{ color: COLORS.success, fontSize: 18, fontWeight: '700' }}>{formatBRL(totalComDesconto)}</Text>
      </View>
    </View>
  );
  const botaoDesconto = podeAbrirDesconto ? (
    <Pressable onPress={() => setDescontoVisible(true)} accessibilityRole="button"
      style={{ minHeight: 44, borderWidth: 1, borderColor: COLORS.primary, backgroundColor: COLORS.primaryMuted, borderRadius: 12, padding: 12, alignItems: 'center', marginBottom: 12 }}>
      <Text style={{ color: COLORS.primary, fontFamily: 'Outfit_600SemiBold', fontSize: 14 }}>
        {comanda?.desconto_tipo === 'cortesia' ? 'Cortesia' : temDesconto ? 'Desconto aplicado' : 'Desconto'}
      </Text>
    </Pressable>
  ) : null;
  const modalDesconto = (
    <DescontoModal visible={descontoVisible} subtotal={total} descontoAtual={comanda}
      exigeAutorizacao={exigeAutorizacaoGerente(user?.role)}
      onClose={() => setDescontoVisible(false)}
      onApply={async (corpo, autorizacao) => {
        if (!id) return;
        await aplicarDesconto(id, corpo, autorizacao);
        setDescontoVisible(false);
        await fetchData();
      }}
      onRemove={async (autorizacao) => {
        if (!id) return;
        await removerDesconto(id, autorizacao);
        setDescontoVisible(false);
        await fetchData();
      }}
    />
  );
  console.log("[ComandaDetail] total calculado:", totalDisplay, "— pedidos:", pedidosEnviados.length);

  const mesaNum = mesaNumero ?? '?';
  const nomeComanda = typeof comanda?.rotulo === 'string' ? comanda.rotulo.trim() : '';
  const headerTitle = nomeComanda
    ? `Comanda — Mesa ${mesaNum} · ${nomeComanda}`
    : `Comanda — Mesa ${mesaNum}`;

  const canFechar = comanda?.status === 'aberta' && pedidosEnviados.length > 0;

  // Comanda sem consumo: aberta, tem pedidos, todos cancelados
  const semConsumo =
    comanda?.status === 'aberta' &&
    pedidosEnviados.length > 0 &&
    pedidosEnviados.every((p) => p.status === 'cancelado');

  const [encerrando, setEncerrando] = useState(false);
  const [excluindoVazia, setExcluindoVazia] = useState(false);

  // Comanda aberta sem nenhum pedido (nem cancelado): única saída é excluir
  const podeExcluirVazia =
    comanda?.status === 'aberta' &&
    pedidosEnviados.length === 0 &&
    user?.role !== 'cozinheiro';

  const executarExclusaoVazia = async () => {
    if (!id || excluindoVazia) return;
    setExcluindoVazia(true);
    try {
      await apiDelete(`/api/comandas/${id}`);
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace('/(tabs)/(mesas)');
      }
      Alert.alert('Comanda excluída');
    } catch (e: any) {
      const msg = typeof e?.message === 'string' ? e.message.trim() : '';
      Alert.alert('Erro', msg ? msg : 'Não foi possível excluir a comanda. Tente novamente.');
    } finally {
      setExcluindoVazia(false);
    }
  };

  const handleExcluirVazia = () => {
    Alert.alert(
      'Excluir comanda vazia?',
      'Esta comanda não tem itens e será removida. A mesa será liberada se não houver outra comanda aberta nela.',
      [
        { text: 'Cancelar', style: 'cancel' },
        { text: 'Excluir', style: 'destructive', onPress: executarExclusaoVazia },
      ]
    );
  };

  // Aviso + botão no corpo da tela quando todos os itens foram cancelados
  const renderEncerrarSemConsumo = () =>
    semConsumo ? (
      <View style={{ marginBottom: 12 }}>
        <Text style={{ color: '#6b7280', fontSize: 14, textAlign: 'center', marginBottom: 8 }}>
          Todos os itens desta comanda foram cancelados
        </Text>
        <Pressable
          onPress={() =>
            Alert.alert(
              'Encerrar sem consumo',
              'Todos os itens desta comanda foram cancelados. Ela será encerrada sem cobrança e ficará no histórico com total zero. Os cancelamentos continuam registrados.',
              [
                { text: 'Cancelar', style: 'cancel' },
                { text: 'Encerrar', style: 'destructive', onPress: handleEncerrarSemConsumo },
              ]
            )
          }
          disabled={encerrando}
          style={{ backgroundColor: '#6b7280', borderRadius: 12, padding: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, opacity: encerrando ? 0.6 : 1 }}
        >
          <Ionicons name="close-circle-outline" size={20} color="white" />
          <Text style={{ color: 'white', fontSize: 16, fontWeight: '600' }}>
            {encerrando ? 'Encerrando...' : 'Encerrar sem consumo'}
          </Text>
        </Pressable>
      </View>
    ) : null;

  const renderExcluirVazia = () =>
    podeExcluirVazia ? (
      <Pressable
        onPress={handleExcluirVazia}
        disabled={excluindoVazia}
        style={{
          marginTop: 16,
          alignSelf: 'center',
          paddingVertical: 10,
          paddingHorizontal: 16,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: '#fca5a5',
          opacity: excluindoVazia ? 0.5 : 1,
        }}
      >
        <Text style={{ color: '#dc2626', fontSize: 14, fontWeight: '600' }}>
          {excluindoVazia ? 'Excluindo...' : 'Excluir comanda vazia'}
        </Text>
      </Pressable>
    ) : null;

  const handleEncerrarSemConsumo = async () => {
    if (!id) return;
    console.log('[ComandaDetail] handleEncerrarSemConsumo pressed', { comandaId: id });
    setEncerrando(true);
    try {
      console.log('[ComandaDetail] POST /api/comandas/' + id + '/fechar (sem consumo)');
      await apiPost(`/api/comandas/${id}/fechar`, { gorjeta: 0 });
      Alert.alert(
        'Comanda encerrada',
        'A comanda foi encerrada sem cobrança.',
        [{ text: 'OK', onPress: () => router.dismissAll() }]
      );
    } catch (e: any) {
      Alert.alert('Erro', e?.message || 'Não foi possível encerrar a comanda. Tente novamente.');
    } finally {
      setEncerrando(false);
    }
  };

  // Botão de cancelar item (ou cadeado quando o item já iniciou e o perfil não pode cancelar)
  const renderAcaoCancelar = (p: Pedido, pratoNome: string) => {
    const permissao = permissaoCancelarItem(user?.role, p.status);
    if (permissao.pode) {
      return (
        <Pressable
          onPress={() =>
            setItemParaCancelar({
              id: p.id,
              nome: pratoNome,
              aposInicio: permissao.aposInicio,
              quantidade: p.quantidade ?? 1,
              exigeAutorizacao: permissao.exigeAutorizacao,
            })
          }
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          style={{ marginLeft: 8, padding: 2 }}
        >
          <Ionicons name="close-circle-outline" size={24} color="#ef4444" />
        </Pressable>
      );
    }
    if (permissao.aposInicio) {
      return (
        <Pressable
          onPress={() => Alert.alert('Cancelamento não permitido', permissao.motivoNegado ?? '')}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          style={{ marginLeft: 8, padding: 2 }}
        >
          <Ionicons name="lock-closed-outline" size={20} color="#9ca3af" />
        </Pressable>
      );
    }
    return null;
  };

  const modalCancelarItem = (
    <CancelarItemModal
      visible={itemParaCancelar !== null}
      pratoNome={itemParaCancelar?.nome ?? ''}
      aposInicio={itemParaCancelar?.aposInicio ?? false}
      quantidadeItem={itemParaCancelar?.quantidade ?? 1}
      exigeAutorizacao={itemParaCancelar?.exigeAutorizacao ?? false}
      onClose={() => setItemParaCancelar(null)}
      onConfirm={async (motivo, detalhe, quantidade, autorizacao) => {
        if (!itemParaCancelar) return;
        await cancelarItem(itemParaCancelar.id, motivo, detalhe, quantidade, autorizacao);
        await fetchData();
      }}
    />
  );

  // Cancelar a comanda inteira: mesa aberta, com item ativo e nenhum entregue
  const [cancelarComandaVisible, setCancelarComandaVisible] = useState(false);
  const permissaoComanda = permissaoCancelarComanda(user?.role, pedidosEnviados);
  const podeCancelarComanda = comanda?.status === 'aberta' && !!comanda?.mesa_id && permissaoComanda.pode;

  const renderCancelarComanda = () =>
    podeCancelarComanda ? (
      <Pressable
        onPress={() => setCancelarComandaVisible(true)}
        accessibilityRole="button"
        style={{
          minHeight: 44,
          marginTop: 8,
          marginBottom: 8,
          paddingVertical: 10,
          paddingHorizontal: 16,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: '#dc2626',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Text style={{ color: '#dc2626', fontSize: 14, fontWeight: '600' }}>Cancelar comanda</Text>
      </Pressable>
    ) : null;

  const modalCancelarComanda = (
    <CancelarComandaModal
      visible={cancelarComandaVisible}
      temPerda={permissaoComanda.temPerda}
      exigeAutorizacao={permissaoComanda.exigeAutorizacao}
      onClose={() => setCancelarComandaVisible(false)}
      onConfirm={async (motivo, detalhe, autorizacao) => {
        if (!id) return;
        await cancelarComanda(id, motivo, detalhe, autorizacao);
        setCancelarComandaVisible(false);
        if (router.canGoBack()) {
          router.back();
        } else {
          router.replace('/(tabs)/(mesas)');
        }
        Alert.alert('Comanda cancelada');
      }}
    />
  );

  const pratoCategories = useMemo(() => {
    const names = new Set<string>();
    pratos.forEach((p) => {
      if (p.categoria?.nome) names.add(p.categoria.nome);
    });
    return ['Todos', ...Array.from(names).sort((a, b) => a.localeCompare(b, 'pt-BR', { sensitivity: 'base' }))];
  }, [pratos]);

  const filteredPratos = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return pratos.filter((p) => {
      const matchesSearch = !q || p.nome.toLowerCase().includes(q);
      const matchesCategory =
        selectedCategory === 'Todos' ||
        (p.categoria?.nome ?? '') === selectedCategory;
      return matchesSearch && matchesCategory;
    });
  }, [pratos, searchQuery, selectedCategory]);

  if (loading) {
    return (
      <SafeAreaView style={styles.centered} edges={['top', 'left', 'right']}>
        <NavBar
          title={headerTitle}
          semConsumo={semConsumo}
          canFechar={canFechar}
          encerrando={encerrando}
          comandaId={id}
          onEncerrar={handleEncerrarSemConsumo}
          onFechar={() => router.push({ pathname: '/comanda/fechar-conta', params: { id } })}
        />
        <ActivityIndicator size="large" color="#007AFF" style={{ marginTop: 40 }} />
        <Text style={{ marginTop: 12, color: '#6b7280' }}>Carregando...</Text>
      </SafeAreaView>
    );
  }

  if (error) {
    return (
      <SafeAreaView style={styles.centered} edges={['top', 'left', 'right']}>
        <NavBar
          title={headerTitle}
          semConsumo={semConsumo}
          canFechar={canFechar}
          encerrando={encerrando}
          comandaId={id}
          onEncerrar={handleEncerrarSemConsumo}
          onFechar={() => router.push({ pathname: '/comanda/fechar-conta', params: { id } })}
        />
        <Text style={{ color: '#ef4444', marginTop: 40, marginBottom: 16, textAlign: 'center' }}>{error}</Text>
        <Pressable onPress={fetchData} style={styles.retryBtn}>
          <Text style={{ color: 'white', fontWeight: '600' }}>Tentar novamente</Text>
        </Pressable>
      </SafeAreaView>
    );
  }

  // ─── Manager status helpers ────────────────────────────────────────────────

  const comandaStatusColor = (status: string) => {
    switch (status) {
      case 'aberta': return '#22c55e';
      case 'fechada': return '#9ca3af';
      case 'cancelada': return '#ef4444';
      default: return '#6b7280';
    }
  };

  const comandaStatusLabel = (status: string) => {
    switch (status) {
      case 'aberta': return 'Aberta';
      case 'fechada': return 'Fechada';
      case 'cancelada': return 'Cancelada';
      default: return status;
    }
  };

  const formatDate = (dateStr?: string) => {
    if (!dateStr) return '—';
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    return d.toLocaleString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const rawComanda = comanda as any;
  const garcomNome: string = rawComanda?.garcom_nome ?? rawComanda?.garcom?.nome ?? '';
  const abertoEm: string = formatDate(rawComanda?.created_at ?? rawComanda?.aberto_em ?? rawComanda?.data_abertura);
  const comandaStatus: string = comanda?.status ?? '';
  const comandaStatusColorValue = comandaStatusColor(comandaStatus);
  const comandaStatusLabelValue = comandaStatusLabel(comandaStatus);

  // ─── Manager view ──────────────────────────────────────────────────────────

  if (isManager) {
    return (
      <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
        <NavBar
          title={headerTitle}
          semConsumo={semConsumo}
          canFechar={canFechar}
          encerrando={encerrando}
          comandaId={id}
          onEncerrar={handleEncerrarSemConsumo}
          onFechar={() => router.push({ pathname: '/comanda/fechar-conta', params: { id } })}
        />
        {modalCancelarItem}
        {modalCancelarComanda}
        {modalDesconto}

        <ScrollView contentContainerStyle={mgStyles.scrollContent}>
          {/* Header card */}
          <View style={mgStyles.headerCard}>
            <View style={mgStyles.headerRow}>
              <View style={[mgStyles.statusBadge, { backgroundColor: comandaStatusColorValue }]}>
                <Text style={mgStyles.statusBadgeText}>{comandaStatusLabelValue}</Text>
              </View>
              <Text style={mgStyles.mesaLabel}>
                Mesa
              </Text>
              <Text style={mgStyles.mesaNumber}>
                {mesaNum}
              </Text>
            </View>

            <View style={mgStyles.metaRow}>
              <Ionicons name="time-outline" size={15} color="#6b7280" />
              <Text style={mgStyles.metaText}>
                Aberta em:
              </Text>
              <Text style={mgStyles.metaValue}>
                {abertoEm}
              </Text>
            </View>

            {garcomNome ? (
              <View style={mgStyles.metaRow}>
                <Ionicons name="person-outline" size={15} color="#6b7280" />
                <Text style={mgStyles.metaText}>
                  Garçom:
                </Text>
                <Text style={mgStyles.metaValue}>
                  {garcomNome}
                </Text>
              </View>
            ) : null}
          </View>

          {/* Pedidos section */}
          <Text style={mgStyles.sectionTitle}>Pedidos</Text>

          {renderEncerrarSemConsumo()}

          {pedidosEnviados.length === 0 ? (
            <View style={mgStyles.emptyBox}>
              <Ionicons name="receipt-outline" size={40} color="#d1d5db" />
              <Text style={mgStyles.emptyText}>Nenhum pedido nesta comanda</Text>
              {renderExcluirVazia()}
            </View>
          ) : (
            pedidosEnviados.map((p) => {
              const pratoNome = pratos.find((pr) => pr.id === p.prato_id)?.nome ?? p.prato_id;
              const precoUnit = Number(p.preco_unitario);
              const precoUnitDisplay = formatBRL(precoUnit);
              const linhaPreco = `${p.quantidade} × ${precoUnitDisplay}`;
              const pedidoStatusColor = statusColor(p.status);
              const pedidoStatusLabel = p.status;
              return (
                <View key={p.id} style={mgStyles.pedidoCard}>
                  <View style={{ flex: 1 }}>
                    <Text style={[mgStyles.pedidoNome, p.status === 'cancelado' && { textDecorationLine: 'line-through', color: '#9ca3af' }]}>{pratoNome}</Text>
                    <Text style={mgStyles.pedidoQty}>{linhaPreco}</Text>
                    {p.observacao ? (
                      <Text style={mgStyles.pedidoObs}>{p.observacao}</Text>
                    ) : null}
                  </View>
                  <View style={[mgStyles.pedidoStatusBadge, { backgroundColor: pedidoStatusColor }]}>
                    <Text style={mgStyles.pedidoStatusText}>{pedidoStatusLabel}</Text>
                  </View>
                  {renderAcaoCancelar(p, pratoNome)}
                </View>
              );
            })
          )}

          {renderCancelarComanda()}

          {/* Spacer for fixed footer */}
          <View style={{ height: footerHeight }} />
        </ScrollView>

        {/* Fixed footer */}
        <View onLayout={(event) => setFooterHeight(event.nativeEvent.layout.height)} style={[mgStyles.footer, temDesconto && { backgroundColor: COLORS.surface }]}>
          {temDesconto ? resumoDesconto : (
            <View style={mgStyles.footerTotalRow}>
              <Text style={mgStyles.footerTotalLabel}>Total da comanda</Text>
              <Text style={mgStyles.footerTotalValue}>{totalDisplay}</Text>
            </View>
          )}
          {botaoDesconto}

          {semConsumo ? null : canFechar ? (
            <>
              <View style={{ paddingHorizontal: 0, marginBottom: 8 }}>
                <Pressable onPress={() => { console.log('[ComandaDetail] Fechar conta footer button pressed', { comandaId: id }); router.push({ pathname: "/comanda/fechar-conta", params: { id } }); }} style={{ backgroundColor: "#E8521A", borderRadius: 12, padding: 16, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 }}>
                  <Ionicons name="receipt-outline" size={20} color="white" />
                  <Text style={{ color: "white", fontSize: 16, fontWeight: "600" }}>Fechar conta</Text>
                </Pressable>
              </View>
            </>
          ) : null}
        </View>

      </SafeAreaView>
    );
  }

  // ─── Waiter view ───────────────────────────────────────────────────────────

  return (
    <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
      <NavBar
        title={headerTitle}
        semConsumo={semConsumo}
        canFechar={canFechar}
        encerrando={encerrando}
        comandaId={id}
        onEncerrar={handleEncerrarSemConsumo}
        onFechar={() => router.push({ pathname: '/comanda/fechar-conta', params: { id } })}
      />
      {modalCancelarItem}
      {modalCancelarComanda}
      {modalDesconto}

      {/* Tab bar */}
      <View style={styles.tabBar}>
        <Pressable
          style={[styles.tab, activeTab === 'cardapio' && styles.tabActive]}
          onPress={() => { console.log('[ComandaDetail] tab pressed: cardapio'); setActiveTab('cardapio'); }}
        >
          <Text style={[styles.tabText, activeTab === 'cardapio' && styles.tabTextActive]}>
            Cardápio
          </Text>
        </Pressable>
        <Pressable
          style={[styles.tab, activeTab === 'pedido' && styles.tabActive]}
          onPress={() => { console.log('[ComandaDetail] tab pressed: pedido'); setActiveTab('pedido'); }}
        >
          <Text style={[styles.tabText, activeTab === 'pedido' && styles.tabTextActive]}>
            {stagedItems.length > 0 ? `Meu Pedido (${stagedItems.length})` : 'Meu Pedido'}
          </Text>
        </Pressable>
      </View>

      {/* Content area */}
      <View style={{ flex: 1 }}>
        {activeTab === 'cardapio' ? (
          <View style={{ flex: 1 }}>
              <View style={{ paddingTop: 12, paddingHorizontal: 12, flexShrink: 0 }}>
                {/* Search field */}
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    marginBottom: 10,
                    backgroundColor: COLORS.surfaceSecondary,
                    borderRadius: 12,
                    borderWidth: 1,
                    borderColor: COLORS.border,
                    paddingHorizontal: 12,
                    paddingVertical: 9,
                    gap: 8,
                  }}
                >
                  <Ionicons name="search-outline" size={16} color={COLORS.textTertiary} />
                  <TextInput
                    value={searchQuery}
                    onChangeText={(text) => {
                      console.log('[ComandaDetail] Busca alterada:', text);
                      setSearchQuery(text);
                    }}
                    placeholder="Buscar prato..."
                    placeholderTextColor={COLORS.textTertiary}
                    style={{
                      flex: 1,
                      fontFamily: 'Outfit_400Regular',
                      fontSize: 14,
                      color: COLORS.text,
                      padding: 0,
                    }}
                    returnKeyType="search"
                    clearButtonMode="while-editing"
                  />
                </View>

                {/* Category filter chips */}
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  style={{ flexGrow: 0 }}
                  contentContainerStyle={{ paddingBottom: 10, gap: 8 }}
                >
                  {pratoCategories.map((cat) => {
                    const isSelected = selectedCategory === cat;
                    return (
                      <Pressable
                        key={cat}
                        onPress={() => {
                          console.log('[ComandaDetail] Categoria selecionada:', cat);
                          setSelectedCategory(cat);
                        }}
                        style={{
                          paddingHorizontal: 14,
                          paddingVertical: 7,
                          borderRadius: 20,
                          backgroundColor: isSelected ? COLORS.primary : COLORS.surfaceSecondary,
                          borderWidth: 1,
                          borderColor: isSelected ? COLORS.primary : COLORS.border,
                        }}
                      >
                        <Text
                          style={{
                            fontFamily: isSelected ? 'Outfit_600SemiBold' : 'Outfit_400Regular',
                            fontSize: 13,
                            color: isSelected ? '#fff' : COLORS.textSecondary,
                          }}
                        >
                          {cat}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              </View>
          <FlatList
            ref={pratosListRef}
            style={{ flex: 1 }}
            onScrollToIndexFailed={() => {}}
            data={filteredPratos}
            keyExtractor={(item) => item.id}
            contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 12, paddingTop: 0 }}
            keyboardShouldPersistTaps="handled"
            renderItem={({ item, index }) => {
              const staged = stagedItems.find((s) => s.pratoId === item.id);
              return (
                <PratoCardWaiter
                  item={item}
                  stagedObservacao={staged?.observacao}
                  onAdd={(observacao) => addToStaging(item, observacao)}
                  onUpdateObservacao={(text) => updateObservacao(item.id, text)}
                  onFocusObservacao={() => {
                    // Espera o teclado abrir e leva o prato para a parte visível da lista
                    setTimeout(() => {
                      pratosListRef.current?.scrollToIndex({ index, viewPosition: 0.1, animated: true });
                    }, 250);
                  }}
                  COLORS={COLORS}
                />
              );
            }}
            ListEmptyComponent={
              <View style={{ alignItems: 'center', paddingVertical: 32, gap: 8 }}>
                <Ionicons name="search-outline" size={32} color="#d1d5db" />
                <Text style={styles.emptyText}>
                  {searchQuery || selectedCategory !== 'Todos'
                    ? 'Nenhum prato encontrado'
                    : 'Nenhum prato disponível no momento'}
                </Text>
              </View>
            }
          />
          </View>
        ) : (
          <ScrollView contentContainerStyle={{ padding: 12 }}>
            <Text style={styles.sectionTitle}>Itens a enviar</Text>
            {stagedItems.length === 0 ? (
              <View style={styles.emptyBox}>
                <Ionicons name="cart-outline" size={40} color="#d1d5db" />
                <Text style={styles.emptyText}>Nenhum item adicionado ainda</Text>
                <Pressable onPress={() => { console.log('[ComandaDetail] go to cardapio pressed'); setActiveTab('cardapio'); }} style={styles.goMenuBtn}>
                  <Text style={styles.goMenuBtnText}>Ver Cardápio</Text>
                </Pressable>
              </View>
            ) : (
              stagedItems.map((item) => (
                <View key={item.pratoId} style={styles.stagedCard}>
                  <View style={styles.stagedHeader}>
                    <Text style={styles.stagedNome} numberOfLines={1}>
                      {item.pratoNome}
                    </Text>
                    <Pressable onPress={() => { console.log('[ComandaDetail] remove staged item', item.pratoId); removeFromStaging(item.pratoId); }} hitSlop={8}>
                      <Ionicons name="trash-outline" size={20} color="#ef4444" />
                    </Pressable>
                  </View>
                  <View style={styles.qtyRow}>
                    <Pressable onPress={() => { console.log('[ComandaDetail] decreaseQty', item.pratoId); decreaseQty(item.pratoId); }} style={styles.qtyBtn}>
                      <Text style={styles.qtyBtnText}>−</Text>
                    </Pressable>
                    <Text style={styles.qtyText}>{item.quantidade}</Text>
                    <Pressable onPress={() => { console.log('[ComandaDetail] increaseQty', item.pratoId); increaseQty(item.pratoId); }} style={styles.qtyBtn}>
                      <Text style={styles.qtyBtnText}>+</Text>
                    </Pressable>
                    <Text style={styles.subtotal}>
                      {formatPrice(item.quantidade * item.pratoPreco)}
                    </Text>
                  </View>
                  <TextInput
                    style={styles.obsInput}
                    value={item.observacao}
                    onChangeText={(text) => updateObservacao(item.pratoId, text)}
                    placeholder="Observação (opcional)"
                    placeholderTextColor="#9ca3af"
                  />
                </View>
              ))
            )}

            <Text style={[styles.sectionTitle, { marginTop: 24 }]}>Pedidos Enviados</Text>
            {renderEncerrarSemConsumo()}
            {pedidosEnviados.length === 0 ? (
              <>
                <Text style={styles.emptyText}>Nenhum pedido enviado ainda</Text>
                {renderExcluirVazia()}
              </>
            ) : (
              pedidosEnviados.map((p) => {
                const pratoNome = pratos.find((pr) => pr.id === p.prato_id)?.nome ?? p.prato_id;
                const precoUnit = `R$ ${Number(p.preco_unitario).toFixed(2).replace('.', ',')}`;
                const qtyPreco = `Qtd: ${p.quantidade} × ${precoUnit}`;
                return (
                  <View key={p.id} style={styles.pedidoCard}>
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.pedidoNome, { fontWeight: '700' }, p.status === 'cancelado' && { textDecorationLine: 'line-through', color: '#9ca3af' }]}>
                        {pratoNome}
                      </Text>
                      <Text style={styles.pedidoObs}>{qtyPreco}</Text>
                      {p.observacao ? (
                        <Text style={[styles.pedidoObs, { fontStyle: 'italic' }]}>{p.observacao}</Text>
                      ) : null}
                    </View>
                    <View style={[styles.statusBadge, { backgroundColor: statusColor(p.status) }]}>
                      <Text style={styles.statusText}>{p.status}</Text>
                    </View>
                    {renderAcaoCancelar(p, pratoNome)}
                  </View>
                );
              })
            )}

            {temDesconto ? resumoDesconto : (
              <View style={styles.totalRow}>
                <Text style={styles.totalLabel}>Total:</Text>
                <Text style={styles.totalValue}>{totalDisplay}</Text>
              </View>
            )}
            {botaoDesconto}
            {renderCancelarComanda()}

          </ScrollView>
        )}
      </View>

      {/* Fixed send button */}
      <Pressable
        onPress={handleEnviarPedido}
        disabled={stagedItems.length === 0 || sending}
        style={[
          styles.sendBtn,
          { backgroundColor: stagedItems.length === 0 ? '#d1d5db' : '#22c55e' },
        ]}
      >
        <Text style={styles.sendBtnText}>
          {sending
            ? 'Enviando...'
            : stagedItems.length > 0
            ? `Salvar e Enviar Pedido (${stagedItems.length} item${stagedItems.length > 1 ? 's' : ''})`
            : 'Salvar e Enviar Pedido'}
        </Text>
      </Pressable>

      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

// ─── Styles ──────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f9fafb' },
  centered: { flex: 1, backgroundColor: '#f9fafb', alignItems: 'center' },
  navBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 14,
    backgroundColor: 'white',
    borderBottomWidth: 1,
    borderBottomColor: '#e5e7eb',
  },
  backBtn: { flexDirection: 'row', alignItems: 'center', marginRight: 12 },
  backText: { color: '#007AFF', fontSize: 16, marginLeft: 4 },
  navTitle: { fontSize: 17, fontWeight: '700', color: '#111827', flex: 1 },
  fecharHeaderBtn: {
    backgroundColor: '#ef4444',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
  },
  fecharHeaderBtnText: { color: 'white', fontWeight: '700', fontSize: 13 },
  tabBar: {
    flexDirection: 'row',
    backgroundColor: 'white',
    borderBottomWidth: 1,
    borderBottomColor: '#e5e7eb',
  },
  tab: { flex: 1, paddingVertical: 14, alignItems: 'center' },
  tabActive: { borderBottomWidth: 2, borderBottomColor: '#007AFF' },
  tabText: { fontSize: 15, color: '#6b7280' },
  tabTextActive: { color: '#007AFF', fontWeight: '600' },
  pratoCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'white',
    borderRadius: 12,
    padding: 12,
    marginBottom: 10,
    shadowColor: '#000',
    shadowOpacity: 0.06,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  pratoImage: { width: 72, height: 72, borderRadius: 8 },
  pratoImagePlaceholder: {
    width: 72,
    height: 72,
    borderRadius: 8,
    backgroundColor: '#f3f4f6',
    justifyContent: 'center',
    alignItems: 'center',
  },
  pratoNome: { fontWeight: '700', fontSize: 15, color: '#111827' },
  pratoDesc: { fontSize: 12, color: '#6b7280', marginTop: 2 },
  pratoPreco: { fontSize: 14, color: '#22c55e', fontWeight: '600', marginTop: 4 },
  addBtn: {
    backgroundColor: '#22c55e',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    minWidth: 90,
    alignItems: 'center',
  },
  addBtnText: { color: 'white', fontWeight: '600', fontSize: 13 },
  sectionTitle: { fontSize: 16, fontWeight: '700', color: '#111827', marginBottom: 10 },
  emptyText: { color: '#9ca3af', textAlign: 'center', marginVertical: 12, fontSize: 14 },
  emptyBox: { alignItems: 'center', paddingVertical: 32 },
  goMenuBtn: {
    marginTop: 12,
    backgroundColor: '#007AFF',
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 8,
  },
  goMenuBtnText: { color: 'white', fontWeight: '600' },
  stagedCard: {
    backgroundColor: 'white',
    borderRadius: 12,
    padding: 12,
    marginBottom: 10,
    shadowColor: '#000',
    shadowOpacity: 0.06,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  stagedHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  stagedNome: { fontWeight: '600', fontSize: 15, color: '#111827', flex: 1, marginRight: 8 },
  qtyRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 8 },
  qtyBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#f3f4f6',
    justifyContent: 'center',
    alignItems: 'center',
  },
  qtyBtnText: { fontSize: 18, color: '#374151', fontWeight: '600' },
  qtyText: { marginHorizontal: 16, fontSize: 16, fontWeight: '600', color: '#111827' },
  subtotal: { marginLeft: 'auto', fontSize: 14, color: '#22c55e', fontWeight: '600' },
  obsInput: {
    borderWidth: 1,
    borderColor: '#e5e7eb',
    borderRadius: 8,
    padding: 8,
    fontSize: 14,
    color: '#374151',
    backgroundColor: '#fafafa',
  },
  pedidoCard: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: 'white',
    borderRadius: 10,
    padding: 12,
    marginBottom: 8,
  },
  pedidoNome: { fontSize: 14, color: '#374151', fontWeight: '500' },
  pedidoObs: { fontSize: 12, color: '#9ca3af', marginTop: 2 },
  statusBadge: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 12 },
  statusText: { color: 'white', fontSize: 12, fontWeight: '600' },
  totalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 16,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: '#e5e7eb',
  },
  totalLabel: { fontSize: 16, fontWeight: '700', color: '#111827' },
  totalValue: { fontSize: 16, fontWeight: '700', color: '#22c55e' },
  fecharBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#ef4444',
    borderRadius: 12,
    padding: 16,
    marginTop: 16,
    marginBottom: 8,
  },
  fecharBtnText: { color: 'white', fontWeight: '700', fontSize: 16 },
  sendBtn: { margin: 16, padding: 16, borderRadius: 12, alignItems: 'center' },
  sendBtnText: { color: 'white', fontWeight: '700', fontSize: 16 },
  retryBtn: {
    backgroundColor: '#007AFF',
    paddingHorizontal: 24,
    paddingVertical: 12,
    borderRadius: 8,
  },
});

// ─── Manager View Styles ─────────────────────────────────────────────────────

const mgStyles = StyleSheet.create({
  scrollContent: {
    padding: 16,
    paddingBottom: 24,
  },
  headerCard: {
    backgroundColor: 'white',
    borderRadius: 16,
    padding: 16,
    marginBottom: 20,
    shadowColor: '#000',
    shadowOpacity: 0.07,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 12,
    gap: 10,
  },
  statusBadge: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 20,
  },
  statusBadgeText: {
    color: 'white',
    fontSize: 13,
    fontFamily: 'Outfit_700Bold',
  },
  mesaLabel: {
    fontSize: 15,
    color: '#6b7280',
    fontFamily: 'Outfit_400Regular',
    marginLeft: 4,
  },
  mesaNumber: {
    fontSize: 22,
    color: '#111827',
    fontFamily: 'Outfit_700Bold',
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 6,
  },
  metaText: {
    fontSize: 13,
    color: '#6b7280',
    fontFamily: 'Outfit_400Regular',
  },
  metaValue: {
    fontSize: 13,
    color: '#374151',
    fontFamily: 'Outfit_600SemiBold',
    flexShrink: 1,
  },
  sectionTitle: {
    fontSize: 16,
    fontFamily: 'Outfit_700Bold',
    color: '#111827',
    marginBottom: 12,
  },
  emptyBox: {
    alignItems: 'center',
    paddingVertical: 40,
    backgroundColor: 'white',
    borderRadius: 16,
  },
  emptyText: {
    color: '#9ca3af',
    fontSize: 14,
    fontFamily: 'Outfit_400Regular',
    marginTop: 10,
  },
  pedidoCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'white',
    borderRadius: 12,
    padding: 14,
    marginBottom: 10,
    shadowColor: '#000',
    shadowOpacity: 0.05,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
  pedidoNome: {
    fontSize: 15,
    fontFamily: 'Outfit_600SemiBold',
    color: '#111827',
    marginBottom: 2,
  },
  pedidoQty: {
    fontSize: 13,
    fontFamily: 'Outfit_400Regular',
    color: '#6b7280',
    marginTop: 2,
  },
  pedidoObs: {
    fontSize: 12,
    fontFamily: 'Outfit_400Regular',
    color: '#9ca3af',
    fontStyle: 'italic',
    marginTop: 2,
  },
  pedidoStatusBadge: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 12,
    marginLeft: 10,
  },
  pedidoStatusText: {
    color: 'white',
    fontSize: 12,
    fontFamily: 'Outfit_600SemiBold',
  },
  footer: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: 'white',
    borderTopWidth: 1,
    borderTopColor: '#e5e7eb',
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 24,
    shadowColor: '#000',
    shadowOpacity: 0.08,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: -3 },
    elevation: 8,
  },
  footerTotalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  footerTotalLabel: {
    fontSize: 15,
    fontFamily: 'Outfit_600SemiBold',
    color: '#374151',
  },
  footerTotalValue: {
    fontSize: 22,
    fontFamily: 'Outfit_700Bold',
    color: '#22c55e',
  },
  fecharBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#ef4444',
    borderRadius: 14,
    paddingVertical: 15,
  },
  fecharBtnText: {
    color: 'white',
    fontSize: 16,
    fontFamily: 'Outfit_700Bold',
  },
});
