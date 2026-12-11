# Distribuição e Desdobramento de Metas

Aplicação web para a Matriz definir metas anuais por Agência × Segmento × Produto (Top-Down) e para cada
agência distribuí-las mês a mês entre os **grupos de carteira** (Bottom-Up), com validação na própria agência ou pelo
Gerente Regional de Desenvolvimento (GRD), apoiada por um motor de sugestão baseado em histórico e tamanho.

Hierarquia: **cooperativa → agências → segmentos atendidos → grupos de carteira → carteiras → associados → produtos**.
A agência declara os **segmentos que atende** (no cadastro dela); cada um precisa de ao menos um grupo de carteira ativo
com carteira ativa, e o grupo só nasce num segmento atendido pela agência. O **segmento administrativo** (caixa no
cadastro do segmento) não é atendido nem exigido nas agências, e grupos e carteiras podem usá-lo em qualquer agência. O
segmento do grupo define qual meta ele recebe; a carteira pode estar num grupo de outro segmento (desvios no
relacionamento com os associados). A aba **Estrutura** (Cadastros) mostra cada agência em árvore — segmentos, grupos
com os responsáveis e carteiras — e cria cada nível já ligado ao anterior.
Os responsáveis (gerente, assistente e promotor de negócios) atuam sobre grupos de carteira; a meta é distribuída e
acompanhada sempre no nível do grupo.

## Como executar

Requer **Node.js 22.13+**. Em desenvolvimento o banco é o SQLite embutido no Node (`node:sqlite`) e nada precisa
ser instalado. A única dependência npm, o driver `mysql2`, só é carregada com `DB_CLIENT=mysql` (`npm ci` para
tê-la).

```bash
npm start          # http://localhost:3000 — na primeira execução carrega os dados de exemplo
npm test           # testes do motor, regras de negócio, vínculos, fluxo, acesso e login (SQLite em memória)
npm run test:mysql # a mesma suíte num schema MySQL de teste (TEST_MYSQL_URL; ver test/apoio.js)
npm run seed       # recria o banco com os dados de exemplo
```

No Windows, se o PowerShell bloquear o `npm` ("a execução de scripts foi desabilitada"), use `npm.cmd start`
ou dê um duplo clique em `iniciar-local.cmd`.

Em desenvolvimento o banco fica em `data/metas.db` (ou no caminho de `DB_PATH`); a porta pode ser trocada com
`PORT`. Bancos SQLite de versões anteriores são convertidos automaticamente na primeira abertura (ver
[INSTALACAO.md](INSTALACAO.md), 9.4).

## Ambientes e configuração

A configuração vem de **variáveis de ambiente**. `APP_ENV` separa os ambientes:

- `development`, o padrão: banco em `data/`, dados de exemplo, recarga permitida e login simulado, só em
  `127.0.0.1`. Para ajustar, copie `.env.exemplo` para `.env`; o `npm start` o carrega.
- `production`: banco vazio, sem recarga de exemplo e login com usuário e senha. Exige `PUBLIC_URL` (HTTPS) e o
  banco: **MySQL 8.0** (`DB_CLIENT=mysql` e `DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`) ou SQLite (`DB_PATH`).

Com MySQL, o DBA cria só o schema vazio e o usuário; a aplicação cria e atualiza as tabelas sozinha na subida
([docs/MYSQL.md](docs/MYSQL.md)). Os dois bancos têm a mesma interface assíncrona (`src/db.js`), e a suíte de testes
roda nos dois.

Todas as variáveis estão em [docs/VARIAVEIS-AMBIENTE.md](docs/VARIAVEIS-AMBIENTE.md).

## Implantação em produção (Rocky Linux + Apache)

```bash
npm run build      # roda os testes e gera dist/distribuicao-metas-<versão>-linux.tar.gz (+ .sha256)
```

O pacote traz:
- a aplicação, já com o driver do MySQL;
- o instalador (`deploy/instalar.sh`), o serviço systemd e o backup diário (SQLite);
- o `metas-admin`, para usuários e cópia de banco pelo terminal;
- o modelo de `metas.env` e o VirtualHost do Apache.

A aplicação não usa Python: no servidor só é preciso o Node.js 22.13+, instalado em `/opt` sem mexer no sistema.
Guias:

- [docs/DEPLOY-LINUX.md](docs/DEPLOY-LINUX.md): passo a passo, atualização, volta de versão, backup e operação;
- [docs/MYSQL.md](docs/MYSQL.md): preparação do MySQL pelo DBA, TLS, cópia de dados existentes e backup;
- [docs/APACHE.md](docs/APACHE.md): proxy reverso HTTPS, certificado, SELinux e firewall;
- [docs/VARIAVEIS-AMBIENTE.md](docs/VARIAVEIS-AMBIENTE.md): referência das variáveis.

O pacote para Windows Server (`npm run empacotar`, com login pelo Entra ID) continua disponível; o guia dele é o
[INSTALACAO.md](INSTALACAO.md). Os pacotes também ficam nas Releases do GitHub.

## Documentação

- [docs/DEPLOY-LINUX.md](docs/DEPLOY-LINUX.md), [docs/MYSQL.md](docs/MYSQL.md), [docs/APACHE.md](docs/APACHE.md) e
  [docs/VARIAVEIS-AMBIENTE.md](docs/VARIAVEIS-AMBIENTE.md): produção em Rocky Linux com Apache e MySQL.
- [INSTALACAO.md](INSTALACAO.md): instalação e operação no Windows Server.
- [docs/HISTORICO.md](docs/HISTORICO.md): versões e decisões tomadas.
- [CLAUDE.md](CLAUDE.md): memória técnica do projeto (princípios, arquitetura e processo de versão).

## Arquitetura

| Camada | Arquivos |
|---|---|
| Motor de cálculo (compartilhado servidor/navegador) | `shared/engine.js`, `shared/numeros.js` |
| Banco: interface comum, SQLite e MySQL (esquemas, migrações, transações) | `src/db.js`, `src/db-sqlite.js`, `src/db-mysql.js` |
| Cópia SQLite → MySQL | `src/copiar-sqlite-mysql.js` (comando `metas-admin importar-sqlite`) |
| Cadastros genéricos com integridade referencial | `src/entidades.js`, `src/cadastros.js` |
| Vínculos com vigência (carteira → grupo → gerente; agência → GRD) | `src/vinculos.js` |
| Importação CSV/XLSX (validação, upsert, log) | `src/importacao.js` |
| Sugestão por grupo, mesa, travas e fluxo de validação | `src/mesa.js` |
| Exportação para o Power BI | `src/exportacao.js` |
| Perfis, permissões, usuários e auditoria | `src/acesso.js` |
| Login (usuário e senha / Entra ID / simulado) e sessões | `src/auth.js`, `src/senhas.js`, `src/oidc.js` |
| Configuração por variáveis de ambiente | `src/config.js` |
| Pacote e deploy Linux | `deploy/` |
| API HTTP | `src/api.js`, `server.js` |
| Interface (SPA sem build, tema claro/escuro) | `public/` |

**Precisão decimal:** todo valor é um inteiro escalado por 100 (centavos; centésimos de unidade). Os pesos (shares,
sazonalidade) são floats que só definem proporções — as somas fecham sempre pelo método dos maiores restos
(Largest Remainder) em inteiros. A comparação de alçada usa aritmética inteira exata (`BigInt`).
Produtos medidos em quantidade só aceitam unidades inteiras. Valores negativos: produtos de Estoque/Saldo sempre
aceitam; de Fluxo/Produção, só com **Aceita números negativos** marcado no cadastro do produto (ex.: captação
líquida). A regra vale na importação de metas e na Mesa.
**Produto extra** (caixa no cadastro; na importação, SIM/NAO): não recebe meta nem aparece na Mesa, só entra na
posição da carteira (ex.: 15 Saldo Inadimplência e 22 Saldo Crédito Total). Os produtos 1, 15 e 22 são usados pelo
cálculo da sugestão pelo código: a aplicação os cria se faltarem e não deixa mudar o código, inativar nem excluir.

**Mesmo motor nos dois lados:** a Mesa importa `shared/engine.js` no navegador para validar em tempo real; o
servidor revalida com o mesmo código ao salvar, enviar e validar.

## Motor de sugestão

Para cada meta $M_{anual}$ de um par Agência + Segmento + Produto, entre os grupos de carteira ativos do segmento
(com ao menos uma carteira ativa):

- $H_g$: participação do grupo no realizado do produto na janela de histórico (12–24 meses antes do ciclo),
  somando as carteiras que compõem o grupo **hoje**.
- $P_g$ (tamanho, desde a v2.0): soma das carteiras do grupo na **posição por produto**, usando para cada produto
  a data-base mais recente importada dele:
  $P_g = (part\_saldo_g \cdot peso_{saldo} + part\_associados_g \cdot peso_{assoc}) \cdot (1 - inad_g)$,
  normalizado. $part\_saldo_g$ é a participação no saldo do próprio produto; $part\_associados_g$, no saldo do
  produto **1 (Associados)**; $inad_g$ = saldo do produto **15 (Saldo Inadimplência)** ÷ saldo do produto **22 (Saldo
  Crédito Total)** do grupo, limitado a 0–100%. Saldos negativos contam como zero. O peso associados × saldo é um
  parâmetro do ciclo (padrão 50/50).
- Produto sem posição (ex.: produto de fluxo) usa só os associados; carteira sem posição do produto entra com saldo
  zero, mas continua contando pelos associados. Sem o 15 ou o 22, a inadimplência não é considerada.
- $S_g = H_g \cdot peso_{hist} + P_g \cdot peso_{tam}$, normalizado. Sem histórico (ou sem tamanho), o peso
  daquele componente passa para o outro.
- Mensalização por $W_m$: média do realizado do produto na agência em cada mês do ano (ou 1/12 em modo linear).
- Para produtos de **estoque/saldo**, o histórico e as metas mensais representam a variação líquida do mês.
- Carteiras sem grupo não recebem meta (a Mesa avisa quais são).

A "Memória de cálculo" na Mesa mostra $H_g$, as participações em saldo e em associados, a inadimplência, $P_g$, $S_g$, $W_m$, as carteiras de cada grupo e as observações da geração.

## Regras de governança

- **Alçada (por produto, desde a v2.2):** no cadastro de cada produto, "Respeita a trava de alçada" e "Trava de alçada
  (%)" (padrão 15%; na importação, `respeita_alcada` SIM/NAO e `percentual_alcada`, ex.: 15 ou 12,5). Nos produtos com a
  trava, a meta anual de cada grupo pode variar até esse percentual sobre a sugerida; fora disso a célula fica vermelha
  e o salvamento é bloqueado (no cliente e no servidor). Nos produtos sem a trava o ajuste é livre. A trava não é mais
  um parâmetro do ciclo.
- **Soma zero:** o rascunho pode ser salvo com saldo, mas o envio e a validação exigem que, em todos os pares
  da agência, o total distribuído seja exatamente a meta da Matriz, sem violações e com a estrutura de grupos atualizada.
- **Redistribuir diferença:** rateia o saldo entre os grupos não travados (🔓), proporcional à sugestão e
  limitado à alçada de cada um (sem limite no produto sem trava). Num produto que não aceita números negativos, nenhum
  grupo fica abaixo de zero: o que não couber fica como saldo. Grupos editados manualmente ficam travados automaticamente.
- **Colar do Excel (v2.5):** copie as células na planilha, clique na Mesa no mês onde o trecho começa e cole (Ctrl+V).
  Como no Excel, as colunas vão para os meses seguintes e as linhas para os grupos seguintes, na ordem em que aparecem
  na grade (as linhas de subtotal do gerente e os grupos escondidos pelo filtro não contam). Antes de aplicar, a Mesa
  mostra em qual grupo e mês cada valor vai entrar: **confira se os valores são do grupo certo** e, num bloco, se a
  ordem das linhas e colunas da planilha é a mesma da grade. Célula vazia vale zero. Se algum valor não for aceito, ou o
  trecho passar de dezembro ou do último grupo, nada é colado. Os grupos que recebem valores ficam travados, e nada é
  gravado até salvar o rascunho. A meta anual aceita só um valor.
- **Calendário do ciclo (v2.3):** em **Parâmetros do ciclo**, a janela de **distribuição** (abertura e fechamento,
  ex.: 15/12/2026 a 15/01/2027) e as **janelas mensais de ajuste** (ex.: do dia 20 ao penúltimo dia útil do mês). O
  botão "Gerar pela regra" cria as janelas do ano (dia de abertura e o n-ésimo dia de segunda a sexta antes do fim do
  mês; feriados não entram) e o planejamento ajusta as datas de cada mês. Na janela de distribuição todos os meses podem
  mudar; na janela de ajuste de um mês, só ele e os seguintes. Fora das janelas, a Mesa fica só para consulta para a
  agência e o GRD; o **administrador** continua editando. O **planejador master** e o administrador prorrogam ou
  antecipam o fechamento de uma janela (a abertura de uma janela que já começou não muda, e só janela futura sai do
  calendário). Ajustar, na janela, uma agência **já validada** guarda a versão anterior e devolve a agência ao rascunho,
  para validar de novo. **Enviar e validar valem a qualquer momento**, inclusive depois do fechamento (salvo com o ciclo
  pausado). Ciclo sem calendário funciona como antes (edição livre). A Mesa e o Painel mostram a janela aberta ou a
  próxima.
- **Pausa do ciclo (v2.4):** em **Parâmetros do ciclo → Calendário**, o botão **Pausar ciclo** (com motivo obrigatório)
  para o ciclo para manutenção (ajuste de metas, carteiras, responsáveis) sem mudar as datas: até **Retomar ciclo**, a
  Mesa fica só para consulta e enviar, validar, devolver e reabrir param para todos, menos o administrador. A Mesa e o
  Painel mostram o motivo. As janelas continuam correndo: ao retomar, prorrogue o fechamento se precisar. Pausam e
  retomam o administrador e o planejador master; o histórico das pausas fica na tela e na base "Pausas do ciclo".
- **Fluxo da agência no ciclo:** *Rascunho* (agência distribui; o GRD também pode ajustar) → *Enviada* (só o GRD
  ajusta, valida ou devolve com motivo) → *Validada* (bloqueia edição, regeração e reimportação de metas até o
  planejamento reabrir). O GRD pode validar direto um rascunho — inclusive a sugestão do modelo sem ajustes.
- **Validação do GRD opcional (v2.4):** por padrão, a agência escolhe entre **Enviar para validação do GRD** e
  **Validar na agência** (no rascunho, sem pendências; não precisa de GRD vinculado). A Mesa e o Painel mostram
  "Validada na agência", e a etapa do GRD aparece como dispensada. Para exigir o GRD num ciclo, marque **Exigir a
  validação do GRD neste ciclo** em Parâmetros; a opção não desfaz as agências já validadas. Reabrir continua com o
  planejamento.
- **Repactuação no meio do ciclo** (planejamento: administrador e planejador master): quando entra um grupo
  novo, carteiras mudam de grupo ou a meta é revista, o botão **Repactuar a partir de…** na Mesa refaz o par
  Segmento × Produto a partir do mês escolhido. Os meses anteriores ficam como pactuados (não podem mais ser
  alterados); o saldo da meta anual é repartido daquele mês até dezembro entre os grupos atuais, com o mesmo motor.
  Um grupo que saiu do segmento mantém os meses pactuados e fica zerado dali em diante. O motivo é obrigatório,
  cada repactuação vira uma versão (a anterior fica guardada) e a agência volta para o rascunho para enviar e
  validar de novo. **Regerar** numa distribuição repactuada refaz só os meses a partir da repactuação.
- **Troca de responsável** (gerente, assistente ou promotor) não muda a meta: ela pertence ao grupo. A Mesa mostra
  os responsáveis atuais, e a exportação atribui a meta de cada mês a quem respondia pelo grupo no fim do mês.
- Exclusões com vínculos são bloqueadas; use a inativação. GRD com agências, responsável (gerente, assistente ou
  promotor) com grupos e grupo com carteiras não podem ser inativados antes de transferir os vínculos.

## Vínculos e histórico

As trocas **carteira → grupo**, **grupo → responsáveis** e **agência → GRD** são registradas com data de vigência
(início inclusivo, fim exclusivo), informada no formulário ou na coluna `data_vigencia` da importação. O grupo
tem até três responsáveis ao mesmo tempo, um de cada papel: **gerente**, **assistente** e **promotor de negócios**,
cada papel com cadastro próprio (aba em Cadastros). Uma pessoa pode responder por vários grupos. Os movimentos das
pessoas (agência, segmento, admissão e desligamento) também têm histórico.
O grupo de carteira tem, no formulário, a seleção das carteiras ativas da agência, de qualquer segmento: marcar uma
carteira de outro grupo a transfere; desmarcar retira do grupo. A carteira principal do grupo é opcional (no máximo uma,
entre as carteiras dele). Agência sem grupo ativo com carteira ativa em algum segmento atendido aparece no Painel e não
pode ser enviada nem validada. O GRD tem o botão **Agências**, usado na
promoção ou no desligamento. Cada cadastro mostra o seu **Histórico** de vínculos.

**Exportar para Power BI** gera (XLSX ou CSV) as bases de vínculos com vigência, o realizado mensal por grupo
(atribuído ao grupo e aos responsáveis vigentes no último dia de cada mês), as metas mensais por grupo (com os
responsáveis vigentes em cada mês e a versão da repactuação), as repactuações e o calendário do ciclo — para
analisar o desempenho do grupo independente dos responsáveis e a trajetória de cada pessoa pelos grupos e carteiras.

## Importação

Layouts (modelos CSV disponíveis na tela): metas (`ano_ciclo, codigo_filial, codigo_segmento, codigo_produto,
valor_meta_anual`), histórico (`ano_mes, codigo_filial, codigo_carteira, codigo_produto, valor_realizado,
quantidade_realizada`) e posição (`data_base, codigo_carteira, codigo_produto, saldo`: um arquivo por produto e
ciclo, incluindo os produtos 1, 15 e 22). O realizado é importado por carteira e somado no grupo. CSV com
`;`, `,` ou tab, em UTF-8 ou Windows-1252; números em `1.234,56` ou `1234.56`. XLSX é lido no navegador com
SheetJS, embutido em `public/vendor/` (não requer internet).

Fluxo: mapeamento automático de colunas → pré-visualização → validação simulada com log de erros por linha →
importação apenas das linhas válidas (upsert por chave) → registro no histórico de cargas.

### Importação de cadastros

Cada tela de cadastro tem o botão **Importar CSV/XLSX**, com o mesmo assistente e com:

- **Modelo XLSX** (aba *Dados* com cabeçalho e linha de exemplo + aba *Instruções* com obrigatoriedade e
  valores aceitos) e **Modelo CSV**;
- **Registros atuais** (XLSX ou CSV) já no layout de importação, para editar em massa e reimportar.

Referências a outros cadastros vão pelo código (`codigo_filial`, `codigo_segmento`, `matricula_gerente`,
`matricula_assistente`, `matricula_promotor`,
`matricula_grd`, `grupo_carteira` pelo nome — desambiguado pela agência da linha) e enums aceitam o código ou o
rótulo (`PORTE_III` ou `Porte III`). A linha **inclui** um registro novo ou **atualiza** o existente pela chave
natural (código; para grupos, agência + nome). Em atualizações, a coluna que não está no arquivo (ou não foi mapeada)
mantém o valor atual, e a **célula vazia apaga o valor** (ex.: e-mail, GRD da agência, carteira principal); campos
obrigatórios e o status vazios ficam como estão, com aviso. Os segmentos atendidos pela agência vão na coluna
`codigos_segmentos`, separados por vírgula. Cada linha passa pelas mesmas validações e regras do formulário, em um
savepoint próprio; a validação simulada executa a carga numa transação desfeita ao final, então o resultado mostrado é
exatamente o da carga real. Linha igual ao registro atual não é regravada (aparece como "sem alteração"), e as
referências são lidas uma vez por carga: arquivos grandes validam em segundos.

### Ações em lote

Nas listas de cadastro, as caixas de seleção permitem ativar, inativar (desligar, com data, para responsáveis e GRDs) ou
excluir vários registros de uma vez. A ação pede duas confirmações: o resumo e, em seguida, a digitação de um código
aleatório. Cada registro é processado em separado; os que têm vínculos ficam como estão e aparecem com o motivo.

### Painel

O Painel mostra as agências em páginas (10, 20 ou 50 por página) e só calcula as da página aberta. Os filtros de
**agência** e **GRD** (seleção múltipla, inclusive "Sem GRD") ficam guardados no navegador. Desde a v2.3 os
indicadores do topo (validadas, aguardando o GRD, combinações fechadas) e os de estrutura das carteiras valem para
**todas as agências do filtro**, não só para a página.

### Metas da Matriz

A tela lista as metas do ciclo com a situação de cada uma. Tem **pesquisa** (agência, segmento, produto, situação ou
valor: "1500", "1.500" e "1.500,00" encontram a mesma meta) e **seleção múltipla** com **exclusão em massa**, com as
mesmas duas confirmações dos Cadastros. Só saem metas de agências em rascunho no ciclo; as demais ficam, com o motivo.

## Dados de exemplo

2 agências sob o mesmo GRD (e um segundo GRD sem agências), 3 segmentos atendidos pelas duas (PF Varejo, PJ Micro,
Agronegócio) e 1 administrativo,
5 gerentes, 2 assistentes, 2 promotores, 8 grupos, 15 carteiras (uma ainda sem grupo), 4 produtos (Crédito Pessoal, RDC — estoque, Seguro de
Vida — quantidade, Consórcio Auto) mais os de referência (1 Associados, com meta; 15 Saldo Inadimplência e 22 Saldo
Crédito Total, extras), 24 meses de histórico (out/2024–set/2026), posição por produto em 30/09/2026 (associados,
inadimplência, crédito total e RDC; os produtos de fluxo ficam sem posição) e metas da Matriz do ciclo 2027. Também traz o **ciclo 2026 em andamento** (simulado), validado em janeiro e com movimentos no
meio do ano na agência 0102: em 01/04 a gerente Fernanda Lima é contratada e assume o grupo Empresas Vale Norte
(sem repactuar: a meta segue o grupo); em 01/07 nasce o grupo Varejo Vale Digital com a carteira C0102-02, e o
segmento PF Varejo é repactuado a partir de julho, o que devolve a agência 0102 para o rascunho. O ciclo 2026 tem
calendário (distribuição de 15/12/2025 a 15/01/2026 e ajustes do dia 20 ao penúltimo dia útil de cada mês); o ciclo 2027
fica sem calendário, com edição livre. O botão
"Recarregar dados de exemplo" no Painel restaura esse estado.

## Acesso e perfis

Em produção o login é feito com **usuário e senha cadastrados na aplicação** (`AUTH_MODE=local`):

- ninguém se cadastra sozinho. O primeiro administrador é criado no servidor com `metas-admin criar-admin` (ou
  `npm run usuarios -- criar-admin <login> <nome>`); os demais, pelo administrador em **Usuários e acessos**;
- cada cadastro gera uma **senha temporária**, mostrada uma única vez ao administrador. No primeiro login o
  sistema obriga a pessoa a definir uma senha pessoal (mínimo de 10 caracteres, letras e números, sem o login ou
  o nome) antes de liberar qualquer tela;
- o banco guarda só o hash **scrypt** com sal de cada senha. Erros seguidos bloqueiam a conta por um tempo, e o
  botão **Nova senha** gera outra temporária, desbloqueia a conta e encerra as sessões abertas;
- cada um troca a própria senha em **Alterar senha**, no menu lateral.

O login pelo **Microsoft Entra ID** (OpenID Connect com PKCE, `AUTH_MODE=entra`) continua disponível. Em
qualquer modo, o perfil e o escopo de cada pessoa são definidos na tela **Usuários e acessos**:

| Perfil | Pode |
|---|---|
| Administrador | Tudo, inclusive usuários e auditoria |
| Planejador master | Parâmetros, metas da Matriz, cadastros, cargas e exportação; acompanha todas as agências (Mesa somente leitura) e reabre agências validadas |
| GRD | Nas agências sob a sua gestão: ajusta a distribuição (no rascunho ou enviada), valida ou devolve |
| Planejador agência | Distribui as metas das agências vinculadas a ele e envia para a validação do GRD ou, se o ciclo não exige o GRD, valida na própria agência; não vê as demais |

As permissões são verificadas pelo servidor em cada rota (`src/acesso.js`) e a etapa do fluxo restringe a
edição (`src/mesa.js`). Login, tentativas negadas, bloqueios, trocas de senha e toda alteração ficam na auditoria. Em desenvolvimento, o
login é **simulado**: a tela `/auth/login` lista os usuários de exemplo (um de cada perfil) e só funciona com o
servidor escutando em `127.0.0.1`.

O interruptor **Modo escuro**, no menu lateral e no canto da tela de login, alterna entre claro e escuro. A
escolha fica salva no navegador, e "Seguir o padrão do sistema" volta a acompanhar o sistema operacional. A
interface segue a identidade visual da Sicredi: cores, tipografia (Exo 2, Nunito, Calibri e Monitor Con Pro) e
ícones do manual, com os arquivos em `public/marca/`, de uso interno (ver o `LEIA-ME.md` da pasta).
