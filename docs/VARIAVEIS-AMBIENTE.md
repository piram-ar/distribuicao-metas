# Variáveis de ambiente

A aplicação lê a configuração das variáveis de ambiente (`src/config.js`). `APP_ENV` define o ambiente e os
padrões das demais variáveis.

| Onde | Arquivo | Quem carrega |
|---|---|---|
| Produção (Linux) | `/etc/distribuicao-metas/metas.env` (root:metas, 640) | systemd (`EnvironmentFile`) e o `metas-admin` |
| Desenvolvimento | `.env` na raiz do projeto (copie de `.env.exemplo`; fica fora do git) | `npm start`, `npm run seed`, `npm run backup` e `npm run usuarios` |
| Windows (instalador antigo) | `config.json` na pasta da aplicação | a própria aplicação; as variáveis de ambiente têm precedência |

Formato do arquivo: `NOME=valor`, uma variável por linha, sem aspas e sem `export`. Comentários só em linhas
próprias (`# ...`), porque o systemd não aceita comentário no fim da linha. Depois de alterar o arquivo de
produção, reinicie: `sudo systemctl restart distribuicao-metas`.

## Ambiente

| Variável | development (padrão) | production | Descrição |
|---|---|---|---|
| `APP_ENV` | `development` | `production` | Ambiente. Sem a variável, vale `production` se existir `config.json` (instalação Windows) e `development` caso contrário. `NODE_ENV` é aceito como alternativa. |

`production` muda os padrões: não carrega nem permite recarregar dados de exemplo, não aceita o login simulado,
exige `PUBLIC_URL` e o banco (`DB_CLIENT=mysql` com as variáveis `DB_*`, ou `DB_PATH` para SQLite), e o
`npm run seed` é recusado. Um servidor de homologação usa
`APP_ENV=production` com outro `metas.env` (outro endereço e outro banco); se quiser dados de exemplo nele, ligue
`SEED_EXAMPLE_DATA` e `ALLOW_EXAMPLE_RELOAD`.

## Servidor

| Variável | Padrão | Descrição |
|---|---|---|
| `HOST` | `127.0.0.1` | Interface em que o Node escuta. Atrás do Apache, mantenha `127.0.0.1` (o Node não fica exposto na rede). |
| `PORT` | `3000` | Porta HTTP do Node. Deve ser a mesma do `ProxyPass` no Apache. |
| `PUBLIC_URL` | — (**obrigatória em production**) | Endereço público, ex.: `https://metas.cooperativa.com.br`. Precisa ser `https://` (exceto `localhost`). Pode terminar numa subpasta (ex.: `https://apps.cooperativa.com.br/metas`): a aplicação passa a responder só dentro dela, com os cookies restritos a ela (docs/APACHE.md, passo 3B). Com `https`, o cookie de sessão sai com `Secure` e a aplicação envia HSTS. |
| `TRUST_PROXY` | `false` | `true` quando há um proxy reverso (Apache) na frente: o IP registrado na auditoria passa a ser o último endereço do `X-Forwarded-For`, que é o que o Apache acrescentou. Não ligue sem proxy, senão o IP pode ser forjado pelo navegador. |
## Banco de dados

| Variável | Padrão | Descrição |
|---|---|---|
| `DB_CLIENT` | `sqlite` | `mysql` em produção (servidor MySQL 8.0 separado; ver [MYSQL.md](MYSQL.md)) ou `sqlite` (desenvolvimento, testes, servidor único). |
| `DB_PATH` | `data/metas.db` | Só com `sqlite`: caminho do arquivo. Em produção com SQLite é obrigatória e fica fora da pasta da aplicação (`/var/lib/distribuicao-metas/metas.db`). |

Com `DB_CLIENT=mysql`:

| Variável | Padrão | Descrição |
|---|---|---|
| `DB_HOST` | — (**obrigatória**) | Nome ou IP do servidor MySQL. Com TLS verificado, deve ser o nome que consta no certificado. |
| `DB_PORT` | `3306` | Porta do MySQL. |
| `DB_NAME` | — (**obrigatória**) | Schema criado vazio pelo DBA (letras, números e `_`). A aplicação cria as tabelas. |
| `DB_USER` | — (**obrigatória**) | Usuário da aplicação no MySQL (permissões em MYSQL.md, seção 2). |
| `DB_PASSWORD` | — (**obrigatória**, ou `DB_PASSWORD_FILE`) | Senha do usuário. Fica só no `metas.env` (640); nunca na linha de comando. |
| `DB_PASSWORD_FILE` | — | Alternativa a `DB_PASSWORD`: arquivo que contém só a senha (ex.: `/etc/distribuicao-metas/db-senha`, 640). |
| `DB_SSL` | `false` | `true` cifra a conexão com TLS (recomendado: o banco está em outro servidor). |
| `DB_SSL_CA` | — | Certificado (PEM) da CA que assinou o certificado do MySQL, para CA interna ou certificado autoassinado. |
| `DB_SSL_VERIFY` | `true` | `true` confere a CA e o nome do servidor; `ca` confere só a CA (certificado gerado pelo próprio MySQL); `false` só cifra, sem conferir a identidade (provisório). |
| `DB_POOL_SIZE` | `10` | Máximo de conexões simultâneas ao MySQL. |

Na subida, a aplicação cria ou atualiza as tabelas e registra a versão do esquema em `metas_esquema`. Se a
conexão falhar, o serviço não sobe e o log explica o motivo (MYSQL.md, seção 5).

## Login e sessão

| Variável | Padrão | Descrição |
|---|---|---|
| `AUTH_MODE` | dev: `simulado` · prod: `local` | `local` = usuário e senha cadastrados na aplicação · `entra` = Microsoft Entra ID · `simulado` = escolher o usuário numa lista, sem senha (só em development e com `HOST=127.0.0.1`) · `desativado` = sem login (não use). `AUTH_MODO` é aceito como nome antigo. |
| `SESSION_HOURS` | `10` | Duração máxima da sessão, em horas. |
| `SESSION_IDLE_MINUTES` | `120` | Encerra a sessão depois desse tempo sem uso, em minutos. |
| `PASSWORD_MIN_LENGTH` | `10` | Tamanho mínimo da senha escolhida pelo usuário (mínimo aceito: 8). Além disso, a senha precisa ter letras e números e não pode conter o login nem o nome. |
| `LOGIN_MAX_FAILURES` | `5` | Erros de senha seguidos que bloqueiam a conta. |
| `LOGIN_LOCK_MINUTES` | `15` | Duração do bloqueio, em minutos. O administrador desbloqueia na hora gerando uma nova senha temporária. |
| `LOGIN_IP_MAX_FAILURES` | `100` | Falhas de login vindas do mesmo endereço IP em 15 minutos que ligam a trava do endereço; `0` desliga. Com a trava ligada, quem erra a senha recebe 429, mas a senha certa de um usuário ativo e não bloqueado sempre entra. Numa rede com NAT ou proxy corporativo todos chegam pelo mesmo endereço: por isso o limite é alto. |
| `LOGIN_IP_ISENTOS` | vazio | Endereços e faixas fora da trava por IP, separados por vírgula (ex.: `10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16` ou o IP de saída do proxy corporativo). O bloqueio da conta continua valendo para eles. |

Somente com `AUTH_MODE=entra`:

| Variável | Descrição |
|---|---|
| `ENTRA_TENANT_ID` | ID do locatário (Directory/tenant ID). |
| `ENTRA_CLIENT_ID` | ID do aplicativo registrado (Application/client ID). |
| `ENTRA_CLIENT_SECRET` | Segredo do cliente. Fica só no `metas.env` (permissão 640); nunca no repositório nem na linha de comando. |
| `ENTRA_ADMINS` | Logins (UPN), separados por vírgula, cadastrados como administradores na primeira subida. |

## Dados de exemplo

| Variável | development | production | Descrição |
|---|---|---|---|
| `SEED_EXAMPLE_DATA` | `true` | `false` | Com o banco vazio, carrega os dados de exemplo na subida. |
| `ALLOW_EXAMPLE_RELOAD` | `true` | `false` | Mostra no Painel o botão "Recarregar dados de exemplo", que **apaga** o banco. |

Valores booleanos aceitos: `true`/`false`, `1`/`0`, `sim`/`nao`, `on`/`off`. Valor inválido impede a subida,
com a mensagem no log. O mesmo vale para números inválidos e para combinações proibidas: por exemplo, login
simulado em produção ou `PUBLIC_URL` sem HTTPS.

## Equivalência com o config.json (Windows)

| config.json | Variável |
|---|---|
| `porta` / `host` / `dbPath` | `PORT` / `HOST` / `DB_PATH` |
| `confiarProxy` | `TRUST_PROXY` |
| `carregarDadosExemplo` / `permitirRecarregarExemplo` | `SEED_EXAMPLE_DATA` / `ALLOW_EXAMPLE_RELOAD` |
| `auth.modo` / `auth.urlPublica` | `AUTH_MODE` / `PUBLIC_URL` |
| `auth.sessaoHoras` / `auth.inatividadeMinutos` | `SESSION_HOURS` / `SESSION_IDLE_MINUTES` |
| `auth.tenantId` / `auth.clientId` / `auth.clientSecret` / `auth.administradores` | `ENTRA_TENANT_ID` / `ENTRA_CLIENT_ID` / `ENTRA_CLIENT_SECRET` / `ENTRA_ADMINS` |
| `https.pfx` / `https.senha` | (só no config.json; no Linux o HTTPS fica no Apache) |
