# Distribuição e Desdobramento de Metas

Aplicação web para a Matriz definir metas anuais por Agência × Segmento × Produto (Top-Down) e para cada
agência distribuí-las mês a mês entre os **grupos de carteira** (Bottom-Up), com validação do Gerente Regional
de Desenvolvimento (GRD), apoiada por um motor de sugestão baseado em histórico e tamanho.

Hierarquia: **cooperativa → agências → segmentos → grupos de carteira → carteiras → associados → produtos**.
O gerente de negócios atua sobre grupos de carteira; a meta é distribuída e acompanhada sempre no nível do grupo.

## Como executar

Requer **Node.js 22.13+** (usa o SQLite embutido `node:sqlite`). Não há dependências npm.

```bash
npm start          # http://localhost:3000 — na primeira execução carrega os dados de exemplo
npm test           # testes do motor, regras de negócio, vínculos, fluxo e acesso
npm run seed       # recria o banco com os dados de exemplo
```

No Windows, se o PowerShell bloquear o `npm` ("a execução de scripts foi desabilitada"), use `npm.cmd start`
ou dê um duplo clique em `iniciar-local.cmd`.

O banco fica em `data/metas.db` (ou no caminho de `DB_PATH`); a porta pode ser trocada com `PORT`. Bancos de
versões anteriores são convertidos automaticamente na primeira abertura (ver [INSTALACAO.md](INSTALACAO.md), 9.4).

## Implantação em servidor

`npm run empacotar` roda os testes e gera `dist/distribuicao-metas-<versão>.zip` (+ `.sha256`) com a
aplicação, a biblioteca XLSX embutida e os scripts de instalação para Windows Server. O passo a passo, as
dependências e a operação (serviço, backup, atualização, segurança) estão em [INSTALACAO.md](INSTALACAO.md).
Os pacotes também ficam nas Releases do GitHub.

Sem `config.json`, a aplicação roda em modo de desenvolvimento: dados de exemplo, recarga permitida e login
simulado, escutando só em `127.0.0.1`. O instalador cria um `config.json` de produção com banco vazio, recarga
desativada e login pelo Microsoft Entra ID.

## Documentação

- [INSTALACAO.md](INSTALACAO.md): instalação e operação no Windows Server.
- [docs/HISTORICO.md](docs/HISTORICO.md): versões e decisões tomadas.
- [CLAUDE.md](CLAUDE.md): memória técnica do projeto (princípios, arquitetura e processo de versão).

## Arquitetura

| Camada | Arquivos |
|---|---|
| Motor de cálculo (compartilhado servidor/navegador) | `shared/engine.js`, `shared/numeros.js` |
| Banco (schema, FKs, índices, migrações) | `src/db.js` |
| Cadastros genéricos com integridade referencial | `src/entidades.js`, `src/cadastros.js` |
| Vínculos com vigência (carteira → grupo → gerente; agência → GRD) | `src/vinculos.js` |
| Importação CSV/XLSX (validação, upsert, log) | `src/importacao.js` |
| Sugestão por grupo, mesa, travas e fluxo de validação | `src/mesa.js` |
| Exportação para o Power BI | `src/exportacao.js` |
| Perfis, permissões, usuários e auditoria | `src/acesso.js` |
| Login (Entra ID / simulado) e sessões | `src/auth.js`, `src/oidc.js` |
| API HTTP | `src/api.js`, `server.js` |
| Interface (SPA sem build, tema claro/escuro) | `public/` |

**Precisão decimal:** todo valor é um inteiro escalado por 100 (centavos; centésimos de unidade). Os pesos (shares,
sazonalidade) são floats que só definem proporções — as somas fecham sempre pelo método dos maiores restos
(Largest Remainder) em inteiros. A comparação de alçada usa aritmética inteira exata (`BigInt`).
Produtos medidos em quantidade só aceitam unidades inteiras.

**Mesmo motor nos dois lados:** a Mesa importa `shared/engine.js` no navegador para validar em tempo real; o
servidor revalida com o mesmo código ao salvar, enviar e validar.

## Motor de sugestão

Para cada meta $M_{anual}$ de um par Agência + Segmento + Produto, entre os grupos de carteira ativos do segmento
(com ao menos uma carteira ativa):

- $H_g$: participação do grupo no realizado do produto na janela de histórico (12–24 meses antes do ciclo),
  somando as carteiras que compõem o grupo **hoje**.
- $P_g$: participação na posição atual — média entre associados ativos e volume das carteiras do grupo,
  descontada a inadimplência média ponderada pelo volume. Usa a data-base mais recente de cada carteira (ou o
  cadastro, se não houver posição).
- $S_g = H_g \cdot peso_{hist} + P_g \cdot peso_{tam}$, normalizado. Sem histórico (ou sem posição), o peso
  daquele componente passa para o outro.
- Mensalização por $W_m$: média do realizado do produto na agência em cada mês do ano (ou 1/12 em modo linear).
- Para produtos de **estoque/saldo**, o histórico e as metas mensais representam a variação líquida do mês.
- Carteiras sem grupo não recebem meta (a Mesa avisa quais são).

A "Memória de cálculo" na Mesa mostra $H_g$, $P_g$, $S_g$, $W_m$, as carteiras de cada grupo e as observações da geração.

## Regras de governança

- **Alçada:** a meta anual de cada grupo pode variar até ±`percentual_max_variacao_gn` sobre a sugerida. Fora
  disso a célula fica vermelha e o salvamento é bloqueado (no cliente e no servidor).
- **Soma zero:** o rascunho pode ser salvo com saldo, mas o envio e a validação exigem que, em todos os pares
  da agência, o total distribuído seja exatamente a meta da Matriz, sem violações e com a estrutura de grupos atualizada.
- **Redistribuir diferença:** rateia o saldo entre os grupos não travados (🔓), proporcional à sugestão e
  limitado à alçada de cada um. Grupos editados manualmente ficam travados automaticamente.
- **Fluxo da agência no ciclo:** *Rascunho* (agência distribui; o GRD também pode ajustar) → *Enviada* (só o GRD
  ajusta, valida ou devolve com motivo) → *Validada* (bloqueia edição, regeração e reimportação de metas até o
  planejamento reabrir). O GRD pode validar direto um rascunho — inclusive a sugestão do modelo sem ajustes.
- Exclusões com vínculos são bloqueadas; use a inativação. GRD com agências, gerente com grupos e grupo com
  carteiras não podem ser inativados antes de transferir os vínculos.

## Vínculos e histórico

As trocas **carteira → grupo**, **grupo → gerente de negócios** e **agência → GRD** são registradas com data de
vigência (início inclusivo, fim exclusivo), informada no formulário ou na coluna `data_vigencia` da importação.
O grupo de carteira tem, no formulário, a seleção das carteiras ativas da agência e do segmento: marcar uma
carteira de outro grupo a transfere; desmarcar retira do grupo. O GRD tem o botão **Agências**, usado na
promoção ou no desligamento. Cada cadastro mostra o seu **Histórico** de vínculos.

**Exportar para Power BI** gera (XLSX ou CSV) as bases de vínculos com vigência, o realizado mensal por grupo
(atribuído ao grupo e ao gerente vigentes no último dia de cada mês) e as metas mensais por grupo — para
analisar o desempenho do grupo independente do gerente e a trajetória de cada gerente pelos grupos e carteiras.

## Importação

Layouts (modelos CSV disponíveis na tela): metas (`ano_ciclo, codigo_filial, codigo_segmento, codigo_produto,
valor_meta_anual`), histórico (`ano_mes, codigo_filial, codigo_carteira, codigo_produto, valor_realizado,
quantidade_realizada`) e posição (`data_base, codigo_carteira, codigo_segmento, qtd_associados,
volume_carteira_atual, indice_inadimplencia`). O realizado é importado por carteira e somado no grupo. CSV com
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
`matricula_grd`, `grupo_carteira` pelo nome — desambiguado pela agência da linha) e enums aceitam o código ou o
rótulo (`PORTE_III` ou `Porte III`). A linha **inclui** um registro novo ou **atualiza** o existente pela chave
natural (código; para grupos, agência + nome). Em atualizações, colunas não mapeadas ou células vazias mantêm o
valor atual. Cada linha passa pelas mesmas validações e regras do formulário, em um savepoint próprio; a
validação simulada executa a carga numa transação desfeita ao final, então o resultado mostrado é exatamente o
da carga real.

## Dados de exemplo

2 agências sob o mesmo GRD (e um segundo GRD sem agências), 3 segmentos (PF Varejo, PJ Micro, Agronegócio),
5 gerentes, 8 grupos, 15 carteiras (uma ainda sem grupo), 4 produtos (Crédito Pessoal, RDC — estoque, Seguro de
Vida — quantidade, Consórcio Auto), 24 meses de histórico (out/2024–set/2026), posição em 30/09/2026 e metas da
Matriz do ciclo 2027. O botão "Recarregar dados de exemplo" no Painel restaura esse estado.

## Acesso e perfis

O login é feito pelo **Microsoft Entra ID** (OpenID Connect, fluxo de código com PKCE). O perfil e o escopo de
cada pessoa são definidos na tela **Usuários e acessos**:

| Perfil | Pode |
|---|---|
| Administrador | Tudo, inclusive usuários e auditoria |
| Planejador master | Parâmetros, metas da Matriz, cadastros, cargas e exportação; acompanha todas as agências (Mesa somente leitura) e reabre agências validadas |
| GRD | Nas agências sob a sua gestão: ajusta a distribuição (no rascunho ou enviada), valida ou devolve |
| Planejador agência | Distribui as metas das agências vinculadas a ele e envia para a validação do GRD; não vê as demais |

As permissões são verificadas pelo servidor em cada rota (`src/acesso.js`) e a etapa do fluxo restringe a
edição (`src/mesa.js`). Login, tentativas negadas e toda alteração ficam na auditoria. Sem `config.json`
(desenvolvimento), o login é **simulado**: a tela `/auth/login` lista os usuários de exemplo (um de cada perfil)
e só funciona com o servidor escutando em `127.0.0.1`. Configuração do Entra ID e do HTTPS:
[INSTALACAO.md](INSTALACAO.md), seções 4 e 6.

A aparência (claro, escuro ou padrão do sistema) é escolhida no menu lateral e fica salva no navegador.
