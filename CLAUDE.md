# Memória do projeto — Distribuição e Desdobramento de Metas

Este arquivo guarda o contexto e as decisões que não ficam óbvias lendo o código. Leia antes de alterar o
projeto e atualize-o junto com qualquer mudança de regra, arquitetura ou processo. O histórico de versões e
das decisões está em [docs/HISTORICO.md](docs/HISTORICO.md); o usuário final usa o [README](README.md) e a TI o
[INSTALACAO.md](INSTALACAO.md).

## O que é

Aplicação web para cooperativas de crédito. A Matriz define metas anuais por Agência × Segmento × Produto
(Top-Down); o planejador de cada agência as distribui mês a mês entre os **grupos de carteira** (Bottom-Up) e o
GRD (Gerente Regional de Desenvolvimento) valida. Motor de sugestão baseado em histórico e tamanho, com alçada.

Hierarquia que deve ser sempre respeitada: **cooperativa → agências → segmentos → grupos de carteira →
carteiras → associados → produtos**. O gerente de negócios atua sobre grupos de carteira; a distribuição da meta
e o acompanhamento dos resultados são sempre no nível do grupo. No código e no banco a agência ainda se chama
`filial` (`filiais`, `filial_id`, `codigo_filial`); na interface o termo é **agência**.

Destino: uma VM Windows Server da cooperativa, acessada pela rede interna, com login pelo Microsoft Entra ID.

## Comandos

```powershell
npm.cmd start         # dev: http://127.0.0.1:3000, dados de exemplo e login simulado
npm.cmd test          # todos os testes (node --test); precisam passar antes de empacotar
npm.cmd run seed      # recria data/metas.db com os dados de exemplo
npm.cmd run empacotar # roda os testes e gera dist/distribuicao-metas-<versão>.zip + .sha256
```

Use `npm.cmd` (não `npm`) no PowerShell: a política de execução da máquina de desenvolvimento bloqueia o
`npm.ps1`. Não altere a política de execução; `iniciar-local.cmd` também sobe o servidor. Para testar a
interface, use o login simulado (um usuário de exemplo por perfil) e recarregue a página inteira ao trocar de
usuário (a SPA não recarrega só com mudança de hash).

## Princípios que não devem ser quebrados

- **Zero dependências npm.** Só Node.js (22.13+, alvo 24 LTS) com o SQLite embutido (`node:sqlite`). A única
  biblioteca de terceiros é o SheetJS, embutido em `public/vendor/xlsx.mjs` (com a licença ao lado), para a
  aplicação funcionar sem internet. Não adicione pacotes sem decisão explícita.
- **Sem etapa de build.** O front-end é uma SPA em JavaScript puro (módulos ES, roteador por hash) servida de
  `public/`.
- **Precisão decimal:** todo valor monetário/quantidade é inteiro escalado por 100; percentuais em pontos-base.
  Pesos são floats que só definem proporções; as somas fecham pelo método dos maiores restos (Largest
  Remainder). A comparação de alçada usa `BigInt`. Nunca some floats de dinheiro.
- **Mesmo motor nos dois lados:** `shared/engine.js` e `shared/numeros.js` rodam no navegador (validação em
  tempo real) e no servidor (revalidação ao salvar, enviar e validar). Regra de cálculo nova vai em `shared/`.
- **Integridade referencial:** exclusão com vínculos é bloqueada; use a inativação lógica.
- **Vínculos têm histórico:** toda troca carteira → grupo, grupo → gerente e agência → GRD passa por
  `registrarVinculo` (`src/vinculos.js`). Nunca altere `carteiras.grupo_carteira_id`, `grupos_carteira.gerente_id`
  ou `filiais.grd_id` direto em SQL fora dela.
- **O servidor é a autoridade de acesso.** Toda rota declara a permissão em `src/api.js` e a etapa do fluxo é
  conferida em `exigirEdicao` (`src/mesa.js`); a interface só esconde o que o perfil não pode usar.
- **Cores só por variáveis CSS** (`public/styles.css`): o tema escuro redefine os tokens em
  `:root[data-tema="escuro"]` e em `@media (prefers-color-scheme: dark)`. Cor fixa nova quebra o tema escuro.

## Arquitetura

| Camada | Arquivos |
|---|---|
| Motor de cálculo (compartilhado) | `shared/engine.js`, `shared/numeros.js` |
| Banco: schema, migrações, transações | `src/db.js` |
| Cadastros genéricos e importação de cadastros | `src/entidades.js`, `src/cadastros.js` |
| Vínculos com vigência | `src/vinculos.js` |
| Importação de metas, histórico e posição | `src/importacao.js` |
| Sugestão por grupo, mesa, travas e fluxo de validação | `src/mesa.js` |
| Exportação para o Power BI | `src/exportacao.js` |
| Perfis, permissões, usuários e auditoria | `src/acesso.js` |
| Login (Entra ID / simulado), sessões, OIDC | `src/auth.js`, `src/oidc.js` |
| Configuração | `src/config.js` |
| API HTTP e servidor | `src/api.js`, `server.js` |
| Interface | `public/index.html`, `public/js/*.js` (tema em `public/js/tema.js`), `public/styles.css` |
| Instalação no Windows Server | `scripts/*.ps1`, `empacotar.ps1` |
| Testes | `test/*.test.js` |

### Banco

- Schema em `SCHEMA` (`src/db.js`), com `CREATE TABLE IF NOT EXISTS`, e versão em `PRAGMA user_version`
  (`VERSAO_ESQUEMA`, hoje 2). Mudança que altera CHECK ou remove coluna exige migração com reconstrução de
  tabela (ver `migrarParaV2`: renomeia com `legacy_alter_table = ON`, recria pelo SCHEMA, copia, apaga, confere
  `foreign_key_check`). Coluna nova simples vai em `COLUNAS_NOVAS`. Toda migração ganha um teste com um banco no
  formato antigo (`test/vinculos.test.js`).
- `transacao()` vira savepoint quando já há transação aberta (a importação de cadastros roda linha a linha em
  savepoints dentro de uma transação).
- O banco fica em `data\metas.db` dentro da pasta de instalação (`dbPath` no `config.json`); o instalador
  preserva `data\` nas atualizações. No repositório, `data/` está no `.gitignore`.

### Distribuição por grupo (v1.2)

- Recebem meta os grupos **ativos** do par agência + segmento com ao menos uma carteira ativa. Histórico e
  tamanho do grupo = soma das carteiras que o compõem **hoje** (a composição vigente é a melhor previsão).
  Carteiras sem grupo não recebem meta e aparecem como observação.
- `distribuicao_itens` guarda o gerente e a composição (`carteiras_json`) da geração; mudanças de grupo,
  composição, gerente ou meta marcam a sugestão como desatualizada (pendência que impede enviar/validar).
- Fluxo por agência e ciclo (`fluxo_filial` + `fluxo_eventos`): RASCUNHO → ENVIADA (agência) → VALIDADA (GRD);
  DEVOLVER (GRD, motivo obrigatório) volta para RASCUNHO; REABRIR (planejamento) volta VALIDADA para RASCUNHO.
  Sem linha em `fluxo_filial` = RASCUNHO. O GRD pode validar direto um rascunho. Enviar exige agência com GRD.
- Para análise no tempo, o realizado (importado por carteira) é atribuído ao grupo e ao gerente vigentes no
  último dia de cada mês (`src/exportacao.js`). Vigência: início inclusivo, fim exclusivo, sem data futura; troca
  no mesmo dia do início do vínculo atual o substitui (correção).

### Acesso

- Modos (`auth.modo`): `entra` (produção), `simulado` (dev; só com host loopback; escolhe um usuário de
  exemplo) e `desativado` (sem login, todos são administrador; instalações antigas sem a seção `auth`).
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
- Cabeçalhos de segurança (CSP restritiva, X-Frame-Options DENY, HSTS com https) em `server.js`. Não use
  scripts inline nem CDNs: a CSP bloqueia (por isso o tema é aplicado por `public/js/tema.js`, script externo).

| Permissão | Administrador | Planejador master | GRD | Planejador agência |
|---|:-:|:-:|:-:|:-:|
| Painel e Mesa (consulta) | todas | todas | agências sob gestão | agências vinculadas |
| Mesa: editar no rascunho | ✓ | — | ✓ | ✓ |
| Enviar para validação | ✓ | — | — | ✓ |
| Editar enviada, validar, devolver | ✓ | — | ✓ | — |
| Reabrir agência validada | ✓ | ✓ | — | — |
| Metas, parâmetros, cadastros, importação, exportação | ✓ | ✓ | — | — |
| Usuários, auditoria, recarga de exemplo | ✓ | — | — | — |

## Implantação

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

- Repositório público: <https://github.com/piram-ar/distribuicao-metas>. Commits com o e-mail noreply do
  GitHub; não coloque e-mails pessoais, caminhos locais, dados reais da cooperativa nem segredos no repositório.
- Fluxo de versão: atualizar `version` no `package.json` → atualizar `INSTALACAO.md`/README e
  `docs/HISTORICO.md` → `npm.cmd run empacotar` → commit → tag e Release `v<versão>` com o `.zip` e o `.sha256`
  (o pacote não vai para o Git; `dist/` está no `.gitignore`). Commit, push e Release só com o pedido do usuário.
- Release no GitHub: `gh release create v<versão> dist/distribuicao-metas-<versão>.zip dist/distribuicao-metas-<versão>.zip.sha256`.
  O `gh` está em `C:\Program Files\GitHub CLI\gh.exe`.

## Pendências conhecidas

- O `instalar.ps1` ainda não rodou de ponta a ponta numa VM (só validação de sintaxe e testes parciais).
- O login com um tenant real do Entra ID não foi testado (apenas cliente simulado e descoberta OIDC real).
- O caminho HTTPS com `.pfx` no Node não foi exercitado.
- O registro do aplicativo no Entra ID, o DNS, o certificado e a VM dependem da TI da cooperativa (ver
  INSTALACAO.md, seções 4 e 5).
- Não há tela de acompanhamento do realizado × meta por grupo: a análise está prevista no Power BI, a partir das
  bases de **Exportar para Power BI**.
- A carga mensal do realizado continua sendo por arquivo (Importação de dados → Histórico).
