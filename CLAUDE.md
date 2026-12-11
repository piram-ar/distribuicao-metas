# Memória do projeto — Distribuição e Desdobramento de Metas

Este arquivo guarda o contexto e as decisões que não ficam óbvias lendo o código. Leia antes de alterar o
projeto e atualize-o junto com qualquer mudança de regra, arquitetura ou processo. O histórico de versões e
das decisões está em [docs/HISTORICO.md](docs/HISTORICO.md); o usuário final usa o [README](README.md) e a TI o
[docs/DEPLOY-LINUX.md](docs/DEPLOY-LINUX.md) (produção; pipeline do GitLab em [docs/GITLAB-CI.md](docs/GITLAB-CI.md)) ou o [INSTALACAO.md](INSTALACAO.md) (Windows).

## O que é

Aplicação web para cooperativas de crédito. A Matriz define metas anuais por Agência × Segmento × Produto
(Top-Down); o planejador de cada agência as distribui mês a mês entre os **grupos de carteira** (Bottom-Up) e o
GRD (Gerente Regional de Desenvolvimento) valida. Motor de sugestão baseado em histórico e tamanho, com alçada.

Hierarquia que deve ser sempre respeitada: **cooperativa → agências → segmentos atendidos → grupos de carteira →
carteiras → associados → produtos** (narrativa do usuário, 20/11/2026: agências possuem segmentos, que possuem grupos,
que possuem carteiras; o GRD gere agências; gerente, assistente e promotor respondem por grupos). Desde a v2.1 a agência
declara os segmentos que atende (`filial_segmentos`) e o **grupo só nasce num segmento atendido pela agência ou
administrativo**. A carteira continua livre: pode estar em grupo de outro segmento (desvios no relacionamento com os
associados; decisão de 04/11/2026 mantida para a carteira). O segmento decide qual meta o grupo recebe (a do segmento
**do grupo**, `gruposDoPar` em `src/mesa.js`) e quais grupos a agência precisa ter (um ativo com carteira ativa em cada
segmento atendido). Os responsáveis (gerente, assistente e promotor de negócios; desde a v1.7)
atuam sobre grupos de carteira; a distribuição da meta e o acompanhamento dos resultados são sempre no nível do
grupo. No código e no banco a agência ainda se chama
`filial` (`filiais`, `filial_id`, `codigo_filial`); na interface o termo é **agência**.

Destino de produção (desde a v1.3): servidor **Rocky Linux 9.4** com **Apache** como proxy reverso HTTPS, serviço
systemd e login com **usuário e senha cadastrados na aplicação**. Desde a v1.4 o banco de produção é um **MySQL
8.0** (8.0.46) em servidor separado: o DBA cria o schema vazio e o usuário, e a aplicação cria as tabelas. O
servidor tem Python 3.9, que a aplicação não usa. Desenvolvimento e testes usam SQLite.
O pacote Windows Server com Entra ID (v1.1/v1.2) continua funcionando, mas não é mais o alvo principal.

## Comandos

```powershell
npm.cmd start         # dev: http://127.0.0.1:3000, dados de exemplo e login simulado
npm.cmd test          # todos os testes (node --test, SQLite em memória); precisam passar antes de empacotar
npm.cmd run test:mysql  # mesma suíte num schema MySQL de teste: TEST_MYSQL_URL=mysql://u:s@host:3306/schema?ssl=true&verificar=ca
npm.cmd run seed      # recria data/metas.db com os dados de exemplo
npm.cmd run build     # roda os testes e gera dist/distribuicao-metas-<versão>-linux.tar.gz + .sha256 (produção)
npm.cmd run deploy    # build + envio por SSH + metas-atualizar no servidor (DEPLOY_SSH no .env)
npm.cmd run gitlab -- <url>   # git push passa a enviar também ao GitLab interno (só .git/config)
npm.cmd run empacotar # pacote Windows: dist/distribuicao-metas-<versão>.zip + .sha256
npm.cmd run usuarios -- criar-admin <login> <nome>   # usuário com senha temporária (login local)
```

`npm start`, `seed`, `backup` e `usuarios` carregam o `.env` da raiz, se existir (modelo: `.env.exemplo`).

Use `npm.cmd` (não `npm`) no PowerShell: a política de execução da máquina de desenvolvimento bloqueia o
`npm.ps1`. Não altere a política de execução; `iniciar-local.cmd` também sobe o servidor. Para testar a
interface, use o login simulado (um usuário de exemplo por perfil) e recarregue a página inteira ao trocar de
usuário (a SPA não recarrega só com mudança de hash).

## Princípios que não devem ser quebrados

- **Uma única dependência npm: `mysql2`** (decisão do usuário na v1.4), carregada só com `DB_CLIENT=mysql` e
  embutida no pacote de produção. O resto é Node.js (22.13+, alvo 24 LTS) com o SQLite embutido (`node:sqlite`) e
  o SheetJS em `public/vendor/xlsx.mjs` (com a licença ao lado), para funcionar sem internet. Não adicione pacotes
  sem decisão explícita.
- **Os dois bancos se comportam igual.** Todo acesso passa pela interface assíncrona de `src/db.js` (sempre com
  `await`), com parâmetros `?` e SQL que roda nos dois. O que difere fica em `db.sql.*`. Regra de unicidade e
  tamanho de texto é conferida pela aplicação antes de gravar (`exigirChaveLivre`, `tamanhoMaximo` em
  `src/cadastros.js`), não deixada para o banco. Funcionalidade nova ganha teste que roda nos dois
  (`npm test` e `npm run test:mysql`).
- **Sem etapa de build.** O front-end é uma SPA em JavaScript puro (módulos ES, roteador por hash) servida de
  `public/`.
- **Roda na raiz ou em subpasta** (v1.6.1): a subpasta vem do `PUBLIC_URL` (`caminhoBase` em `src/config.js`); o
  `server.js` tira o prefixo antes das rotas, e `src/auth.js` o põe nos links, redirecionamentos e cookies. No
  front-end, nada de caminho começando por `/`: HTML, CSS e imports são relativos, e a API e o login passam por
  `endereco()` (`public/js/api.js`). O `test/subpasta.test.js` confere isso.
- **Precisão decimal:** todo valor monetário/quantidade é inteiro escalado por 100; percentuais em pontos-base.
  Pesos são floats que só definem proporções; as somas fecham pelo método dos maiores restos (Largest
  Remainder). A comparação de alçada usa `BigInt`. Nunca some floats de dinheiro.
- **Mesmo motor nos dois lados:** `shared/engine.js` e `shared/numeros.js` rodam no navegador (validação em
  tempo real) e no servidor (revalidação ao salvar, enviar e validar). Regra de cálculo nova vai em `shared/`.
- **Integridade referencial:** exclusão com vínculos é bloqueada; use a inativação lógica.
- **Vínculos têm histórico:** toda troca carteira → grupo, grupo → responsável e agência → GRD passa por
  `registrarVinculo` (`src/vinculos.js`). Nunca altere `carteiras.grupo_carteira_id`, `grupos_carteira.gerente_id`,
  `assistente_id`, `promotor_id` ou `filiais.grd_id` direto em SQL fora dela.
- **Papéis de responsável vêm de `PAPEIS`** (`src/entidades.js`): os cadastros, os tipos de vínculo, as tabelas
  novas dos dois bancos, as regras de `src/cadastros.js`, a Mesa e a exportação são gerados dessa lista. Papel novo
  entra nela (e numa migração), não copiando código de gerente.
- **O servidor é a autoridade de acesso.** Toda rota declara a permissão em `src/api.js` e a etapa do fluxo é
  conferida em `exigirEdicao` (`src/mesa.js`); a interface só esconde o que o perfil não pode usar.
- **Telas da SPA** (v2.1.1): cada `telaX(raiz, ctx, params)` recebe um contêiner próprio, e `renderizar` (`public/js/main.js`)
  o descarta quando o usuário troca de tela. Por isso a tela só procura os próprios elementos em `raiz`, nunca em
  `document`. A primeira carga (`await carregar()`) vai no **fim** da função, depois de todas as constantes:
  `const f = () => …` declarada depois do `await` quebra com "before initialization". O `test/interface.test.js`
  confere isso.
- **Responsivo** (desde 07/11/2026): até 1024 px o menu lateral vira gaveta (`body.menu-aberto`, botão
  `#abrir-menu` em `public/js/main.js`); até 600 px é o leiaute de celular (diálogo encostado embaixo, conciliação da
  Mesa sem ficar fixa). Larguras pelas variáveis `--lateral-largura` e `--gutter`. Tela nova: conferir a 390, 820 e
  1366 px, nos dois temas.
- **Cores só por variáveis CSS** (`public/styles.css`): o tema escuro redefine os tokens em
  `:root[data-tema="escuro"]` e em `@media (prefers-color-scheme: dark)`. Cor fixa nova quebra o tema escuro.
  O tema é controlado só por `public/js/tema.js` (script clássico no `<head>`, também nas páginas de login): aplica
  a escolha salva (`metas.tema`) antes de desenhar e liga os interruptores `[data-alternar-tema]` e
  `[data-tema-sistema]`.
- **Identidade visual Sicredi** (desde a v1.5; manual em `public/marca/LEIA-ME.md`):
  - **Cores:** `--verde` (#3FA110, Verde Sicredi Digital) é a cor da marca, usada em barras, ícones, indicadores e
    foco. Textos e botões primários usam `--acento` (#146E37 no claro), porque branco sobre #3FA110 não tem
    contraste suficiente. Os neutros e os fundos vêm das "cores de produtos digitais" do manual.
  - **Tipografia:** Exo 2 em títulos (o h1 em itálico) e subtítulos (`--fonte-titulo`); Nunito no texto, nas
    tabelas e nos formulários (`--fonte`); Calibri no conteúdo técnico (`--mono`); Monitor Con Pro no rodapé, na
    classificação ("Uso interno"), nos selos e nos textos legais (`--fonte-legal`).
  - **Ícones:** só os do manual, como máscara (`.icone .i-<nome>`). Não usar emoji nem ícones de outras
    bibliotecas, e não redesenhar o logotipo.

## Arquitetura

| Camada | Arquivos |
|---|---|
| Motor de cálculo (compartilhado) | `shared/engine.js`, `shared/numeros.js`, `shared/produtos-referencia.js` |
| Banco: interface comum e erros de restrição | `src/db.js` |
| SQLite: esquema, migrações (v1.0 → v1.2) e adaptador | `src/db-sqlite.js` |
| MySQL: esquema versionado, pool, TLS, mensagens de conexão | `src/db-mysql.js` |
| Cópia SQLite → MySQL (`importar-sqlite`) | `src/copiar-sqlite-mysql.js` |
| Cadastros genéricos e importação de cadastros | `src/entidades.js`, `src/cadastros.js` |
| Vínculos com vigência | `src/vinculos.js` |
| Importação de metas, histórico e posição | `src/importacao.js` |
| Sugestão por grupo, mesa, travas e fluxo de validação | `src/mesa.js` |
| Calendário do ciclo (janelas de distribuição e de ajuste) | `shared/calendario.js`, `src/calendario.js`, `public/js/calendario.js` |
| Exportação para o Power BI | `src/exportacao.js` |
| Perfis, permissões, usuários e auditoria | `src/acesso.js` |
| Login (local / Entra ID / simulado), sessões, OIDC | `src/auth.js`, `src/oidc.js` |
| Senhas (scrypt, senha temporária, regras) e CLI de usuários | `src/senhas.js`, `src/usuarios-cli.js` |
| Configuração por variáveis de ambiente | `src/config.js` (referência em `docs/VARIAVEIS-AMBIENTE.md`) |
| API HTTP e servidor | `src/api.js`, `server.js` |
| Arquivos estáticos (ETag/304, Brotli/gzip, travessia de pasta) | `src/estatico.js` |
| Interface | `public/index.html`, `public/js/*.js` (tema em `public/js/tema.js`), `public/styles.css` |
| Pacote e deploy Linux (produção) | `deploy/empacotar-linux.mjs`, `deploy/linux/*` |
| Instalação no Windows Server | `scripts/*.ps1`, `empacotar.ps1` |
| Testes (`test/apoio.js` escolhe SQLite ou MySQL; `test/servidor-apoio.js` sobe o `server.js`) | `test/*.test.js` |

### Banco

- Interface (`src/db.js`): `get`, `all`, `run` → `{ changes, lastInsertRowid }`, `exec`, `consultar` →
  `{ colunas, linhas }`, `transacao(fn, { desfazer })`, `fechar`, e `db.sql.*` (`inserirIgnorando`, `aoConflitar`,
  `listar`, `fimDoMes`, `inteiro`). `abrirBanco(config.banco)` escolhe pelo `DB_CLIENT`. Erros de restrição dos
  dois bancos viram o mesmo formato em `classificarErroSql` (api.js responde 409/422 legível).
- **Transações**: `transacao()` vira savepoint quando já há uma aberta no mesmo fluxo (AsyncLocalStorage). No
  MySQL cada transação usa uma conexão própria do pool. No SQLite (uma conexão), as consultas de outras requisições
  esperam a transação aberta terminar. `desfazer: true` faz a validação simulada das cargas: roda tudo e desfaz no
  fim.
- **Mudança de esquema vai nos dois bancos.** SQLite: `SCHEMA` em `src/db-sqlite.js` com `PRAGMA user_version`
  (`VERSAO_ESQUEMA`, hoje 11); coluna simples em `COLUNAS_NOVAS`; mudança de CHECK exige reconstrução (ver
  `migrarParaV2`); coluna cuja CHECK só cita ela mesma sai com `ALTER TABLE … DROP COLUMN` (ver `migrarParaV7` e `migrarParaV8`).
  MySQL: `ESQUEMA_MYSQL` em `src/db-mysql.js` com a versão em `metas_esquema`
  (`VERSAO_ESQUEMA_MYSQL`, hoje 10); cada versão nova ganha um passo em `prepararEsquema`, com `ALTER TABLE`
  idempotente (DDL no MySQL encerra a transação; um `GET_LOCK` evita duas instâncias migrando juntas).
  Toda migração ganha teste.
- Referência circular `grupos_carteira.carteira_principal_id` → `carteiras`: no MySQL a FK
  (`fk_grupos_principal`) é criada depois das tabelas, e a cópia SQLite → MySQL preenche a coluna no fim (`DEPOIS`
  em `src/copiar-sqlite-mysql.js`).
- Tipos no MySQL: ids `INT`, valores ×100 `BIGINT`, datas e instantes como texto ISO (`VARCHAR`), como no SQLite.
  Colação `utf8mb4_0900_as_ci`. O índice único "só do vínculo vigente" (`WHERE fim IS NULL` no SQLite) é uma
  coluna gerada `vigente_<dono>` com índice único. **A chave estrangeira na coluna base de uma coluna gerada STORED não
  pode ter `ON DELETE/UPDATE CASCADE` ou `SET NULL`** (o MySQL recusa com "Cannot add foreign key constraint"; foi o
  erro da v2.4.0/2.4.1 na `ciclo_pausas`, corrigido na v2.4.2), nem coluna com essa ação pode estar numa CHECK. O
  `test/esquema-mysql.test.js` confere as duas regras sem servidor MySQL. Índices únicos compostos têm o nome das colunas separadas por
  `__` (a mensagem de duplicidade usa isso). A sessão MySQL usa `PIPES_AS_CONCAT` (o `||` concatena como no
  SQLite), sem `ONLY_FULL_GROUP_BY`, com `decimalNumbers` (SUM chega como Number) e `FOUND_ROWS` (`changes` =
  linhas encontradas, como no SQLite).
- Cargas grandes gravam em lotes de 500 linhas por INSERT (`inserirEmLotes` em `src/importacao.js`); a geração da
  sugestão busca histórico e posição de todas as carteiras do par numa consulta só. Evite consulta por linha em
  laço: no MySQL cada uma é uma ida à rede.
- Dados de exemplo (`src/seed.js`): ciclo 2027 em planejamento e ciclo 2026 em andamento (`simularCicloEmAndamento`:
  validado, troca de gerente em abril e grupo novo com repactuação em julho, na agência 0102). Muitos testes
  dependem desse seed: movimento novo de exemplo deve ficar no ciclo 2026 ou em cadastros que os testes não olham.
- Em dev o banco fica em `data/metas.db` (no `.gitignore`). Produção: MySQL (`DB_*`), ou SQLite com
  `DB_PATH=/var/lib/distribuicao-metas/metas.db`. No Windows, `data\metas.db` na pasta de instalação.
- SQLite: `PRAGMA busy_timeout = 5000`, porque o `metas-admin` escreve no banco com o serviço no ar.
- TLS do MySQL (`DB_SSL_VERIFY`): `completa` (CA + nome, `verifyIdentity` do mysql2), `ca` (só a cadeia: certificado
  autogerado do MySQL) e `nenhuma`. As falhas de TLS chegam como `HANDSHAKE_SSL_ERROR`; a causa vem da mensagem
  original (`explicarErro`).

### Distribuição por grupo (v1.2)

- Recebem meta os grupos **ativos** da agência cujo segmento é o da meta, com ao menos uma carteira ativa. Histórico e
  tamanho do grupo = soma das carteiras que o compõem **hoje**, de qualquer segmento (a composição vigente é a melhor
  previsão). Carteiras sem grupo não recebem meta e aparecem como observação, no segmento da própria carteira. Agência
  e status continuam restringindo os vínculos; o segmento, não. Um segmento com meta e sem grupo daquele segmento gera
  pendência, mesmo que haja carteiras dele em grupos de outro segmento (meta da Matriz num segmento que a agência não
  atende gera aviso na importação de metas e precisa sair da Matriz).
- Segmentos atendidos (v2.1, no lugar da "agência segmentada" da v1.9): `filial_segmentos` (filial_id, segmento_id),
  campo do tipo `lista` no cadastro da agência (`segmentos`; na importação, `codigos_segmentos` com códigos separados
  por vírgula). Cada segmento atendido, ativo e não administrativo exige ao menos um grupo ativo com carteira ativa
  (`segmentosSemGrupo`, `src/vinculos.js`); a falta vira pendência que impede enviar e validar (`resumoFilial`) e
  indicador no Painel (o cadastro não bloqueia, porque a agência nasce antes dos grupos). Regras em
  `definirSegmentosDaAgencia`: só entram segmentos ativos e não administrativos; um segmento só sai da agência se ela
  não tiver grupo ativo nele. `REGRAS.grupos_carteira`: o grupo só nasce (ou muda de agência/segmento) num segmento
  atendido ou administrativo. **Segmento administrativo** (`segmentos.administrativo`): não é atendido nem exigido;
  marcá-lo tira o segmento de todas as agências, desmarcá-lo o devolve às que têm grupo ativo nele. A migração 2.1 deu
  à agência não segmentada todos os segmentos e à segmentada os que tinham grupo ativo, e apagou `filiais.segmentada`.
- Carteira principal: **opcional** desde a v2.1 (era obrigatória desde a v1.6); no máximo uma e sempre do grupo
  (`aposGravar`, `src/cadastros.js`). A principal que sai do grupo deixa de ser a principal (`ajustarPrincipal`,
  `src/vinculos.js`); a primeira carteira de um grupo vazio vira a principal, mas a escolha do formulário do grupo
  (inclusive "Nenhuma") prevalece. Não entra no cálculo da sugestão.
- Importação de cadastros (v2.1, `importarCadastro`): coluna fora do arquivo mantém o valor; **célula vazia apaga**
  (obrigatório e status vazios ficam, com aviso). Desempenho: `criarCache` lê cada tabela referenciada uma vez, os
  registros atuais saem de `listar` uma vez, linha igual ao registro atual não é gravada (`sem_alteracao`) e vínculo que
  não mudou não é regravado (`aposGravar` com `atual`). 5.000 carteiras: de ~7 s para ~0,9 s na validação e de ~10 s para
  ~0,03 s ao revalidar o mesmo arquivo (SQLite em memória); no MySQL o ganho é maior (menos idas à rede).
- Ações em lote (v2.1): `POST /api/cad/:entidade/lote` (`acaoEmLote`: ativar, inativar, excluir; um savepoint por
  registro; devolve `falhas` com o motivo). A tela pede dupla confirmação: resumo e digitação de código aleatório
  (`confirmarDigitando`, `public/js/ui.js`).
- Painel paginado (v2.1): `GET /api/painel?ano&pagina&por_pagina&filiais&grds` → `{ itens, pagina, paginas, total,
  resumo, opcoes }`; só as agências da página passam por `resumoFilial` (caro); validadas/enviadas saem de
  `fluxo_filial` numa consulta. No filtro de GRD, `0` = sem GRD. Filtros e tamanho da página ficam no `localStorage`.
- Aba **Estrutura** (Cadastros, v2.1): árvore agência → segmentos → grupos (com responsáveis) → carteiras, com "Novo
  grupo"/"Nova carteira" abrindo o formulário já preenchido (`abrirFormulario(ent, reg, preset)` em
  `public/js/cadastros.js`, o mesmo formulário das abas de cada cadastro).
- Movimentos de pessoas (v1.6), todos por `registrarVinculo` com a data do movimento: gerente → agência
  (`gerente_filial`), gerente → segmento principal (`gerente_segmento`) e situação de gerente e GRD
  (`gerente_situacao`, `grd_situacao`: o alvo é o status ATIVO/INATIVO). Admissão = cadastro com a data;
  desligamento/readmissão = botão de status com a data (`alterarStatus` com `vigencia`). Esses históricos são
  `doProprio`: saem junto quando o cadastro é excluído (os demais vínculos continuam bloqueando a exclusão).
  Os registros que já existiam receberam o histórico inicial desde 2000-01-01 (`HISTORICO_INICIAL_V16`).
- Responsáveis do grupo (v1.7): até um gerente, um assistente e um promotor ao mesmo tempo, todos opcionais e da
  agência do grupo; cada pessoa pode ter vários grupos. Assistentes e promotores têm tabelas próprias com os mesmos
  campos e movimentos do gerente (`<papel>_filial`, `<papel>_segmento`, `<papel>_situacao`, `grupo_<papel>`). As
  tabelas do gerente continuam escritas por extenso nos esquemas; as dos outros papéis são geradas. Desligar quem
  ainda responde por grupo ativo é bloqueado. A sugestão grava os três (`distribuicao_itens`) só como registro: a
  meta pertence ao grupo, e trocar qualquer responsável (inclusive o gerente, desde a v1.8) não a desatualiza. A Mesa
  mostra os responsáveis atuais do grupo, agrupa pelo gerente e filtra por qualquer papel; a base `metas_grupo_mes`
  atribui cada mês aos vigentes no último dia do mês. O Painel só cobra o gerente (assistente e promotor são opcionais).
- Repactuação (v1.8): `repactuarDistribuicao` (`src/mesa.js`, permissão `mesa.repactuar`: administrador e master)
  refaz o par a partir do mês M (2–12) com a estrutura atual (`refazerDesde`): os meses < M ficam com os valores
  ajustados (pactuados; sugerido = ajustado), o saldo (meta anual − pactuado) é repartido de M a dezembro pelo mesmo
  motor (`calcularSugestao`) com a sazonalidade só desses meses, e grupos que saíram do par mantêm os pactuados e
  ficam zerados (item "encerrado": não conta como desatualização). Grava a versão anterior em
  `distribuicao_versoes` (`anterior_json`), sobe `distribuicoes.versao`, guarda `mes_inicio` e, se a agência não
  estava em rascunho, a devolve com um evento REABRIR ("Repactuação de …"). Motivo obrigatório; M não pode ser
  menor que o `mes_inicio` atual. Regerar uma distribuição repactuada refaz só a partir de `mes_inicio`, sem nova
  versão. Salvar recusa mudança em mês pactuado; no navegador, `ajustarMesesDesde` (`shared/engine.js`) mexe só nos
  meses a partir de `mes_inicio`.
- Trava de alçada por produto (v2.2, no lugar do percentual único do ciclo): `produtos.respeita_alcada` (padrão 1) e
  `percentual_alcada_bp` (padrão 1500; campo do tipo `percentual`, que o formulário e a importação leem como "15" ou
  "12,5" e guardam em pontos-base; na importação a coluna é `percentual_alcada`). `limiteAlcada(produto)` em
  `shared/engine.js` dá o limite ou `null` (sem trava: `violaLimite` nunca acusa e `limitesAlcada` é ilimitado). Vale no
  salvar da Mesa (servidor), nas pendências (`resumoFilial`, `par.alcada_bp`) e na digitação. Sem trava, o
  `redistribuir` recebe `{ negativos: aceitaNegativo(produto) }`: o piso de zero, que antes vinha da alçada, passou a
  ser explícito. Mudar a trava vale na hora para as distribuições gravadas (inclusive acusando grupos que ficaram fora
  dela). A migração 2.2 deu a todos os produtos a trava com o percentual do ciclo mais recente (decisão do usuário,
  28/11/2026: nada muda na atualização); `ciclos.percentual_max_variacao_gn_bp` ficou no banco sem uso, para uma volta
  à v2.1.x no SQLite.
- Calendário do ciclo (v2.3; decisões do usuário em 02/12/2026): janela de distribuição em `ciclos.distribuicao_inicio`/
  `distribuicao_fim` e janelas mensais de ajuste em `ciclo_janelas` (ano, mês M, início, fim; uma por mês; não se
  sobrepõem). Datas escolhidas pelo planejamento: **não há cadastro de feriados nem de dias úteis**; o "Gerar pela regra"
  só conta segunda a sexta. Regras de situação em `shared/calendario.js` (`situacaoCalendario`: LIVRE sem calendário,
  DISTRIBUICAO, AJUSTE ou FECHADO; a distribuição prevalece sobre um ajuste no mesmo dia); leitura e gravação em
  `src/calendario.js` ("hoje" = data local do servidor, como em `vinculos.hoje`). A trava fica em `exigirEdicao`
  (`src/mesa.js`), que agora devolve `{ calendario, mesMinimo, reabrir }`: fora das janelas só o **administrador** edita;
  na janela do mês M, só M em diante (`mesMinimo`, somado ao `mes_inicio` da repactuação); chamada interna
  (`usuario` null: geração sob demanda, regerar o ciclo, seed) ignora o calendário. Agência **validada** pode ser
  ajustada na janela de ajuste: a primeira alteração do par na janela grava a versão anterior em `distribuicao_versoes`
  (motivo "Janela de ajuste de <mês>/<ano> …", uma por par e janela; por isso a CHECK de `mes_inicio` passou a 1–12) e
  devolve a agência ao rascunho com evento REABRIR (a CHECK de `fluxo_eventos.evento` não mudou). Regerar na janela refaz
  só de M em diante (`refazerDesde`, que mantém as versões). Enviar, validar, devolver, reabrir e repactuar não olham as
  janelas (desde a v2.4, o fluxo olha a pausa do ciclo). Editar janelas: `parametros.editar` (administrador e master); janela que já terminou só prorroga
  (fechamento ≥ hoje), janela em curso não muda a abertura, só janela futura é excluída. Os dados de exemplo põem o
  calendário no ciclo 2026; o 2027 fica sem calendário (os testes usam o 2027 com usuários de perfil).
- Pausa do ciclo (v2.4; decisões do usuário em 08/12/2026): `ciclo_pausas` (ano, inicio/fim como instantes ISO, motivo,
  pausado_por, retomado_por; uma aberta por ciclo: índice parcial no SQLite, coluna gerada `aberta_ano` no MySQL, e a
  aplicação confere antes). `pausarCiclo`/`retomarCiclo` em `src/calendario.js` (`parametros.editar`: administrador e
  master). Com pausa aberta, `situacaoCalendario` devolve o modo **PAUSADO** (vale mais que as janelas e também sem
  calendário; `janela` guarda o modo que valeria). Só o **administrador** edita (`exigirEdicao`) e movimenta o fluxo:
  enviar, validar, validar na agência, devolver e reabrir passam por `exigirCicloSemPausa` no `etapa` de `src/api.js`.
  Repactuar e regerar o ciclo (planejamento) não olham a pausa. A pausa não muda nem prorroga as datas das janelas.
- Validação do GRD opcional (v2.4): `ciclos.validacao_grd_obrigatoria` (padrão 0 = não obrigatória). Desligada, a agência
  valida o próprio rascunho (`validarNaAgencia`, rota `/api/mesa/validar-agencia`, permissão `mesa.validar_agencia`:
  planejador agência e administrador; não exige GRD vinculado, exige estar sem pendências). `fluxo_filial.validado_pela`
  = AGENCIA ou GRD (`validarFilial`); volta a nulo ao reabrir, devolver ou ajustar na janela. A migração marcou as
  validações anteriores como GRD. Não dê `mesa.validar` à agência: ela libera editar a distribuição enviada.
  `resumoFilial` devolve `validacao_grd_obrigatoria` e `pode_validar_agencia`.
- Mesa sem a coluna "Realizado 12m" (v2.4, pedido do usuário): o valor segue no motor, em `distribuicao_itens` e na API.
- Colar do Excel na Mesa (v2.5; decisões do usuário em 11/12/2026): várias células coladas num mês entram a partir dele
  (colunas = meses seguintes, linhas = grupos seguintes **visíveis**, sem subtotal do gerente; uma coluna desce pelos
  grupos). Leitura e encaixe em `public/js/colagem.js` (puro, testado no Node), com o `lerEntrada` da digitação; célula
  vazia = zero; tudo ou nada. Antes de aplicar, **sempre** um diálogo com a prévia e o lembrete de conferir o grupo e a
  ordem de linhas e colunas (`confirmarColagem`, pedido do usuário). A meta anual recusa colagem de várias células.
  `parseCentavos` descarta espaços e tabulações: sem esse tratamento, várias células coladas num campo viram um número
  emendado.
- Painel (v2.3): os indicadores do topo valem para todas as agências do filtro: `contarCombinacoes` (`src/mesa.js`)
  conta as combinações fechadas com poucas consultas e o mesmo critério do `resumoFilial` (soma, trava e estrutura;
  combinação sem distribuição gerada conta à parte); `/api/painel/estrutura` recebe os filtros (`filiaisDoFiltro`).
- Metas da Matriz (v2.3): pesquisa no navegador, seleção múltipla e `POST /api/metas/lote` (`excluirMetasEmLote`, uma
  meta por vez com a regra da exclusão individual: só agência em rascunho).
- Valores negativos (v1.7): `aceitaNegativo(produto)` em `shared/engine.js`. Estoque/Saldo sempre aceita;
  Fluxo/Produção só com `produtos.aceita_negativo = 1` (caixa no cadastro; na importação, SIM/NAO). Vale na
  importação de metas, no salvar da Mesa (servidor) e na digitação (navegador). Desmarcar é bloqueado se há meta ou
  distribuição negativa gravada. O motor reparte total negativo (`largestRemainder` com sinal, sem `-0`).
- Tamanho do grupo (v2.0): vem da **posição por produto** (`posicao_carteira`: data_base, carteira, produto, saldo;
  layout `data_base | codigo_carteira | codigo_produto | saldo`), nunca do cadastro da carteira (associados e potencial
  saíram de `carteiras`). Para cada produto vale a **data-base mais recente dele no banco todo** (um arquivo por
  produto e ciclo). `calcularSugestao` soma por grupo (negativos = zero) o saldo do produto X, o do produto **1**
  (associados) e a inadimplência **15 ÷ 22** (`indiceInadimplencia`), e `calcularShares` faz
  P = (part_saldo × peso_saldo + part_associados × peso_associados) × (1 − inadimplência). Sem saldo de X, só
  associados; sem 15 ou 22, sem inadimplência. `ciclos.peso_associados_bp` (padrão 5000) é o segundo slider em
  Parâmetros. `distribuicao_itens` guarda `share_saldo`, `share_associados` e `inadimplencia` (nulos nas gerações
  anteriores à v2.0).
- Produtos de referência (v2.0): os códigos **1, 15 e 22** ficam só em `shared/produtos-referencia.js` e o cálculo
  usa o **código** (decisão do usuário). A migração e o seed os criam se faltarem; no cadastro não mudam de código,
  não inativam nem saem (`exigirNaoReferencia`, `src/cadastros.js`). **Produto extra** (`produtos.extra`): não recebe
  meta (a importação de metas recusa) e por isso não aparece na Mesa; marcar exige produto sem meta nem distribuição;
  o 1 nunca é extra. A migração 2.0 descarta as posições antigas (sem correspondência) e, se o 15 ou o 22 já tinham
  meta, não os marca como extras e registra o conflito na auditoria (`MIGRACAO`) e no log.
- Mudança destrutiva ou dado incompatível (decisão do usuário, 12/11/2026): a migração ajusta as tabelas sozinha e o
  seed já traz os dados de exemplo no formato novo; não se escreve documento de deploy à parte para isso.
- Painel: `GET /api/painel/estrutura` (`pendenciasEstrutura`) devolve carteiras ativas sem grupo, grupos ativos
  sem gerente, segmentos atendidos sem grupo na agência e carteiras sem posição de associados (aviso,
  não bloqueia), no escopo de agências do usuário.
- `distribuicao_itens` guarda os responsáveis e a composição (`carteiras_json`) da geração; mudanças de grupo,
  composição ou meta marcam a sugestão como desatualizada (pendência que impede enviar/validar), resolvida
  regerando ou repactuando.
- Fluxo por agência e ciclo (`fluxo_filial` + `fluxo_eventos`): RASCUNHO → ENVIADA (agência) → VALIDADA (GRD);
  DEVOLVER (GRD, motivo obrigatório) volta para RASCUNHO; REABRIR (planejamento) volta VALIDADA para RASCUNHO.
  Sem linha em `fluxo_filial` = RASCUNHO. O GRD pode validar direto um rascunho. Enviar exige agência com GRD.
- Para análise no tempo, o realizado (importado por carteira) é atribuído ao grupo e aos responsáveis vigentes no
  último dia de cada mês (`src/exportacao.js`). As bases do gerente mantêm nomes e colunas anteriores à v1.7; as
  dos outros papéis seguem o mesmo padrão (`vinculos_grupo_<papel>`, `situacao_<tabela>`, `matricula_<papel>`). Vigência: início inclusivo, fim exclusivo, sem data futura; troca
  no mesmo dia do início do vínculo atual o substitui (correção).

### Acesso

- Configuração: variáveis de ambiente (`src/config.js`); `config.json` só para instalações Windows, com as
  variáveis tendo precedência. `APP_ENV` = `development` (padrão sem config.json) ou `production` (padrão com
  config.json); produção exige `DB_PATH` e `PUBLIC_URL` https, recusa login simulado e seed.
- Modos (`AUTH_MODE`): `local` (produção: usuário e senha), `entra`, `simulado` (só development com host
  loopback) e `desativado` (sem login; instalações Windows antigas sem a seção `auth`).
- Login local: senha só como hash **scrypt** (`scrypt$logN$r$p$sal$hash`, N=2^15, r=8, p=1, sal de 16 bytes),
  comparado com `timingSafeEqual`. O administrador nunca escolhe senha: cadastro e "Nova senha" geram uma
  temporária (12 caracteres sem ambíguos), mostrada uma vez na resposta (`senha_temporaria_gerada`, fora da
  auditoria), com `senha_temporaria = 1`. Com ela, a sessão só abre `/auth/trocar-senha` e as rotas
  `naTrocaDeSenha` (`/api/sessao`, `/api/meta`, sair); o resto devolve **428**. Regras da nova senha em
  `validarNovaSenha` (tamanho `PASSWORD_MIN_LENGTH`, letras e números, sem login/nome). Bloqueio após
  `LOGIN_MAX_FAILURES` por `LOGIN_LOCK_MINUTES`, mais a trava por IP (v2.4.1, depois de um evento em que todos estavam
  atrás do mesmo IP e ninguém entrou por 15 min): `LOGIN_IP_MAX_FAILURES` falhas em 15 min (padrão 100, 0 desliga, em
  memória); com ela ligada **a senha certa sempre entra** (só quem erra recebe 429), a tentativa já recusada não soma,
  um `IP_BLOQUEADO` vai para a auditoria e `LOGIN_IP_ISENTOS` (faixas, `net.BlockList`) fica de fora. A troca de senha
  não olha o IP: a senha atual errada soma nas falhas da conta e o bloqueio encerra as sessões. Login inexistente
  confere um hash fictício (mesmo tempo) e recebe a mesma mensagem. Trocar a senha encerra as outras sessões;
  "Nova senha" encerra todas. `obterUsuario`/`listarUsuarios` removem `senha_hash` (expõem só `possui_senha`).
- Primeiro administrador do login local: `metas-admin criar-admin` (Linux) / `npm run usuarios -- criar-admin`.
- IP do cliente com `TRUST_PROXY=true`: último item do `X-Forwarded-For` (o que o Apache acrescentou).
- OIDC: authorization code + PKCE, cliente confidencial com segredo. O `id_token` é validado manualmente (RS256
  via JWKS; iss, aud, tid, exp/nbf com 300 s de tolerância, nonce, oid). O `state` fica preso ao cookie
  `metas_login`.
- Sessão: cookie `metas_sessao` (HttpOnly, SameSite=Lax, Secure com https); no banco só o SHA-256 do token.
  Limite absoluto de 10 h e inatividade de 120 min (configuráveis).
- CSRF: toda chamada não-GET à API exige o cabeçalho `X-Metas-Requisicao: 1` (enviado por `public/js/api.js`).
- Usuário é casado primeiro pelo `entra_oid`; senão pelo login (UPN/e-mail, sem distinção de maiúsculas) e o
  oid é vinculado. Trocar o login ou marcar "desvincular" limpa o oid e encerra as sessões.
- Escopo: planejador agência = agências em `usuario_filiais`; GRD = agências cujo `grd_id` vigente é o
  `usuarios.grd_id` dele (muda sozinho quando as agências são transferidas). `usuario.filiais` já vem calculado
  por `obterUsuario`. Sempre deve restar um administrador ativo.
- Auditoria: toda chamada que altera dados, além de LOGIN, LOGIN_NEGADO, LOGOUT, ACESSO_NEGADO e MIGRACAO.
  Importações só são auditadas na carga real (`simular === false`).
- Cabeçalhos de segurança (CSP restritiva, X-Frame-Options DENY, COOP, CORP, Permissions-Policy, HSTS com https) em
  `server.js`. A CSP não aceita script **nem estilo** inline nem CDN: nada de `<script>` sem `src`, `style="..."`,
  `<style>` ou `onclick=` (o `test/seguranca.test.js` confere). Tamanho ou posição calculados vão pelo DOM
  (`el.style.width = ...`, permitido) ou por classe. O tema é aplicado por `public/js/tema.js`, script externo.
- Erro inesperado: a API e o login respondem uma mensagem genérica e o detalhe vai para o log. Formulário POST em
  `/auth/*` com `Origin` diferente do `PUBLIC_URL` e do `Host` é recusado (login CSRF).

| Permissão | Administrador | Planejador master | GRD | Planejador agência |
|---|:-:|:-:|:-:|:-:|
| Painel e Mesa (consulta) | todas | todas | agências sob gestão | agências vinculadas |
| Mesa: editar no rascunho | ✓ | — | ✓ | ✓ |
| Enviar para validação | ✓ | — | — | ✓ |
| Validar na agência, sem o GRD (v2.4; se o ciclo não exige o GRD) | ✓ | — | — | ✓ |
| Editar enviada, validar, devolver | ✓ | — | ✓ | — |
| Reabrir agência validada | ✓ | ✓ | — | — |
| Repactuar a partir de um mês (v1.8) | ✓ | ✓ | — | — |
| Pausar e retomar o ciclo; exigir o GRD no ciclo (v2.4) | ✓ | ✓ | — | — |
| Metas, parâmetros, cadastros, importação, exportação | ✓ | ✓ | — | — |
| Usuários, auditoria, recarga de exemplo | ✓ | — | — | — |

## Implantação

### Linux (produção) — ver docs/DEPLOY-LINUX.md, docs/MYSQL.md e docs/APACHE.md

- `npm run build` (`deploy/empacotar-linux.mjs`) gera o `.tar.gz` montando o tar no próprio Node, com dono root e
  modos 644/755 (o `tar.exe` do Windows gravaria 666/777). Textos vão com LF (exceto `public/vendor` e
  `node_modules`). As dependências de produção do `package-lock.json` (mysql2) vão em `app/node_modules`.
  `--node <node-vX-linux-x64.tar.xz>` embute o runtime para servidor sem internet.
- O `metas.env.exemplo` vem com `DB_CLIENT=mysql` e valores de exemplo; o `instalar.sh` para enquanto `DB_HOST` ou
  `DB_PASSWORD` estiverem com o exemplo. Com MySQL, ele não faz backup local nem ativa o timer de backup (o
  backup é do DBA) e avisa para confirmar o backup antes de atualizar.
- `deploy/linux/instalar.sh` (idempotente, como root): Node 22.13+ (`runtime/` do pacote, `/opt/nodejs` ou
  PATH), usuário de serviço `metas`, `/etc/distribuicao-metas/metas.env` (root:metas 640), aplicação em
  `/opt/distribuicao-metas/releases/<versão>` com link `current` (mantém 3), backup antes de atualizar, unidades
  systemd com `@NODE@` substituído (serviço endurecido, só `/var/lib/distribuicao-metas` gravável), timer de
  backup diário e `/usr/local/bin/metas-admin`; confere `/api/saude` no fim.
- Atualização (v1.6.1): `npm run deploy` (`deploy/publicar.mjs`; servidor em `DEPLOY_SSH` no `.env`, fora do Git)
  gera o pacote, envia por `scp` com o `deploy/linux/metas-atualizar` e o roda por `ssh -t` com sudo. O
  `metas-atualizar` confere o sha256, roda o `instalar.sh`, confere saúde e versão e, se falhar, volta o `current`
  para a versão anterior. Também tem `--voltar [versão]`. Com MySQL, pede a confirmação do backup do DBA (ou
  `--backup-confirmado`). `npm run gitlab -- <url>` faz o `git push` ir também ao GitLab interno; o endereço fica
  só no `.git/config`.
- Pipeline do GitLab (`.gitlab-ci.yml`, runner **Rocky Linux** com executor shell, tag `linux`, numa máquina separada
  da produção; até 03/11/2026 o plano era um runner Windows): testes em todo branch; na
  `main`, pacote e deploy por `publicar.mjs --sem-pacote`. Sem terminal, o `publicar.mjs` exige
  `DEPLOY_SSH_KNOWN_HOSTS`, usa `BatchMode` e `sudo -n`, e copia a `DEPLOY_SSH_CHAVE` com permissão só do usuário (o
  OpenSSH recusa chave legível por outros; no Windows, por ACL com `icacls`, para o `npm run deploy` local). A pipeline usa `DEPLOY_MODO=aplicacao` →
  `metas-atualizar --so-aplicacao`: troca só `releases/<versão>` e o `current` e reinicia o serviço, porque o
  servidor de produção tem systemd/Apache ajustados à mão que o `instalar.sh` sobrescreveria. Caminhos e serviço
  vêm de variáveis de CI/CD (`--prefixo`, `--servico`, `--env`, `--saude`); tudo que vai para a linha de comando
  remota é validado por regex. O modo só aplicação foi validado só com `bash -n` e revisão (não rodou num Linux).
- Apache: nome próprio na raiz (`ProxyPass / http://127.0.0.1:3000/`, `apache/distribuicao-metas.conf`) ou, desde a
  v1.6.1, subpasta de um nome compartilhado (`PUBLIC_URL=https://apps.../metas`; `apache/distribuicao-metas-subpasta.inc`,
  incluído no VirtualHost existente, com `ProxyPass /metas/ http://127.0.0.1:3000/metas/`, caminho inteiro).
  SELinux exige `httpd_can_network_connect` (ou a porta como `http_port_t`). A aplicação não aceita HEAD.
- O Rocky 9.4 não traz Node 22 no AppStream (streams 18/20, sem `node:sqlite`): use o Node oficial em `/opt`.
- O `.gitattributes` força LF em `.sh`, `.service`, `.timer`, `.conf` e nos arquivos sem extensão de `deploy/linux`.

### Windows Server

- `instalar.ps1` (como administrador) copia a aplicação, grava o `config.json` com ACL restrita, registra uma
  tarefa agendada como NETWORK SERVICE e, com `-AbrirFirewall` e `-BackupDiario`, libera a porta e agenda o
  backup diário. Atualizar = rodar de novo com o pacote novo; a configuração existente é preservada e o banco
  é migrado na primeira subida.
- Segredo do Entra e senha do `.pfx` são pedidos com `Read-Host -AsSecureString`; nunca os documente na linha
  de comando. ACLs usam SIDs (funciona em Windows em qualquer idioma).
- HTTPS direto no Node com `.pfx` (porta 443) ou IIS como proxy (`scripts/iis-web.config.exemplo`).
- Proxy de saída: `HTTPS_PROXY` + `NODE_USE_ENV_PROXY=1` (Node 24.5+) gravados em `iniciar.cmd`.
- Os `.ps1` precisam de UTF-8 **com BOM** (o PowerShell 5.1 lê sem BOM como ANSI); o `empacotar.ps1` garante isso
  no pacote, e o `.gitattributes` mantém CRLF em `.ps1` e `.cmd`.

## Publicação e versões

- Repositório **público** (<https://github.com/piram-ar/distribuicao-metas>) desde 03/11/2026, a pedido do usuário
  (foi público até a v1.6.1, privado de 28/10 a 03/11/2026; já tinha ficado privado por algumas horas em 27/10/2026).
- Desde a v1.5.0 o repositório e as Releases incluem `public/marca/`: fontes licenciadas (Calibri, Monitor Con Pro)
  e ícones da Sicredi. A publicação foi decisão explícita do usuário, ciente do risco de licença e de uso da marca.
- Commits com o e-mail noreply do GitHub; não coloque e-mails pessoais, caminhos locais, dados reais da
  cooperativa nem segredos no repositório.
- Se voltar a privado, o download no servidor usa um token fine-grained só de leitura (Contents: Read-only, só este
  repositório), guardado em `/root/github-metas.cabecalho` e usado com `curl -H @arquivo` na API de Releases
  (docs/DEPLOY-LINUX.md, 3.1).
- Fluxo de versão: atualizar `version` no `package.json` → atualizar `INSTALACAO.md`/README e
  `docs/HISTORICO.md` → `npm.cmd run empacotar` → commit → tag e Release `v<versão>` com o `.zip` e o `.sha256`
  (o pacote não vai para o Git; `dist/` está no `.gitignore`). Commit, push e Release só com o pedido do usuário.
  Desde a v1.3 o pacote principal é o `-linux.tar.gz` (`npm.cmd run build`).
- Release no GitHub: `gh release create v<versão> dist/distribuicao-metas-<versão>-linux.tar.gz dist/distribuicao-metas-<versão>-linux.tar.gz.sha256`.
  O `gh` está em `C:\Program Files\GitHub CLI\gh.exe`.

## Pendências conhecidas

- O `instalar.sh` não rodou num Rocky Linux real (validados: sintaxe bash, conteúdo e permissões do pacote, e a
  aplicação do pacote em modo produção com login local). Testar num servidor de homologação antes da produção.
- MySQL validado com um 8.0.46 local (Windows, portátil) até a v1.6.0: a suíte completa, as mensagens de conexão e
  TLS, a cópia SQLite → MySQL e a aplicação do pacote no navegador. Falta validar com o servidor e a rede reais da
  cooperativa. **A v1.7.0 (esquema MySQL 3), a v1.8.0 (esquema 4), a v1.9.0 (esquema 5), a v2.0.0 (esquema 6), a v2.1.0 (esquema 7), a v2.2.0 (esquema 8), a v2.3.0 (esquema 9) e a v2.4.0 (esquema 10) não rodaram num MySQL**: o MySQL portátil não estava
  mais na máquina. Rodar `npm run test:mysql` antes de publicar.
- O pacote Windows (`empacotar.ps1`) não leva o `node_modules`: lá só há SQLite.
- O Painel faz várias consultas por agência; desde a v2.1 só as da página (10, 20 ou 50), mas com latência alta até o MySQL uma página de 50 ainda pode demorar.
- A aba Estrutura, o Painel paginado e as telas da v2.4 (pausa e validação na agência) não foram vistos a 390 e 820 px (a janela do navegador de teste não redimensionou); só a 1920 px, nos dois temas.

- O `instalar.ps1` ainda não rodou de ponta a ponta numa VM (só validação de sintaxe e testes parciais).
- O login com um tenant real do Entra ID não foi testado (apenas cliente simulado e descoberta OIDC real).
- O caminho HTTPS com `.pfx` no Node não foi exercitado.
- O registro do aplicativo no Entra ID, o DNS, o certificado e a VM dependem da TI da cooperativa (ver
  INSTALACAO.md, seções 4 e 5).
- Não há tela de acompanhamento do realizado × meta por grupo: a análise está prevista no Power BI, a partir das
  bases de **Exportar para Power BI**.
- A carga mensal do realizado continua sendo por arquivo (Importação de dados → Histórico).
