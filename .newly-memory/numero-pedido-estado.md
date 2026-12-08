---
name: numero-pedido-estado
description: Estado do número de pedido sequencial (backend feito na dev, app e produção pendentes)
metadata:
  type: project
---

Backend do número de pedido sequencial feito e aplicado na dev (commit 1e7411b8, migração 20261207163057_concerned_black_crow). Tabela contador_numero_pedido, coluna numero_pedido em comandas e comandas_historico, serviço src/services/numero-pedido.ts. Rotas devolvem numero_pedido e numero_pedido_exibicao.

**Why:** número curto, igual em todas as telas e impressões; uuid continua sendo a chave.
**How to apply:** telas do app ainda usam códigos locais antigos (cozinha slice(-6), delivery 6 primeiros caracteres, posição na lista de Pedidos); trocar só quando o usuário pedir. Produção ainda não tem isso (utils/api.ts aponta para produção). Nada verificado em aparelho nem com pedido real.

**Atualização (app):** as telas e os tickets já usam `utils/numeroPedido.ts` (numero_pedido_exibicao → numero_comanda → 8 últimos do id). Typecheck limpo. Não foi verificado com login, pedido real nem impressora. Produção ainda sem o número no backend (o app aponta para produção).
