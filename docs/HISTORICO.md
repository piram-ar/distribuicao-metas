# Histórico do projeto

Registro das versões e das decisões tomadas, com o motivo. A memória técnica para quem for alterar o código
está no [CLAUDE.md](../CLAUDE.md).

## v2.5.0 — 11/12/2026 · Colar do Excel na Mesa

Pedido do usuário: o planejador monta os 12 meses de um grupo (ou vários grupos) no Excel e quer colar tudo na Mesa
de uma vez.

- Colar várias células num mês da Mesa preenche a grade a partir dele, como no Excel: colunas = meses seguintes,
  linhas = grupos seguintes visíveis (sem as linhas de subtotal do gerente). A leitura e o encaixe ficam em
  `public/js/colagem.js` (funções puras, com teste em `test/colagem.test.js`); a tela usa o mesmo `lerEntrada` da
  digitação.
- Decisões do usuário: aceitar bloco (vários grupos × meses); célula vazia vale zero; uma coluna da planilha desce pelos
  grupos (segue o formato do Excel); a meta anual continua aceitando só um valor.
- Lembrete pedido pelo usuário: antes de aplicar, um diálogo mostra a prévia (grupo, gerente, valor de cada mês e total
  do ano) e pede para conferir se os valores são do grupo certo e, num bloco, se a ordem das linhas e colunas da
  planilha bate com a da grade. Há também uma dica fixa acima da grade.
- Tudo ou nada: valor inválido (formato, casas decimais em produto por unidade, negativo onde o produto não aceita),
  trecho que passa de dezembro ou do último grupo, ou que cai num grupo que saiu do segmento não cola nada.
- Correção junto: antes, colar várias células num campo emendava os números (a leitura descarta espaços e
  tabulações): `100⇥200` virava 100200. Agora isso não acontece nem na meta anual, que recusa a colagem com um aviso.
- Nada muda no servidor, no banco ou na API: o salvar continua conferindo tudo.
- Testada pelo usuário no navegador, com colagens reais do Excel (linha, bloco, recusas e cancelamento).

## v2.4.2 — 10/12/2026 · Correção da migração do MySQL da v2.4

Ocorrência: ao aplicar a v2.4.1 em produção, o serviço não subiu: "Não foi possível abrir o banco de dados. MySQL (…):
Cannot add foreign key constraint".

Causa: a tabela nova da v2.4, `ciclo_pausas`, tinha a chave estrangeira `ano_ciclo → ciclos(ano)` com `ON DELETE
CASCADE` e, ao mesmo tempo, a coluna gerada `aberta_ano` (STORED) calculada a partir de `ano_ciclo`, que garante uma só
pausa aberta por ciclo. O MySQL 8 não aceita ação referencial (CASCADE, SET NULL) na coluna base de uma coluna gerada
STORED. O SQLite não tem essa regra, e a v2.4 não tinha rodado num MySQL (`npm run test:mysql`), como estava avisado.
O MySQL faz o `CREATE TABLE` por inteiro ou nada, e a versão do esquema só é gravada no fim: o banco ficou como estava.

Correção:
- `ciclo_pausas` no MySQL sem `ON DELETE CASCADE`, como as tabelas de vínculo com coluna `vigente_*`. A aplicação não
  exclui ciclos, então nada muda no uso; no SQLite a tabela continua igual.
- Teste novo (`test/esquema-mysql.test.js`) que confere no texto do esquema MySQL as regras de chave estrangeira com
  coluna gerada e com CHECK, sem precisar de um servidor MySQL.

## v2.4.1 — 09/12/2026 · Login de muita gente atrás do mesmo endereço IP

Ocorrência: num evento, todos na mesma rede (máquinas com IPs distintos) ficaram 15 minutos sem conseguir entrar,
inclusive com a senha certa, e quem estava no primeiro acesso não conseguia trocar a senha temporária.

Causa: além do bloqueio por conta (5 erros), havia um limite de **30 falhas por endereço IP em 15 minutos**, somando
todos os usuários, conferido **antes** da senha. O servidor não vê o IP de cada máquina, e sim o endereço pelo qual a
rede chega até ele (NAT, proxy corporativo ou o próprio Apache, se o `TRUST_PROXY` estiver desligado). Com muita gente
digitando a senha temporária pela primeira vez, 30 erros vieram rápido e o endereço ficou travado para todos, também
na tela de troca de senha. As sessões já abertas não foram encerradas pela trava; quem saiu, abriu outro navegador ou
estava na troca de senha ficou de fora.

Correção (proposta aprovada em 09/12/2026):
- Com a trava do endereço ligada, **a senha certa de um usuário ativo e não bloqueado sempre entra**; só quem erra
  recebe "muitas tentativas a partir desta rede". O bloqueio por conta continua protegendo cada usuário.
- Limite configurável `LOGIN_IP_MAX_FAILURES` (padrão **100**; 0 desliga) e `LOGIN_IP_ISENTOS` com as faixas da rede
  interna ou do proxy, que ficam fora da trava por IP.
- A troca de senha não olha mais o IP: a senha atual errada soma nas falhas da conta e, no bloqueio, a sessão termina.
- As tentativas já recusadas pela trava não somam de novo; um único `IP_BLOQUEADO` vai para a auditoria (e o log).
- Documentação: conferência do `TRUST_PROXY` e do `LOGIN_IP_ISENTOS` no checklist e o que fazer na hora (reiniciar o
  serviço zera o contador, que fica só na memória).

Sem mudança de banco.

## v2.4.0 — 08/12/2026 · Pausa do ciclo, validação do GRD opcional e Mesa sem o realizado de 12 meses

Pedido:
- Um botão **Pausar/Retomar ciclo** para parar a distribuição ou a janela de ajuste durante manutenções (metas,
  carteiras, gerentes), sem mexer nas datas; administradores e planejadores ajustam as datas e as pausas.
- A validação pelo GRD é opcional: a agência pode enviar ao GRD ou validar a distribuição na própria agência.
- Tirar da Mesa a coluna dos 12 meses ("Realizado 12m"), que é do motor e não ajuda na distribuição.

Proposta apresentada e aprovada com as sugestões (08/12/2026):
- Na pausa, **enviar, validar, devolver e reabrir também param**; **só o administrador** edita e movimenta o fluxo.
- A pausa **não prorroga as janelas sozinha**: ao retomar, o planejamento prorroga o fechamento se quiser.
- Pausam e retomam o **administrador e o planejador master** (`parametros.editar`, a mesma permissão das datas). As
  regras das datas da v2.3 continuam (a abertura de uma janela que já começou não muda; o fechamento não vai ao passado).
- Validação do GRD **opcional por ciclo**: "Exigir a validação do GRD neste ciclo" em Parâmetros, desligada por padrão.
- Permissão nova `mesa.validar_agencia` (planejador agência e administrador), só no rascunho e na própria agência; a
  `mesa.validar` não foi dada à agência porque ela também libera editar uma distribuição enviada.
- Reabrir uma agência validada continua com o planejamento, também quando a própria agência validou.
- A coluna sai só da tela: o valor continua calculado, gravado (`distribuicao_itens.realizado_12m`) e exportado.

Entregue:
- **Parâmetros → Calendário:** bloco "Pausa para manutenção" (Pausar com motivo, Retomar, histórico das pausas) e
  "Validação do GRD" (caixa por ciclo).
- **Mesa:** faixa de ciclo pausado com o motivo; grade e botões do fluxo desabilitados (menos para o administrador);
  botão **Validar na agência** ao lado de "Enviar para validação do GRD"; selo "Validada na agência" e etapa "Validação
  do GRD (opcional/dispensada)"; sem a coluna "Realizado 12m".
- **Painel:** indicador "Ciclo pausado" com o motivo; selo "Validada na agência".
- **Exportar para Power BI:** coluna `validado_pela` (AGENCIA ou GRD) em "Metas mensais por grupo" e base nova "Pausas do
  ciclo".
- Banco: tabela `ciclo_pausas` (uma pausa aberta por ciclo), `ciclos.validacao_grd_obrigatoria` e
  `fluxo_filial.validado_pela`; SQLite esquema 11, MySQL esquema 10. A migração marca as validações anteriores como do GRD.
- O MySQL não foi testado nesta versão (sem servidor na máquina): rodar `npm run test:mysql` antes de publicar.
- A Mesa e Parâmetros foram vistos a 1920 px nos dois temas; 390 e 820 px ficaram sem conferir (a janela do navegador de
  teste não redimensiona).

## v2.3.1 — 02/12/2026 · Meta da agência na Mesa

Pedido: na Mesa de distribuição, abaixo dos cartões de segmento × produto, um totalizador da meta da agência (soma dos
segmentos, por produto), numa linha sem cartão selecionável.

Entregue: linha "Meta da agência (soma dos segmentos)" no rodapé da matriz da Mesa, com a soma das metas da Matriz de
cada produto em todos os segmentos da agência, na unidade do produto.

## v2.3.0 — 02/12/2026 · Calendário do ciclo, Painel filtrado e exclusão de metas em massa

Pedido:
- Um calendário de abertura e fechamento da distribuição do ciclo (ex.: ciclo 2027 de 15/12/2026 a 15/01/2027) e
  janelas mensais de ajuste (ex.: do dia 20 ao penúltimo dia útil), para o mês em aberto e os seguintes, com datas
  futuras escolhidas.
- No Painel, os filtros da lista devem valer para os indicadores do topo.
- Em Metas da Matriz, seleção múltipla, exclusão em massa e pesquisa de valores.

A proposta foi aprovada por etapas (A: Painel; B: Metas; C: calendário). Decisões do usuário:
- **Sem cadastro de feriados nem de dias úteis:** só as datas de abertura e fechamento de cada janela; o time organiza.
- **Calendário único** para toda a cooperativa.
- **O administrador edita fora da janela; o planejador master prorroga.**
- **Enviar e validar continuam valendo** depois do fechamento da janela.
- **Ajuste numa agência validada volta para nova validação do GRD** (opção recomendada), com a versão anterior guardada.
- Faixa na Mesa, indicador no Painel, seção em Parâmetros e base na exportação (recomendações aceitas).

Entregue:
- **Parâmetros → Calendário do ciclo:** janela de distribuição e janelas mensais de ajuste (nova, editar/prorrogar,
  excluir a futura e "Gerar pela regra", com prévia das datas). Regras: a janela que já terminou só prorroga; a janela
  em curso não muda a abertura; as janelas de ajuste não se sobrepõem; só janela futura é excluída.
- **Mesa:** faixa com a janela aberta ou a próxima; fora das janelas, só consulta (menos o administrador); na janela de
  ajuste do mês M, os meses anteriores ficam bloqueados (no navegador e no servidor). Ajustar uma agência validada pede
  confirmação, guarda a versão anterior e a devolve ao rascunho (evento "Reaberta" com o motivo da janela). Regerar na
  janela refaz só de M em diante.
- **Painel:** indicador do calendário; indicadores do topo e de estrutura com os filtros de agência e GRD, sobre todas as
  agências do filtro (antes, "Combinações fechadas" contava só a página e a estrutura ignorava o filtro).
- **Metas da Matriz:** pesquisa (textos e valores), seleção múltipla e exclusão em massa com dupla confirmação.
- **Exportar para Power BI:** base "Calendário do ciclo".
- **Banco:** SQLite esquema 10, MySQL esquema 9: tabela `ciclo_janelas`, datas da distribuição em `ciclos` e a CHECK de
  `distribuicao_versoes.mes_inicio` de 2–12 para 1–12 (versão gravada numa janela de janeiro). Ciclo sem calendário
  continua com edição livre: a atualização não bloqueia nada.

Escolhas de implementação:
- O ajuste na janela registra o evento **REABRIR** com o motivo "Janela de ajuste de <mês>/<ano> …", em vez de um evento
  novo "AJUSTE": evita mudar a CHECK de `fluxo_eventos` nos dois bancos, e a repactuação já faz o mesmo.
- "Hoje" é a data local do servidor (o servidor de produção deve estar no fuso de Brasília).

## v2.2.0 — 28/11/2026 · Trava de alçada por produto

Pedido: remover a trava de percentual máximo de movimentação; como alternativa, marcar no cadastro os produtos que a
respeitam.

Decisões do usuário:
- **Na atualização, todos os produtos continuam com a trava** (opção recomendada): nada muda no dia; o planejamento
  desmarca os produtos que devem ficar livres.
- **Um percentual por produto** (no lugar do percentual único do ciclo).

Entregue:
- **Cadastro do produto:** "Respeita a trava de alçada" (padrão sim) e "Trava de alçada (%)" (padrão 15%). Na
  importação, `respeita_alcada` (SIM/NAO) e `percentual_alcada` (ex.: 15 ou 12,5). Para isso nasceu o tipo de campo
  `percentual`, guardado em pontos-base como os demais percentuais.
- **Mesa:** a trava vem do produto. No produto sem trava o ajuste é livre: nada fica vermelho, o salvar não bloqueia,
  e o grupo não gera pendência de alçada. O cabeçalho e o painel de conciliação dizem qual trava vale ("±15% por grupo"
  ou "Livre").
- **Parâmetros do ciclo:** o campo da trava saiu e foi trocado por um texto que aponta para o cadastro de produtos. O
  Painel deixou de mostrar a trava no indicador de pesos.
- **Banco:** SQLite esquema 9, MySQL esquema 8. A migração dá a todos os produtos a trava, com o percentual do ciclo
  mais recente, e registra na auditoria (`MIGRACAO` 2.2.0) o percentual de cada ciclo.
  `ciclos.percentual_max_variacao_gn_bp` ficou no banco sem uso, para uma volta à v2.1.x (`metas-atualizar --voltar`)
  funcionar no SQLite; no MySQL a v2.1.x recusa o esquema mais novo.

Achado no navegador e corrigido:
- Sem a trava, o "Redistribuir diferença" deixava grupos negativos num produto que não aceita negativos. No teste, o
  saldo de um grupo editado para o dobro foi todo para o outro grupo, que ficou em −R$ 9,8 milhões. A alçada (até
  ±100%) evitava isso por acaso.
- Agora o `redistribuir` recebe `{ negativos: aceitaNegativo(produto) }`: o piso de cada grupo é zero, e o que não
  couber fica como saldo, com aviso.
- O formulário de cadastro estica a caixa ao lado de um campo com texto de ajuda (`.campo` sem `align-content`).
  Corrigido para todos os formulários.

Comportamento a saber: mudar a trava de um produto vale na hora para as distribuições já gravadas. Ao ligar a trava
de novo, ou ao reduzir o percentual, os grupos que ficaram fora dela passam a aparecer como pendência.

## v2.1.1 — 24/11/2026 · Correção da tela de Cadastros em produção

Relato: com a v2.1.0 em produção, a tela de Cadastros falhava com "can't access lexical declaration 'referenciados'
before initialization" e, às vezes, "can't access property 'classList', el is null". Não acontecia no ambiente local.

Causas e correções:
- **`referenciados` antes da inicialização:**
  - `telaCadastros` chamava `await carregar()` no meio do corpo, antes das constantes `codigoRef`, `textoBusca` e
    `referenciados`.
  - No local a tela abria na aba Estrutura, que não as usa. Em produção abria direto numa aba de cadastro (aba
    lembrada ou link `?e=`).
  - A chamada foi para o fim da função.
  - O `test/interface.test.js` confere esse padrão em todas as telas.
- **`el is null`:**
  - Era uma corrida entre telas. O Painel (tela inicial) espera o `/api/painel`, lento com o MySQL na rede.
  - Quem trocava para Cadastros antes da resposta fazia o Painel terminar procurando os filtros na tela nova
    (`multiSelecao(null)`).
  - O `catch` do roteador ainda trocava a tela de Cadastros por "Não foi possível abrir a tela".
  - Agora cada abertura de tela ganha um contêiner próprio (`renderizar` em `public/js/main.js`). A tela que termina
    depois de o usuário sair dela mexe só no seu contêiner, já fora da página, e o erro dela é ignorado.
  - Reproduzido no navegador atrasando o `/api/painel` em 2 s: falha com a v2.1.0 e funciona com a correção.
- **CSP (`script-src 'self'`):** conferida a pedido do usuário. A correção não acrescenta script nem estilo
  inline, e nenhuma das 8 telas gerou violação de CSP no navegador. O SheetJS não usa `eval` nem `new Function`.

## v2.1.0 — 20/11/2026 · Ajustes de cadastro, importação e Painel

Pedido (8 ajustes finos):
1. Importar com célula em branco não limpava o registro existente.
2. A carteira principal não precisa ser obrigatória.
3. A validação de arquivos grandes demorava a ponto de estourar o tempo.
4. Cadastros precisam de seleção para ações em lote (inativar/ativar, excluir), com dupla confirmação por texto aleatório.
5. O Painel fica lento com todas as agências: paginar.
6. Alguns segmentos são obrigatórios nas agências e outros só administrativos.
7. Filtros de agência e GRD (multisseleção) no Painel.
8. Cadastro sequencial na narrativa: agências possuem segmentos, que possuem grupos, que possuem carteiras; GRDs gerem
   agências; gerente, assistente e promotor gerem grupos.

Entregue:
- **Importação de cadastros:**
  - Confirmado o problema: a célula vazia era ignorada de propósito ("mantém o valor atual").
  - Agora a célula vazia apaga o valor. A coluna fora do arquivo continua mantendo o valor.
  - Obrigatório e status vazios ficam como estão, com aviso.
  - Caixa de seleção vazia volta a "não".
  - Referência vazia (ex.: GRD) encerra o vínculo no histórico.
- **Desempenho da importação:**
  - Cada tabela referenciada é lida uma vez por carga.
  - Os registros atuais também são lidos uma vez.
  - Linha igual ao registro atual não é gravada (mostrada como "sem alteração").
  - Vínculo que não mudou não é regravado.
  - Resultado com 5.000 carteiras (SQLite em memória):

    | Etapa | Antes | Depois |
    |---|---|---|
    | Validação | 6,9 s | 0,9 s |
    | Gravação | 9,5 s | 0,7 s |
    | Revalidação do mesmo arquivo | 10 s | 0,03 s |

  - No MySQL o ganho é maior, porque cada consulta evitada era uma ida à rede.
  - As cargas de metas, histórico e posição já validavam em memória e não mudaram.
- **Carteira principal opcional:**
  - No máximo uma, sempre entre as carteiras do grupo.
  - A que sai do grupo deixa de ser principal, sem bloquear a troca.
  - O formulário ganhou a opção "Nenhuma".
  - O indicador "Grupos sem carteira principal" saiu do Painel.
- **Ações em lote:**
  - Caixas de seleção nas listas de cadastro para ativar, inativar (ou desligar/readmitir, com data) e excluir.
  - Dupla confirmação: resumo e digitação de um código aleatório de 6 caracteres.
  - Cada registro é processado em separado; os que têm vínculo ficam selecionados, com o motivo.
- **Painel:**
  - Paginação de 10, 20 ou 50 agências; o servidor calcula só as da página.
  - Filtros de agência e GRD (multisseleção, com "Sem GRD").
  - Filtros e tamanho da página guardados no navegador.
  - Os totais de validadas e enviadas valem para todo o filtro; "combinações fechadas" vale para a página.
- **Segmentos:**
  - A agência declara os segmentos atendidos, no lugar de "agência segmentada".
  - Cada segmento atendido exige ao menos um grupo ativo com carteira ativa.
  - Novo **segmento administrativo**: não é atendido nem exigido; grupos e carteiras podem usá-lo em qualquer agência.
  - O grupo só nasce num segmento atendido pela agência ou administrativo.
  - Um segmento só sai da agência sem grupo ativo nele.
  - Na importação de agências, coluna `codigos_segmentos` (códigos separados por vírgula).
  - Na importação de metas, aviso quando a agência não atende o segmento.
- **Aba Estrutura** (primeira aba de Cadastros):
  - Árvore da agência: GRD, segmentos atendidos, grupos com os responsáveis e carteiras, com a principal marcada.
  - Avisos de segmento sem grupo e de carteiras sem grupo.
  - "Novo grupo" e "Nova carteira" abrem o formulário já ligado ao nível de cima.
- **Migração** (SQLite 7 → 8, MySQL 6 → 7):
  - A agência não segmentada passa a atender todos os segmentos; a segmentada, os que já tinham grupo ativo nela.
  - `filiais.segmentada` sai; entra `segmentos.administrativo`.
  - Tudo é registrado na auditoria.
- **Dados de exemplo:** as duas agências atendem PF Varejo, PJ Micro e Agro, e há um segmento "ADM" administrativo.

Decisões (do usuário, 20/11/2026):
- O modelo é vínculo agência → segmentos mais o tipo "administrativo" no segmento, em vez de só uma marcação de
  "obrigatório" no segmento.
- O grupo fica restrito aos segmentos da agência, o que desfaz em parte a decisão de 04/11/2026. A carteira continua
  podendo estar em grupo de outro segmento.
- O cadastro sequencial é uma aba "Estrutura" em árvore, e não um assistente passo a passo. As abas de cada cadastro
  continuam para busca, edição em lote e importação.
- A agência nova vem com todos os segmentos de negócio marcados no formulário; pela API ou importação, sem a coluna,
  nasce sem segmentos.
- A escolha de principal no formulário do grupo (inclusive "Nenhuma") prevalece sobre a regra "primeira carteira de
  grupo vazio vira principal", que segue valendo quando a carteira entra pelo cadastro dela.

Pendente:
- Rodar `npm run test:mysql`.
- Conferir a aba Estrutura e o Painel a 390 e 820 px: o navegador de teste não redimensionou a janela.

## v2.0.0 — 12/11/2026 · Posição da carteira por produto

Pedido: deixar de usar o cadastro da carteira (associados ativos e potencial financeiro) no cálculo e medir o tamanho
do grupo por produto, a partir de uma posição importada produto a produto, mantendo associados e inadimplência como
ajustes.

Entregue:
- **Posição por produto:** layout `data_base | codigo_carteira | codigo_produto | saldo` (sem segmento: a carteira já o
  define). Para cada produto vale a data-base mais recente importada dele. Saldo negativo é aceito e conta como zero.
- **Cálculo:** P = (participação no saldo do produto × peso_saldo + participação em associados × peso_associados) ×
  (1 − inadimplência), normalizado. Associados = produto 1; inadimplência do grupo = produto 15 ÷ produto 22,
  calculada pela ferramenta. Produto sem posição (fluxo) vai só pelos associados; carteira sem posição do produto
  entra com saldo zero e continua contando pelos associados.
- **Parâmetro do ciclo:** peso associados × saldo (padrão 50/50), num segundo slider em Parâmetros, abaixo de
  "Tamanho do grupo". Aparece no Painel e na memória de cálculo da Mesa, que ganhou as colunas Saldo, Associados e
  Inadimplência.
- **Produtos de referência:** 1 Associados (recebe meta e distribui a própria meta), 15 Saldo Inadimplência e 22 Saldo
  Crédito Total. Criados pela migração e pelo seed; não mudam de código, não inativam nem saem.
- **Produto extra:** marcação no cadastro. Não recebe meta e não aparece na Mesa; só entra na posição.
- **Cadastro da carteira** sem associados ativos e potencial financeiro (formulário, importação e modelos).
- **Painel:** indicador de carteiras sem posição de associados (aviso, não bloqueia o envio).
- **Dados de exemplo:** posição por produto em 30/09/2026 (associados, inadimplência, crédito total e RDC), histórico
  mensal de entrada de associados e meta do produto 1 nos ciclos 2026 e 2027.
- **Migração** (SQLite 6 → 7, MySQL 5 → 6): remove as duas colunas da carteira, apaga as posições antigas (sem
  correspondência no formato novo), cria as colunas novas e os produtos 1, 15 e 22, e registra tudo na auditoria.

Decisões:
- O cálculo identifica associados, inadimplência e crédito total pelo **código do produto** (1, 15, 22), não por uma
  classificação; a classificação ("produto extra") só decide se o produto vai para a Mesa.
- Posições antigas são descartadas, não convertidas: exige uma carga nova da posição por produto.
- Se o 15 ou o 22 já tiverem meta ou distribuição, a migração não os marca como extras e registra o conflito.
- Data-base por produto, no banco todo: um arquivo novo de um produto que não traga alguma carteira deixa essa
  carteira com saldo zero naquele produto.
- Mudança destrutiva ou com dados incompatíveis: a migração ajusta as tabelas sozinha e o seed já traz os dados no
  formato novo; não há documento de deploy à parte.
- A cópia SQLite → MySQL apaga os produtos 1, 15 e 22 que a criação do esquema pôs no MySQL vazio, para trazê-los da
  origem com os ids dela.
- Não rodou num MySQL (`npm run test:mysql` pendente, como nas versões 1.7 a 1.9).

## v1.9.1 — 07/11/2026 · Revisão de código, segurança, leveza e visual responsivo

Pedido: revisar o código para deixá-lo limpo e documentado, testar a segurança, deixar a ferramenta o mais leve
possível e, com o material da marca já embarcado, tornar a interface mais atraente e responsiva.

Entregue:
- **Segurança:** a CSP deixou de aceitar estilo inline (`style-src 'self'`; a barra de progresso do Painel recebe a
  largura pelo DOM) e imagem `data:`. Cabeçalhos novos: `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`
  e `Permissions-Policy`. Erro inesperado da API ou do login não mostra mais a mensagem interna (SQL, caminho): ela
  fica no log e o navegador recebe uma mensagem genérica. Endereço malformado (`%E0%A4%A`) responde 400 em vez de 500.
  Formulário de login vindo de outro site (cabeçalho `Origin` diferente) é recusado (login CSRF). Formulário de login
  grande demais encerra a conexão e rejeita a leitura, em vez de deixar a requisição pendurada.
- **Testes de segurança** (`test/seguranca.test.js`, com o servidor real): cabeçalhos em páginas, arquivos, API e
  login; ausência de script, estilo e evento inline; travessia de pasta (`..%2f`, `%2e%2e`, `%5c`, byte nulo); sessão
  inválida, falta do cabeçalho anti-CSRF, JSON e parâmetros inválidos; login de outra origem; atributos do cookie.
  `npm audit` sem vulnerabilidades.
- **Leveza:** os arquivos estáticos (`src/estatico.js`) têm ETag e resposta 304, e os textos e as fontes vão
  comprimidos com Brotli ou gzip (feito uma vez por arquivo e guardado em memória). Medido com Brotli: o CSS cai de 50
  KB para 10 KB, a Mesa (`mesa.js`) de 42 KB para 11 KB, a planilha SheetJS (carregada só na importação e
  exportação) de 1 MB para 225 KB, as fontes TTF para cerca de 40% e as OTF para 51–58%. Antes, tudo fora de `/marca/` era baixado de novo a cada abertura.
- **Visual e responsivo:** menu lateral vira gaveta com barra superior até 1024 px; indicadores em 4 colunas ou 2 × 2,
  sem sobrar um sozinho (consulta de contêiner); celular com diálogos encostados embaixo, conciliação da Mesa em duas
  colunas e sem ficar fixa, tabelas sem quebra de linha (rolam de lado) e rodapé curto; alvos de 40 px em tela de
  toque; monitores a partir de 1800 px com texto maior. Acabamento com os elementos da marca: traço verde inclinado a
  8° sob o título da tela, faixa inclinada no topo dos indicadores e no pé do menu, ícones em quadrado suave,
  sombras e transições curtas (desligadas com "reduzir movimento"), título da aba com o nome da tela e estilo de
  impressão.
- **Limpeza:** função sem uso removida (`lerTabelasSqlite`); cabeçalho explicativo nos módulos que não tinham; os
  testes que sobem o servidor compartilham `test/servidor-apoio.js`.

Decisões:
- Fontes continuam em TTF/OTF: converter para WOFF2 mexeria em fontes licenciadas (Calibri, Monitor Con Pro). A
  compressão na transferência dá quase o mesmo ganho sem alterar os arquivos.
- O ícone do botão "Menu" são três traços em CSS, não um ícone de biblioteca (o manual não tem esse ícone).
- Conferido no navegador (Chrome) a 390, 768, 820, 1024, 1366 e 1920 px, nos temas claro e escuro.

## v1.9.0 — 04/11/2026 · Segmento como qualificador e agência segmentada

Pedido: carteira e grupo, e grupo e gerente, não precisam ser do mesmo segmento, porque há desvios conforme o tipo de
relacionamento com os associados. O segmento é só uma qualificadora e não restringe cadastros nem vínculos. Pedido
seguinte: toda agência precisa de ao menos um grupo de cada segmento, exceto a agência segmentada, marcada numa caixa
no cadastro da agência, que atende parte dos segmentos sem vinculação obrigatória.

Entregue:
- Saíram as regras "carteira e grupo no mesmo segmento" do cadastro da carteira, da seleção no grupo e da mudança de
  segmento do grupo. Grupo × responsável já não tinha regra de segmento.
- O formulário do grupo lista as carteiras ativas da agência, de todos os segmentos, com o segmento de cada uma; o
  campo de grupo no cadastro da carteira lista todos os grupos da agência.
- Caixa **Agência segmentada** (`filiais.segmentada`; esquema SQLite 6 e MySQL 5). Sem ela, faltar grupo ativo com
  carteira ativa num segmento ativo é pendência que impede enviar e validar, com indicador novo no Painel.

Decisões:
- A distribuição não mudou: a meta de um segmento vai para os grupos **daquele segmento**, com todas as carteiras
  deles, de qualquer segmento. Assim, o histórico de uma carteira PJ num grupo PF pesa na meta PF do grupo.
- A obrigatoriedade é pendência, não bloqueio de cadastro: a agência é cadastrada antes dos grupos. Fica no envio e
  na validação, onde já se cobra o restante da distribuição.
- Só conta grupo ativo com carteira ativa (confirmado pelo usuário): é a mesma condição para receber meta.
- A agência segmentada não declara quais segmentos atende. Agências existentes entram como não segmentadas.
- A importação de posição continua conferindo se o `codigo_segmento` do arquivo é o da carteira no cadastro: é
  validação do arquivo, não vínculo entre cadastros.

## Depois da v1.8.0 — sem release própria (incluída na v1.9.0) · Pipeline de deploy no GitLab

Pedido: o projeto vai do GitHub para o GitLab interno, e um push na `main` deve gerar o pacote Linux (com os testes)
e instalá-lo em produção. Runner em Rocky Linux (executor shell, fora do servidor de produção; o primeiro plano era um runner Windows);
caminhos e acessos em variáveis de CI/CD; o servidor já tem
Apache, systemd e o resto ajustados à mão, e o deploy não deve mexer nisso.

Entregue:
- `.gitlab-ci.yml`: testes nos outros branches; na `main`, pacote (artefato de 30 dias) e deploy, um por vez.
- `publicar.mjs` roda sem terminal: `--sem-pacote`, chave e known_hosts por arquivo (variáveis File),
  `BatchMode`, `sudo -n` e as opções do servidor vindas de variáveis.
- `metas-atualizar --so-aplicacao`, com `--prefixo`, `--servico`, `--env` e `--saude`: troca só a pasta da aplicação
  e reinicia o serviço, com backup do SQLite, volta automática e reenvio da mesma versão.
- Guia em docs/DEPLOY-LINUX.md, 8.4.

Decisões:
- Deploy por SSH a partir do runner (o mesmo caminho do `npm run deploy`), em vez de o servidor baixar o pacote: o
  runner já alcança o servidor, e não é preciso registro de pacotes nem credencial no servidor.
- Modo só aplicação como padrão da pipeline, para não sobrescrever o que foi ajustado no servidor; o modo completo
  (instalar.sh) continua para instalação nova e para o `npm run deploy`.
- Known_hosts obrigatório fora de terminal: sem ele, a primeira conexão aceitaria qualquer servidor.
- MySQL: a confirmação do backup vira a variável `DEPLOY_BACKUP_CONFIRMADO`; sem ela, o deploy para antes de mudar
  qualquer coisa.
- Não testado num Linux real (o WSL desta máquina não sobe): `bash -n`, revisão e um ensaio do `publicar.mjs` com
  `ssh`/`scp` simulados.

## v1.8.0 — 02/11/2026 · Repactuação no meio do ciclo e ciclo 2026 simulado

**Pedido:** simular trocas de gerentes no meio do ano do ciclo e permitir incluir carteiras e grupos ao longo do
ano, repactuando as metas do segmento do mês da inclusão em diante. Respostas do usuário: "ciclo simulado" são
dados de exemplo; meses anteriores congelados e saldo repartido entre todos os grupos atuais; troca só de gerente
não repactua (a meta segue o grupo); entregar como v1.8.0 (a v1.7.0 publicada fica como está).

Entregue:
- Botão **Repactuar a partir de…** na Mesa (administrador e planejador master): escolhe o mês e o motivo. Os meses
  anteriores ficam pactuados (não editáveis, nem pela Mesa nem pela API); o saldo da meta anual vai de lá até
  dezembro para os grupos atuais do segmento, pelo mesmo motor e com a sazonalidade desses meses. Grupo que saiu do
  segmento mantém os pactuados e fica zerado dali em diante.
- Cada repactuação é uma versão: a anterior fica guardada (`distribuicao_versoes`), a Mesa mostra a lista e a
  exportação ganhou a base **Repactuações de metas no ciclo**. A agência volta para o rascunho e passa de novo por
  envio e validação (evento "Reaberta" com o motivo).
- Trocar gerente, assistente ou promotor não desatualiza mais a sugestão. A Mesa mostra os responsáveis atuais, e a
  base de metas mensais atribui cada mês a quem respondia pelo grupo no fim do mês (como o realizado), com as
  colunas `versao`, `repactuada_desde_mes` e `periodo` (PACTUADO/VIGENTE).
- Dados de exemplo com o **ciclo 2026 em andamento**: validado em janeiro; em 01/04 a gerente Fernanda Lima é
  contratada e assume Empresas Vale Norte; em 01/07 o novo grupo Varejo Vale Digital recebe a carteira C0102-02 e
  PF Varejo da 0102 é repactuado a partir de julho.
- Esquemas: SQLite 5 e MySQL 4, com migração automática (distribuições existentes ficam como versão 1, desde janeiro).

Decisões:
- Repactuar é do planejamento (mesmo perfil que reabre a agência), porque muda o que o GRD já validou; a agência e o
  GRD ajustam depois, no rascunho, só os meses a partir da repactuação.
- Nos meses pactuados, a sugestão passa a ser igual ao valor pactuado: a alçada compara o ajuste com a sugestão
  refeita, sem penalizar o que já tinha sido acertado.
- O ciclo simulado fica em 2026 (ano corrente dos dados de exemplo), porque o histórico de vínculos não aceita
  datas futuras; o ciclo 2027 continua como o ciclo em planejamento.

## v1.7.0 — 30/10/2026 · Assistentes e promotores de negócios; produtos com valores negativos

**Pedidos:**
1. Cadastrar assistentes de negócios e promotores de negócios, que também respondem por grupos de carteira. Um
   grupo pode ter ao mesmo tempo um gerente, um assistente e um promotor, e cada pessoa pode ter vários grupos.
   Cadastros em abas separadas.
2. Indicadores de Fluxo/Produção podem aceitar número negativo, definido por uma caixa no cadastro do produto
   ("Aceita números negativos").

Entregue:
- Abas **Assistentes de Negócio** e **Promotores de Negócio** em Cadastros, com os mesmos campos e movimentos do
  gerente: agência, segmento principal, admissão, desligamento e readmissão com data, histórico e importação.
- No grupo de carteira, campos **Assistente de negócios** e **Promotor de negócios** ao lado do gerente, todos
  opcionais e só da agência do grupo. Cada troca entra no histórico com a data do movimento, e quem ainda
  responde por grupo não pode ser desligado.
- Mesa: assistente e promotor aparecem embaixo do nome do grupo, com filtros por assistente e por promotor. A
  troca de assistente ou promotor não altera a meta do grupo nem desatualiza a sugestão (os ajustes continuam
  valendo); a Mesa já mostra os atuais. Só a troca de gerente desatualiza, como antes.
- Exportar para Power BI: quatro bases de histórico para cada papel novo. As bases de realizado e de metas
  ganharam as colunas `matricula_assistente`, `assistente`, `matricula_promotor` e `promotor`.
- Produto com a caixa **Aceita números negativos**. Com ela marcada, um produto de Fluxo/Produção aceita meta e
  valores mensais negativos, na importação e na Mesa. Estoque/Saldo continua aceitando sempre. Sem a caixa, a Mesa
  passa a recusar mês negativo em Fluxo/Produção, coerente com a meta. A caixa não pode ser desmarcada enquanto
  houver meta ou distribuição negativa gravada.
- Esquemas: SQLite versão 4 e MySQL versão 3, com migração automática. Os grupos e produtos existentes ficam sem
  assistente, sem promotor e sem aceitar negativos.

Decisões:
- Um papel por coluna no grupo (`gerente_id`, `assistente_id`, `promotor_id`), e não uma tabela de equipe. Isso
  garante o limite de um por papel e reaproveita o histórico com vigência de cada vínculo. Os três papéis saem da
  lista `PAPEIS` (`src/entidades.js`), sem código copiado.
- Assistente e promotor não desatualizam a sugestão (correção pedida pelo usuário: a troca deles não altera a meta
  do grupo). A sugestão ainda grava os da geração como registro; a Mesa e a base `metas_grupo_mes` usam os atuais.
- O indicador do Painel continua sendo "grupos sem gerente": assistente e promotor são opcionais.

## v1.6.1 — sem release própria (incluída na v1.7.0) · Publicação em subpasta e deploy em um comando

**Pedido:** a produção subiu, mas o nome é compartilhado com outros sistemas: a aplicação precisa rodar em uma
subpasta (ex.: `https://metas.cooperativa.com.br/metas`), e não na raiz.

Entregue:
- O `PUBLIC_URL` pode terminar numa subpasta. A aplicação responde só dentro dela: `/metas` redireciona para
  `/metas/` e o resto do nome devolve 404. Login, redirecionamentos, cookies (restritos à subpasta) e o retorno do
  Entra ID levam o prefixo. Na raiz, nada muda.
- Front-end com endereços relativos (HTML, CSS e imports) e chamadas à API por `endereco()` (`public/js/api.js`),
  que descobre a raiz pelo endereço do próprio módulo. Assim, o mesmo código funciona na raiz e na subpasta.
- Novo modelo do Apache `deploy/apache/distribuicao-metas-subpasta.inc`, incluído no `VirtualHost` que já existe.
  O `instalar.sh` confere a saúde dentro da subpasta.
- Cookie com o mesmo nome em dois caminhos (por exemplo, um antigo com `Path=/`): passa a valer o de caminho mais
  específico, que o navegador envia primeiro. Antes valia o último, e o login voltava sempre para a tela de entrada.

- **Deploy mais rápido** (pedido seguinte): o processo manual era pull do GitHub, envio ao GitLab interno,
  build, cópia ao servidor, extração e `instalar.sh`. Agora são dois comandos: `git push` (com
  `npm run gitlab -- <url>`, um push vai ao GitHub e ao GitLab) e `npm run deploy` (testes, pacote, envio por SSH e
  `metas-atualizar` no servidor). O `metas-atualizar` volta sozinho para a versão anterior se a nova não subir, e
  `--voltar` faz a volta manual.
- `instalar.sh --url` passa a aceitar endereço com subpasta.

Decisões:
- Deploy: SSH a partir da máquina que gera o pacote, que já tem acesso ao servidor. Fica para depois a pipeline
  no GitLab, que gera o pacote na tag, com o servidor baixando do repositório de pacotes por HTTPS. O
  `metas-atualizar` serve aos dois caminhos.
- O Apache repassa o caminho **inteiro** (`ProxyPass /metas/ http://127.0.0.1:3000/metas/`). Com isso, o Node vê o
  mesmo endereço que o navegador, e a subpasta vem só do `PUBLIC_URL`. Não há variável nova nem cabeçalho de proxy
  para reescrever.

## v1.6.0 — 27/10/2026 · Carteira principal, indicadores de estrutura e movimentos de pessoas

**Pedidos:**
1. No cadastro do grupo de carteira, marcar uma das carteiras selecionadas como a "principal": marcação única e
   **obrigatória**.
2. No Painel do ciclo, indicadores de carteiras sem grupo e de grupos sem gerente.
3. Registrar, com a data do movimento: gerente que muda de agência ou de segmento, é desligado ou é contratado e
   assume carteiras existentes (grupo novo, carteiras de um grupo divididas em dois); GRD contratado ou desligado;
   agência que muda de GRD.

Entregue:
- Opção **Principal** ao lado de cada carteira no formulário do grupo: só nas carteiras marcadas, a primeira marcada
  já vem como principal, e o grupo com carteiras não salva sem ela. Coluna **Carteira principal** na lista de grupos
  e na importação (`codigo_carteira_principal`).
- A principal não sai do grupo enquanto ele tiver outras carteiras: é preciso indicar outra antes. Quando um grupo
  novo leva todas as carteiras de outro (inclusive a principal), o antigo fica vazio e sem principal. A primeira
  carteira de um grupo vazio vira a principal dele.
- Painel: **Carteiras sem grupo**, **Grupos sem gerente** e **Grupos sem carteira principal** (para os grupos criados
  antes desta versão), cada um com a lista e o atalho para o cadastro, no escopo de agências do usuário.
- Histórico com data do gerente de negócios (agência, segmento principal, admissão/desligamento) e do GRD
  (admissão/desligamento). Os botões viraram **Desligar** e **Readmitir** e pedem a data. O cadastro tem o campo
  **Data do movimento**, que vale para trocas de vínculo e para a admissão. O histórico aparece no botão
  "Histórico" e em quatro bases novas de **Exportar para Power BI**.
- Já existiam com histórico: carteira → grupo, grupo → gerente e agência → GRD.

Decisões:
| Decisão | Motivo |
|---|---|
| Coluna `grupos_carteira.carteira_principal_id`, e não uma marca em `carteiras` | Uma coluna no grupo garante a unicidade sem índice parcial (que o MySQL não tem) |
| Principal obrigatória só em grupo com carteiras; grupos antigos sem principal ficam no indicador | Não há como escolher a principal dos grupos existentes automaticamente; o formulário exige a escolha na próxima edição |
| Bloquear a saída da principal em vez de escolher outra sozinho | A escolha da principal é decisão do planejamento |
| Data do movimento com dia (não só ano/mês) | Mesmo padrão dos vínculos existentes; a exportação e a atribuição do realizado trabalham por mês (último dia do mês) |
| Desligamento como histórico de situação (ATIVO/INATIVO) | Permite readmissão e mostra o período desligado |
| Histórico do próprio gerente/GRD sai junto na exclusão | Cadastro feito por engano continua podendo ser excluído; quem conduziu grupos ou agências segue bloqueado |
| Registros existentes recebem o histórico inicial desde 01/01/2000 | Data de início desconhecida, como na migração da v1.2 |
| Esquemas: SQLite versão 3, MySQL versão 2 | Tabelas novas, coluna e chave estrangeira com passos idempotentes; no MySQL a FK da principal vem depois porque `grupos_carteira` é criada antes de `carteiras` |

## v1.5.1 — 27/10/2026 · Interruptor de modo claro/escuro

**Pedido:** uma forma de alternar entre o modo escuro e o claro.

Entregue:
- Interruptor **Modo escuro** no menu lateral e no canto das telas de login e de troca de senha. Ele alterna a
  partir do tema que está na tela, guarda a escolha no navegador e vale também para as outras abas.
- O link "Seguir o padrão do sistema" aparece quando há escolha manual e volta a acompanhar o sistema operacional.
- O seletor de três opções (claro, escuro, sistema) saiu. A lógica ficou em `public/js/tema.js`, compartilhado
  pelo sistema e pelas páginas de login.

## v1.5.0 — 27/10/2026 · Identidade visual Sicredi

**Pedido:** aplicar no front-end a identidade visual do manual da Sicredi (ícones, fontes e cores), com Exo 2 em
títulos e subtítulos, Nunito em textos corridos, listas e tabelas, Calibri em scripts, comandos e conteúdos técnicos
e Monitor Con Pro em rodapé, textos de classificação e textos legais.

Entregue:
- Paleta do manual nos temas claro e escuro: Verde Sicredi Digital como cor da marca, verde escuro para textos e
  botões, neutros e fundos de produtos digitais.
- As quatro famílias tipográficas, servidas pela própria aplicação (funciona sem internet). A Calibri usa a
  instalada no computador quando existir.
- Ícones do manual no menu, nos indicadores do Painel, nas mensagens e nos estados vazios; o ícone de metas é a
  marca da lateral e o favicon.
- Rodapé com a classificação da informação ("Uso interno") e a versão; tela de login com a faixa verde na
  inclinação de 8° da marca e aviso legal.
- Os arquivos da marca foram para o git e para a Release. O repositório ficou privado por algumas horas e voltou a
  público a pedido do usuário; o guia de deploy explica o download com token para quando ele for privado.

Decisões:
| Decisão | Motivo |
|---|---|
| Arquivos da marca no git e na Release, com o repositório público | Decisão explícita do usuário, ciente de que Calibri e Monitor Con Pro são licenciadas e de que os ícones são material de marca Sicredi |
| Botões e textos em verde escuro; Verde Sicredi em elementos gráficos | Branco sobre #3FA110 tem contraste de cerca de 3:1, abaixo do mínimo de legibilidade (4,5:1) para texto comum |
| Ícones PNG como máscara CSS | Os PNG de 24px do manual (100×100) ficam nítidos e herdam a cor do texto, inclusive no tema escuro, sem duplicar arquivos |
| Logotipo não incluído | O manual não traz o arquivo e proíbe redesenhar a marca |

## v1.4.0 — 27/10/2026 · MySQL em produção

**Pedido:** usar MySQL em produção, num servidor separado já existente, com as credenciais em variáveis de
ambiente; a aplicação deve criar as tabelas e as configurações iniciais sozinha. Em desenvolvimento, manter o
SQLite. O servidor é MySQL 8.0.46 (Linux x86_64) e o DBA cria o schema vazio.

Entregue:
- Camada de banco com a mesma interface para SQLite e MySQL (`src/db.js`). Todo o acesso ao banco passou a ser
  assíncrono, em todos os módulos e testes.
- MySQL:
  - variáveis `DB_CLIENT`, `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` ou `DB_PASSWORD_FILE`;
  - TLS com `DB_SSL`, `DB_SSL_CA` e `DB_SSL_VERIFY` (`true`, `ca` ou `false`);
  - pool com `DB_POOL_SIZE`;
  - criação das tabelas na subida, com versão do esquema (`metas_esquema`) e bloqueio contra duas instâncias;
  - mensagens claras para os erros de conexão, permissão e TLS.
- `metas-admin importar-sqlite`: copia um banco SQLite (desenvolvimento ou instalação Windows) para o MySQL vazio,
  preservando os ids, numa transação.
- Cargas gravadas em lotes e geração da sugestão com consultas agrupadas (menos idas à rede).
- Unicidade sem distinguir maiúsculas e limite de tamanho de texto conferidos pela aplicação, iguais nos dois
  bancos.
- Pacote com o driver embutido; instalador ciente do MySQL; guia `docs/MYSQL.md` para o DBA.
- Testes: 34, rodando nos dois bancos (`npm test` e `npm run test:mysql`), validados num MySQL 8.0.46.

Decisões:
| Decisão | Motivo |
|---|---|
| Dependência `mysql2` (a primeira do projeto), embutida no pacote | Autorizada pelo usuário; o servidor continua sem `npm install` nem internet |
| SQLite em desenvolvimento e testes; mesma suíte também no MySQL | Pedido do usuário; testes rápidos sem servidor e a garantia de que os dois se comportam igual |
| Acesso assíncrono em vez de uma ponte síncrona para o MySQL | Uma ponte bloquearia o servidor a cada consulta; com o pool, as requisições não esperam umas às outras |
| Datas e instantes como texto ISO também no MySQL | O código compara e ordena datas como texto; manter o formato evita diferenças entre os bancos |
| O DBA cria só o schema e o usuário; a aplicação cria as tabelas | Pedido do usuário; o usuário da aplicação precisa só de permissões no próprio schema |
| TLS conferindo a CA por padrão, com o nível `ca` para o certificado gerado pelo MySQL | O certificado autogerado do MySQL não traz o nome DNS; `ca` mantém a proteção sem exigir certificado novo do DBA |
| Backup do MySQL fica com o DBA | É onde estão as ferramentas e a política de retenção; o backup local da aplicação é só para SQLite |

## v1.3.0 — 27/10/2026 · Build de produção para Rocky Linux + Apache e login com senha

**Pedido:**
- gerar uma build para produção, com variáveis de ambiente que separem os ambientes e possam ser definidas no
  servidor;
- o servidor é um Rocky Linux 9.4 com Python 3.9.19 e Apache. Se o projeto usasse um Python mais novo, dar uma
  solução com venv/uv;
- guias de deploy;
- autenticação, por ora, com usuários criados manualmente na plataforma, senha trocada no primeiro login e
  armazenada de forma segura.

Entregue:
- Configuração por **variáveis de ambiente** (`APP_ENV`, `PUBLIC_URL`, `DB_PATH`, `AUTH_MODE`, `TRUST_PROXY`,
  sessão, senha, bloqueio…), com padrões por ambiente e validação na subida; `.env` para desenvolvimento.
- **Login local**:
  - usuário e senha cadastrados na aplicação; o hash é scrypt com sal;
  - senha temporária gerada pelo sistema, com troca obrigatória no primeiro acesso;
  - regras para a nova senha;
  - bloqueio por tentativas e limite por IP;
  - "Nova senha" pelo administrador;
  - "Alterar senha" pelo usuário;
  - `metas-admin` para o primeiro administrador.
- **`npm run build`**: pacote `-linux.tar.gz` com o instalador `instalar.sh` (idempotente, com versões em
  `releases/` e volta rápida), serviço systemd endurecido, backup diário por timer, VirtualHost do Apache e,
  opcionalmente, o Node.js embutido para servidor sem internet.
- Guias: `docs/DEPLOY-LINUX.md`, `docs/APACHE.md` e `docs/VARIAVEIS-AMBIENTE.md`. Testes: de 28 para 31.

Decisões:
| Decisão | Motivo |
|---|---|
| Sem Python, venv ou uv | A aplicação é Node.js com SQLite embutido e sem dependências. O equivalente ao uv é o Node.js oficial em `/opt` (binário isolado, sem mexer no sistema). O Python 3.9 do servidor fica intocado. |
| Node.js oficial em `/opt` em vez do AppStream | O Rocky 9.4 só tem os streams 18 e 20 do Node, sem `node:sqlite` |
| Apache só como proxy reverso HTTPS, Node em `127.0.0.1` | TLS, certificado e regras de rede ficam com a TI no Apache; o Node não fica exposto |
| O administrador não escolhe senhas; o sistema gera a temporária | Evita senhas fracas ou repetidas na entrega, e ninguém além do usuário conhece a senha definitiva |
| scrypt (`node:crypto`) | Função lenta e com uso de memória, recomendada para senhas, já embutida no Node (zero dependências) |
| Primeiro administrador pelo terminal (`metas-admin`) | Não há tela de autocadastro, e a senha inicial não passa por e-mail nem por variável de ambiente |
| Tar montado pelo próprio script de build | O `tar.exe` do Windows grava arquivos 666/777, que no servidor ficariam graváveis por qualquer usuário |
| `config.json` continua aceito | As instalações Windows existentes seguem funcionando sem mudança |

## v1.2.0 — 26/10/2026 · Distribuição por grupo de carteira, GRD e histórico de vínculos

**Pedido:**
- modo de exibição claro, escuro ou padrão do sistema;
- porte das agências como Porte I a VI;
- cadastro de GRD (Gerente Regional de Desenvolvimento), com perfil de acesso às agências que gere, podendo
  ajustar os números ou só validar o lançado pela agência ou sugerido pelo modelo;
- no grupo de carteira, seleção das carteiras contempladas;
- gestão dos vínculos carteira → grupo → gerente de negócios com datas, para analisar no Power BI;
- hierarquia agência → segmento → grupo → carteira → associados → produtos, com distribuição e acompanhamento
  sempre no nível do grupo de carteira.

Entregue:
- A Mesa distribui a meta entre **grupos de carteira** (antes, entre carteiras); o gerente de negócios passou
  da carteira para o grupo. Histórico e tamanho do grupo = soma das carteiras dele.
- Cadastro de **GRD**, campo GRD e porte I–VI na agência, perfil **GRD** com escopo pelas agências sob gestão
  e botão **Agências** para transferi-las (promoção ou desligamento).
- **Fluxo de validação** em duas etapas: agência envia → GRD ajusta, valida ou devolve com motivo; o GRD
  também pode validar direto a sugestão; o planejamento reabre. Substitui a homologação da v1.1.
- **Histórico de vínculos** com vigência (carteira → grupo, grupo → gerente, agência → GRD), botão Histórico
  nos cadastros e coluna `data_vigencia` nas importações.
- Seleção das carteiras no formulário do grupo (carteiras cadastradas antes na agência).
- Tela **Exportar para Power BI** com 5 bases (vínculos, realizado mensal por grupo, metas mensais por grupo).
- Tema claro, escuro ou do sistema, aplicado também na tela de login.
- Migração automática de bancos 1.0/1.1 (ver INSTALACAO.md, 9.4). Testes: de 20 para 28.

Decisões:
| Decisão | Motivo |
|---|---|
| A agência aponta para o GRD (e não o GRD para uma lista de agências) | Cada agência tem um único GRD por vez; o vínculo com vigência fica na agência, o acesso do GRD é derivado (muda sozinho na transferência) e a troca em massa é feita pela tela do GRD |
| Validação em duas etapas (Rascunho → Enviada → Validada) | Escolha do usuário: registra separadamente quem distribuiu e quem conferiu; o GRD pode devolver com motivo |
| Realizado continua importado por carteira | Escolha do usuário: mantém o detalhe para o Power BI e permite remontar grupos sem reimportar |
| Sugestão usa a composição atual do grupo; o Power BI usa o vínculo vigente em cada mês | Para prever, vale quem está no grupo hoje; para avaliar desempenho no tempo, vale quem estava em cada mês |
| Vínculo vigente na tabela principal + tabela de histórico | Consultas do dia a dia simples e análise temporal completa; uma única função (`registrarVinculo`) mantém os dois coerentes |
| GRD com agências, gerente com grupos e grupo com carteiras não podem ser inativados | Força a transferência explícita (com data) no desligamento ou na promoção |
| Na migração, distribuições e homologações em andamento são descartadas e o porte fica em branco | A distribuição mudou de nível (carteira → grupo) e não há correspondência segura entre Pequeno/Médio/Grande e Porte I–VI |
| O código mantém `filial`; a interface diz "agência" | Evita uma migração de nomes em todo o banco e nos layouts de importação já usados |

## v1.1.0 — 26/10/2026 · Acesso por perfil e login pelo Microsoft Entra ID

**Pedido:** regras de acesso para três perfis, usando o login corporativo da cooperativa (Microsoft), ajustando
a aplicação publicada no servidor e o instalador.

Entregue:
- Login pelo Microsoft Entra ID (OpenID Connect com PKCE); MFA e Acesso Condicional da cooperativa continuam
  valendo, e a senha nunca passa pela aplicação.
- Perfis Administrador, Planejador master e Planejador agência, verificados pelo servidor em cada rota.
- Tela **Usuários e acessos**: cadastro de usuários, matriz de perfis e consulta da auditoria.
- Auditoria de logins, acessos negados e de toda alteração; a homologação registra quem homologou e as cargas
  registram o usuário.
- Instalador com parâmetros do Entra ID, HTTPS com certificado `.pfx`, proxy de saída e `config.json` protegido.
- Modo de login simulado para desenvolvimento local (usuários de exemplo de cada perfil).

Decisões:
| Decisão | Motivo |
|---|---|
| Entra ID (e não AD local/LDAP) | A cooperativa usa Microsoft 365; evita expor o AD e herda MFA |
| Perfil cadastrado na aplicação (e não por grupos do Entra) | O planejador master/administrador gerencia sem depender da TI para cada mudança |
| Planejador agência vê só as próprias filiais | Pedido do usuário |
| Master não edita a Mesa; agência não reabre homologação | Separação de funções: quem distribui não reabre o que homologou. Ajustável em `MATRIZ` (`src/acesso.js`) |
| Usuário que já acessou não pode ser excluído, só inativado | Preservar o histórico da auditoria |
| Sempre um administrador ativo | Ninguém perde o acesso à gestão |

## v1.0.0 — 25/10/2026 · Primeira versão

Entregue a partir da especificação "Sistema de Desdobramento e Distribuição de Metas":
- Cadastros com integridade referencial e inativação lógica: Filiais, Segmentos, Gerentes, Grupos de Carteira,
  Carteiras e Produtos.
- Importação CSV/XLSX de Metas da Matriz, Histórico e Posição da Carteira, com mapeamento de colunas,
  validação simulada e log de erros por linha.
- Importação CSV/XLSX em todas as telas de cadastro, com modelos para download (pedido posterior do usuário).
- Parâmetros: alçada, pesos de histórico e tamanho, curva de sazonalidade.
- Motor de sugestão com arredondamento pelos maiores restos; Mesa de Distribuição com validação de alçada,
  conciliação soma zero, "Redistribuir diferença proporcionalmente" e homologação.
- Pacote de instalação para Windows Server (tarefa agendada, backup, desinstalação) e guia `INSTALACAO.md`.

Decisões:
| Decisão | Motivo |
|---|---|
| Node.js + SQLite embutido, sem dependências npm | Instalação simples na VM: só o Node.js; nada a baixar do npm |
| Valores inteiros ×100 e `BigInt` na alçada | Precisão decimal exata exigida pela especificação |
| Motor compartilhado entre navegador e servidor | Mesma regra validada na tela e ao gravar |
| SheetJS embutido em `public/vendor` | Funcionar em rede sem internet |
| `npm.cmd` / `iniciar-local.cmd` | A política de execução do PowerShell bloqueia `npm.ps1`; não alteramos a política da máquina |

## Publicação

- 26/10/2026 — Código publicado em <https://github.com/piram-ar/distribuicao-metas> (público) e pacote v1.1.0
  disponível na Release `v1.1.0`, para download direto no servidor (o e-mail corporativo bloqueia `.zip`).
