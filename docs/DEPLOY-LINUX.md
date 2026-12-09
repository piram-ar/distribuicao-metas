# Deploy em produção — Rocky Linux 9.4 com Apache e MySQL

Passo a passo para colocar a Distribuição de Metas em produção num servidor Rocky Linux 9 (testado para 9.4) que
já tem o Apache (httpd), com o banco num servidor **MySQL 8.0** separado. Guias complementares:
- [MYSQL.md](MYSQL.md): o que o DBA prepara no MySQL;
- [APACHE.md](APACHE.md): proxy reverso HTTPS;
- [VARIAVEIS-AMBIENTE.md](VARIAVEIS-AMBIENTE.md): cada variável de configuração.

```
Navegador ──HTTPS 443──▶ Apache (TLS, proxy reverso) ──HTTP──▶ Node.js 127.0.0.1:3000 ──TLS 3306──▶ MySQL 8.0
                         /etc/httpd/conf.d/                    serviço systemd                     (servidor do DBA)
                                                              usuário "metas"
```

Sem servidor de banco, a aplicação também roda com SQLite no próprio servidor (`DB_CLIENT=sqlite`, arquivo em
`/var/lib/distribuicao-metas`, com backup diário local). Os passos indicam o que muda nesse caso.

## 1. Requisitos

| Item | Requisito |
|---|---|
| Sistema | Rocky Linux 9.x x86_64 (ou RHEL/Alma 9) com systemd |
| Runtime | **Node.js 22.13 ou superior** (recomendado: Node.js 24 LTS). O driver do MySQL já vai no pacote. |
| Banco | MySQL 8.0.16+ (homologado na 8.0.46) em servidor próprio, com schema vazio e usuário criados pelo DBA ([MYSQL.md](MYSQL.md)) |
| Web | Apache httpd 2.4 com `mod_ssl`, `mod_proxy`, `mod_proxy_http` e `mod_headers` |
| Certificado | Certificado TLS para o nome do sistema (ex.: `metas.cooperativa.com.br`) e o registro DNS apontando para o servidor |
| Recursos | 1 vCPU e 1 GB de RAM livres para a aplicação |
| Ferramentas | `tar`, `xz`, `curl` (já vêm no Rocky; se faltar: `sudo dnf install -y tar xz curl`) |

### E o Python 3.9?

A aplicação **não usa Python**: o servidor é Node.js, e a única dependência (o driver `mysql2`) já vai dentro do
pacote. O Python 3.9.19 do sistema não é usado nem alterado; não é preciso venv, `requirements.txt`, `uv` nem
`npm install` no servidor.

O papel que o `uv` teria (um runtime mais novo isolado, sem mexer no do sistema) é cumprido pelo Node.js oficial
em `/opt`. O Node.js é um binário único, extraído em `/opt/node-vXX`, com um link `/opt/nodejs`. Ele não substitui
nada do sistema, não usa repositórios extras e é removido apagando a pasta.

## 2. Instalar o Node.js

Escolha **uma** das opções.

### Opção A — Node.js incluído no pacote (servidor sem internet)

Na máquina de desenvolvimento, baixe de <https://nodejs.org/dist/latest-v24.x/> o arquivo
`node-v24.X.Y-linux-x64.tar.xz` e gere o pacote com ele:

```bash
npm run build -- --node C:\Downloads\node-v24.X.Y-linux-x64.tar.xz
```

O `instalar.sh` extrai o Node.js do pacote em `/opt` sozinho. Pule para o passo 3.

### Opção B — Node.js oficial baixado no servidor (recomendada se houver internet)

```bash
cd /tmp
BASE=https://nodejs.org/dist/latest-v24.x
curl -fsSLO "$BASE/SHASUMS256.txt"
ARQ=$(grep -oE 'node-v24\.[0-9]+\.[0-9]+-linux-x64\.tar\.xz' SHASUMS256.txt | head -1)
curl -fsSLO "$BASE/$ARQ"
sha256sum -c --ignore-missing SHASUMS256.txt      # deve mostrar: <arquivo>: OK
sudo tar -xJf "$ARQ" -C /opt --no-same-owner
sudo ln -sfn "/opt/${ARQ%.tar.xz}" /opt/nodejs
/opt/nodejs/bin/node --version                    # v24.x.y
```

Se o servidor sai para a internet por proxy, antes: `export https_proxy=http://proxy.cooperativa:3128`.

### Opção C — Pacote do Rocky Linux (AppStream)

```bash
dnf module list nodejs
```

Use esta opção só se aparecer o stream **22** (ou maior) e a versão instalada for 22.13 ou superior:

```bash
sudo dnf module enable -y nodejs:22 && sudo dnf install -y nodejs && node --version
```

No Rocky 9.4 normalmente só há os streams 18 e 20, que **não servem** (não têm `node:sqlite`, usado em
desenvolvimento e na cópia de bancos SQLite). Nesse caso, use a opção A ou B.

## 3. Gerar e levar o pacote ao servidor

Na máquina de desenvolvimento (Windows ou Linux), na pasta do projeto:

```bash
npm run build
```

O comando roda os testes e gera `dist/distribuicao-metas-<versão>-linux.tar.gz` e o `.sha256`. Leve o pacote ao
servidor por uma das formas abaixo.

### 3.1 Baixar da Release no GitHub

Com o repositório **público**, baixe direto:

```bash
VERSAO=v1.6.0
BASE=https://github.com/piram-ar/distribuicao-metas/releases/download/$VERSAO
curl -fsSLO "$BASE/distribuicao-metas-${VERSAO#v}-linux.tar.gz"
curl -fsSLO "$BASE/distribuicao-metas-${VERSAO#v}-linux.tar.gz.sha256"
```

Se o repositório estiver **privado** (o GitHub responde 404 ao download acima), o download exige um token de
acesso, só de leitura e só deste repositório:

**Criar o token** (uma vez, no navegador, logado na conta dona do repositório):

1. GitHub → foto do perfil → **Settings** → **Developer settings** → **Personal access tokens** →
   **Fine-grained tokens** → **Generate new token**.
2. **Token name**: `servidor-metas`. **Expiration**: por exemplo, 90 dias (anote para renovar).
3. **Repository access**: *Only select repositories* → `piram-ar/distribuicao-metas`.
4. **Permissions** → *Repository permissions* → **Contents: Read-only**. Nada mais.
5. **Generate token** e copie o valor (`github_pat_...`). Ele só aparece uma vez.

**Guardar o token no servidor**, num arquivo só do root (o valor não fica no histórico do shell nem na lista de
processos):

```bash
sudo install -m 600 /dev/null /root/github-metas.cabecalho
sudo vi /root/github-metas.cabecalho
```

O arquivo deve ter uma única linha: `Authorization: Bearer github_pat_...`.

**Baixar uma versão** (troque `VERSAO`):

```bash
VERSAO=v1.6.0
REPO=piram-ar/distribuicao-metas
cd /tmp
sudo curl -fsSL -H @/root/github-metas.cabecalho -H "Accept: application/vnd.github+json" \
  "https://api.github.com/repos/$REPO/releases/tags/$VERSAO" -o release.json
for ARQ in "distribuicao-metas-${VERSAO#v}-linux.tar.gz" "distribuicao-metas-${VERSAO#v}-linux.tar.gz.sha256"; do
  URL=$(python3 -c "import json,sys; print(next(a['url'] for a in json.load(open('release.json'))['assets'] if a['name']==sys.argv[1]))" "$ARQ")
  sudo curl -fsSL -H @/root/github-metas.cabecalho -H "Accept: application/octet-stream" -o "$ARQ" "$URL"
done
sudo rm -f release.json
```

O `python3` usado aqui é o do próprio Rocky, só para ler a resposta JSON da API. Erro **404** significa token sem
acesso a este repositório ou versão inexistente; erro **401**, token expirado ou digitado errado.

**Código-fonte** (se precisar dele no servidor): `git clone https://github.com/piram-ar/distribuicao-metas.git`.
O git pede usuário (`piram-ar`) e senha: cole o token como senha.

Quando o token expirar, gere outro (mesmos passos) e troque a linha do arquivo. Se ele vazar, apague-o em
**Fine-grained tokens** → **Delete**.

### 3.2 Copiar da sua máquina

`scp dist/distribuicao-metas-1.6.0-linux.tar.gz* usuario@servidor:/tmp/`. Para as atualizações, o
`npm run deploy` faz a cópia e a instalação de uma vez (seção 8.1).

### 3.3 Conferir e extrair

No servidor, confira e extraia:

```bash
cd /tmp
sha256sum -c distribuicao-metas-1.6.0-linux.tar.gz.sha256     # deve mostrar: OK
tar -xzf distribuicao-metas-1.6.0-linux.tar.gz --no-same-owner
cd distribuicao-metas-1.6.0
```

## 4. Instalar

Antes, o DBA prepara o MySQL: schema vazio, usuário, rede e TLS ([MYSQL.md](MYSQL.md), seções 2 a 4). Com isso em
mãos:

```bash
sudo bash deploy/instalar.sh --url https://metas.cooperativa.com.br
```

Use o nome DNS real, que é o mesmo do certificado e do `ServerName` no Apache. Na primeira execução o script cria
`/etc/distribuicao-metas/metas.env` e para, pedindo os dados do MySQL. Preencha no arquivo `DB_HOST`, `DB_NAME`,
`DB_USER`, `DB_PASSWORD` e o TLS (`DB_SSL_CA` e `DB_SSL_VERIFY`; [MYSQL.md](MYSQL.md), seções 3 e 5) e rode de
novo:

```bash
sudo vi /etc/distribuicao-metas/metas.env
sudo bash deploy/instalar.sh
```

Com SQLite, troque as linhas `DB_*` do arquivo por `DB_CLIENT=sqlite` e
`DB_PATH=/var/lib/distribuicao-metas/metas.db`.

O script:

1. verifica o Node.js (22.13+ com `node:sqlite`). Se ele estiver em outro lugar, informe com `--node /caminho/bin/node`;
2. cria o usuário de serviço `metas` (sem shell e sem senha);
3. cria as pastas e o arquivo de variáveis `/etc/distribuicao-metas/metas.env`, com o `PUBLIC_URL` informado;
4. copia a aplicação (com o driver do MySQL) para `/opt/distribuicao-metas/releases/<versão>` e aponta o link
   `current` para ela;
5. instala e inicia o serviço `distribuicao-metas` e o comando `metas-admin`. Com SQLite, ativa também o backup
   diário (`distribuicao-metas-backup.timer`);
6. confere se a aplicação responde em `http://127.0.0.1:3000/api/saude` (com a subpasta do `PUBLIC_URL`, se houver:
   `http://127.0.0.1:3000/metas/api/saude`).

Na primeira subida com MySQL, a aplicação cria as tabelas. O log (`journalctl -u distribuicao-metas`) mostra
`Tabelas criadas no MySQL (esquema versão 1)`; se a conexão falhar, mostra o motivo ([MYSQL.md](MYSQL.md),
seção 5).

| Caminho | Conteúdo | Dono / permissão |
|---|---|---|
| `/opt/distribuicao-metas/releases/<versão>/` | Aplicação (somente leitura para o serviço) | root, 755 |
| `/opt/distribuicao-metas/current` | Link para a versão ativa | root |
| `/etc/distribuicao-metas/metas.env` | Variáveis de ambiente, inclusive a senha do MySQL | root:metas, 640 |
| Servidor MySQL, schema `DB_NAME` | Banco de dados (tabelas criadas pela aplicação) | DBA |
| `/var/lib/distribuicao-metas/` | Só com SQLite: `metas.db` e `backups/` (30 dias) | metas, 750 |
| `/etc/systemd/system/distribuicao-metas*.{service,timer}` | Serviço e backup | root, 644 |
| `/usr/local/bin/metas-admin` | Administração de usuários e cópia de banco pelo terminal | root, 755 |

Os logs da aplicação vão para o journald: `journalctl -u distribuicao-metas`.

## 5. Revisar as variáveis de ambiente

```bash
sudo vi /etc/distribuicao-metas/metas.env
sudo systemctl restart distribuicao-metas
```

Os valores do modelo já são os de produção: `APP_ENV=production`, `AUTH_MODE=local`, `HOST=127.0.0.1`,
`TRUST_PROXY=true` e `DB_CLIENT=mysql` com TLS. Ajustam-se `PUBLIC_URL` (nome próprio, como
`https://metas.cooperativa.com.br`, ou subpasta de um nome compartilhado, como `https://apps.cooperativa.com.br/metas`),
a conexão com o MySQL (`DB_*`), `PORT`
(se a 3000 estiver em uso; mude também no Apache) e as regras de sessão e senha. Se alguma variável estiver
errada, o serviço não sobe e o motivo aparece em `journalctl -u distribuicao-metas -n 20`.

## 6. Publicar no Apache

Resumo (detalhes e solução de problemas em [APACHE.md](APACHE.md)):

```bash
sudo dnf install -y mod_ssl
sudo cp deploy/apache/distribuicao-metas.conf /etc/httpd/conf.d/
sudo vi /etc/httpd/conf.d/distribuicao-metas.conf        # nome do servidor e certificados
sudo setsebool -P httpd_can_network_connect 1             # SELinux: Apache pode conectar ao Node
sudo apachectl configtest && sudo systemctl reload httpd
sudo firewall-cmd --permanent --add-service=https --add-service=http && sudo firewall-cmd --reload
```

Numa **subpasta** de um nome que já atende outros sistemas (`PUBLIC_URL=https://apps.cooperativa.com.br/metas`),
não se cria `VirtualHost`: copie `deploy/apache/distribuicao-metas-subpasta.inc` para `/etc/httpd/conf.d/` e
inclua-o no `VirtualHost *:443` existente ([APACHE.md](APACHE.md), passo 3B).

## 7. Primeiro administrador e usuários

O login é feito com **usuário e senha cadastrados na aplicação**. Ninguém se cadastra sozinho: o administrador
cria cada usuário.

1. Crie o primeiro administrador no terminal do servidor:

   ```bash
   sudo metas-admin criar-admin ana.souza "Ana Souza"
   ```

   O comando mostra uma **senha temporária** (ex.: `xWnH-L23Q-vjD7`), uma única vez.
2. Acesse `https://metas.cooperativa.com.br`, entre com o login e a senha temporária. O sistema obriga a definir
   uma senha pessoal antes de liberar qualquer tela.
3. Em **Usuários e acessos → Novo usuário**, cadastre as pessoas (login, nome, perfil, agências ou GRD). Ao
   salvar, a tela mostra a senha temporária daquele usuário. Entregue-a por um canal seguro, por exemplo
   pessoalmente ou por um mensageiro corporativo, nunca no mesmo e-mail que leva o login. Cada um troca a sua no
   primeiro acesso.
4. Esquecimento ou bloqueio: em **Usuários e acessos**, botão **Nova senha** do usuário. Isso gera outra senha
   temporária, desbloqueia a conta e encerra as sessões abertas. Se o próprio administrador perder o acesso:
   `sudo metas-admin redefinir-senha ana.souza`.

Como as senhas são protegidas:
- O banco guarda só o hash **scrypt** (sal aleatório de 16 bytes por senha, N=2¹⁵, r=8, p=1). Nem a senha nem a
  temporária são gravadas em texto ou na auditoria.
- A senha pessoal precisa ter pelo menos `PASSWORD_MIN_LENGTH` caracteres (padrão 10), com letras e números, e
  não pode conter o login nem o nome. Ela é trocada pelo menu lateral → **Alterar senha**.
- Depois de `LOGIN_MAX_FAILURES` erros seguidos (padrão 5), a conta é bloqueada por `LOGIN_LOCK_MINUTES` minutos
  (padrão 15). Há ainda uma trava por endereço IP: `LOGIN_IP_MAX_FAILURES` falhas (padrão 100) a cada 15 minutos.
  Com ela ligada, quem erra a senha recebe "muitas tentativas a partir desta rede", mas a senha certa sempre entra.
  Os endereços de `LOGIN_IP_ISENTOS` (rede interna, saída do proxy) ficam fora dela. O endereço que atinge o limite
  aparece como `IP_BLOQUEADO` na auditoria.
- Na troca de senha (inclusive a temporária do primeiro acesso), a senha atual errada soma nas falhas da conta; no
  bloqueio, a sessão é encerrada.
- A mensagem de erro é a mesma para login inexistente e senha errada. Login, falhas, bloqueios e trocas de senha
  ficam em **Usuários e acessos → Auditoria**.
- Trocar a senha encerra as sessões nos outros computadores. O cookie de sessão é `HttpOnly`, `SameSite=Lax` e
  `Secure`, e o banco guarda só o hash do token.

`sudo metas-admin listar` mostra no terminal os usuários e a situação da senha de cada um (temporária, definida,
bloqueada).

## 8. Atualizar para uma nova versão

**Antes, confirme com o DBA que há um backup recente do MySQL**: a versão nova pode atualizar as tabelas na
primeira subida. O `metas-atualizar` pergunta isso antes de começar. Com `--backup-confirmado`, ele não pergunta.

### 8.1 Em um comando, da máquina que gera o pacote (recomendado)

Uma vez, no `.env` da raiz do projeto (fora do Git), informe o servidor. O usuário precisa ser root ou ter sudo,
e o acesso SSH deve ser por chave (`ssh-copy-id usuario@servidor`):

```
DEPLOY_SSH=usuario@servidor-de-producao
# DEPLOY_SSH_PORTA=22
# DEPLOY_PASTA=/var/tmp
```

A cada versão:

```powershell
npm.cmd run deploy                          # pergunta no servidor se o backup do MySQL foi confirmado
npm.cmd run deploy -- --backup-confirmado   # o DBA já confirmou
```

O comando:
1. roda os testes e gera o pacote (o mesmo do `npm run build`; aceita `--node <runtime>`);
2. envia, por `scp`, o pacote, o `.sha256` e o `metas-atualizar` para `DEPLOY_PASTA`;
3. roda o `metas-atualizar` no servidor (por `ssh`, com `sudo`);
4. apaga os arquivos enviados quando a atualização termina bem. Se falhar, eles ficam no servidor, e a mensagem
   mostra o comando para tentar de novo.

### 8.2 No servidor, com o pacote já copiado

```bash
sudo metas-atualizar /var/tmp/distribuicao-metas-<nova>-linux.tar.gz    # o .sha256 precisa estar ao lado
```

O `metas-atualizar`, instalado em `/usr/local/bin` desde a v1.6.1:
- confere o SHA-256;
- extrai o pacote numa pasta temporária e roda o `instalar.sh`. Ele troca a pasta da aplicação, reinicia o
  serviço e, com SQLite, faz antes o backup do banco;
- confere se a aplicação responde e se a versão no ar é a nova;
- **se a versão nova não subir, volta sozinho para a anterior**;
- apaga a pasta temporária.

O `metas.env` e o banco são mantidos. Ficam guardadas as 3 últimas versões em `releases/`. Na primeira vez que o
`metas-atualizar` ainda não estiver no servidor, use o 8.1, que envia o script junto, ou o caminho antigo:
extraia o pacote e rode `sudo bash deploy/instalar.sh`.

### 8.3 Voltar para a versão anterior

Se a versão nova apresentar problema depois de no ar:

```bash
sudo metas-atualizar --voltar             # a versão mais recente em releases/ que não é a ativa
sudo metas-atualizar --voltar 1.6.0       # uma versão específica (ls /opt/distribuicao-metas/releases/)
```

Se a versão nova alterou as tabelas, restaure também o banco do backup feito antes da atualização. As alterações
feitas depois do backup são perdidas.
- **MySQL**: o DBA restaura o dump no schema, com a aplicação parada ([MYSQL.md](MYSQL.md), seção 7).
- **SQLite**: `sudo -u metas cp /var/lib/distribuicao-metas/backups/metas-<AAAAMMDD-HHMMSS>.db /var/lib/distribuicao-metas/metas.db`.
  O mais recente é o feito antes da atualização: `ls -t /var/lib/distribuicao-metas/backups/ | head -3`.

### 8.4 Pela pipeline do GitLab (deploy a cada push na main)

Passo a passo da configuração (GitLab, runner e servidor): [GITLAB-CI.md](GITLAB-CI.md).

O `.gitlab-ci.yml` da raiz faz, num runner **Rocky Linux** com executor **shell** (bash), numa máquina separada da produção:
- em todo branch que não é a `main`: `npm ci` e os testes;
- na `main`: `npm ci` e o pacote Linux (`deploy/empacotar-linux.mjs`, que só gera o pacote se os testes passarem).
  O pacote fica 30 dias como artefato do job;
- na `main`, com `DEPLOY_SSH` definida: o deploy (`node deploy/publicar.mjs --sem-pacote`), que envia o pacote, o
  `.sha256` e o `metas-atualizar` por `scp` e roda o `metas-atualizar` no servidor. Um deploy por vez
  (`resource_group`); o histórico fica em Operate → Environments → producao.

Por padrão a pipeline usa o **modo só aplicação** (`DEPLOY_MODO=aplicacao`, `metas-atualizar --so-aplicacao`): copia
`app/` para `releases/<versão>`, faz o backup do SQLite (se for o caso), troca o link `current`, reinicia o serviço e
confere a saúde e a versão, voltando para a anterior se a nova não subir. **Não** mexe nas unidades do systemd, no
`metas.env`, no usuário de serviço, no Apache, no SELinux nem no `metas-admin`: o que foi ajustado à mão no servidor
fica como está. Reenviar a mesma versão (push na `main` sem mudar o `version` do `package.json`) substitui a pasta
dela, guardando a anterior até a nova responder. `DEPLOY_MODO=completo` roda o `instalar.sh`, como o 8.1.

**Runner (Rocky Linux, fora do servidor de produção).** Não rode o runner na própria produção: qualquer código que
chegasse à `main` executaria lá. Na máquina do runner, como root:

```bash
dnf install -y git openssh-clients tar xz
# Node.js 22.13+ (o AppStream do Rocky 9.4 só tem 18/20): o oficial em /opt, como na seção 2, opção B
curl -fsSLO https://nodejs.org/dist/v24.11.1/node-v24.11.1-linux-x64.tar.xz
tar -xJf node-v24.11.1-linux-x64.tar.xz -C /opt
ln -sfn /opt/node-v24.11.1-linux-x64 /opt/nodejs
ln -sfn /opt/nodejs/bin/node /usr/local/bin/node
ln -sfn /opt/nodejs/bin/npm /usr/local/bin/npm
# GitLab Runner (repositório oficial) e registro com o token de Settings → CI/CD → Runners → New project runner
curl -fsSL https://packages.gitlab.com/install/repositories/runner/gitlab-runner/script.rpm.sh | bash
dnf install -y gitlab-runner
gitlab-runner register --url https://gitlab.interno --token <token> --executor shell
sudo -u gitlab-runner node --version     # o Node precisa estar no PATH do usuário gitlab-runner
```

Ao criar o runner no GitLab, use a tag `linux` (outra tag: variável `METAS_RUNNER_TAG`) e desmarque "Run untagged
jobs". O `npm ci` baixa o `mysql2` do registro do npm: com proxy, ponha em `/etc/gitlab-runner/config.toml`, dentro
de `[[runners]]`, `environment = ["HTTPS_PROXY=http://proxy:porta", "HTTP_PROXY=http://proxy:porta"]`; com espelho
interno, crie a variável de CI/CD `NPM_CONFIG_REGISTRY`. O runner precisa alcançar a porta SSH da produção; teste
como o usuário do runner, com a chave e o known_hosts das variáveis abaixo:

```bash
sudo -u gitlab-runner ssh -i metas-deploy -o UserKnownHostsFile=known_hosts_prod -o StrictHostKeyChecking=yes   deploy@servidor-prod "sudo -n -l"     # deve listar /usr/bin/bash /var/tmp/metas-atualizar-*
```

**Servidor:** o usuário do SSH deve ser root ou ter `sudo` **sem senha** (a pipeline não tem terminal para digitá-la).
Exemplo restrito ao necessário, em `/etc/sudoers.d/metas-deploy` (`visudo -f`):

```
deploy ALL=(root) NOPASSWD: /usr/bin/bash /var/tmp/metas-atualizar-*
```

Como o próprio usuário `deploy` envia o script, essa regra equivale a dar root a ele: guarde a chave só nas variáveis
de CI/CD e use um usuário exclusivo para o deploy.

**Variáveis de CI/CD** (Settings → CI/CD → Variables; marque *Protected*, para só a `main` usar):

| Variável | Tipo | Obrigatória | Conteúdo |
|---|---|:-:|---|
| `DEPLOY_SSH` | Variable | ✓ | `usuario@servidor` (sem ela, o job de deploy não aparece) |
| `DEPLOY_SSH_CHAVE` | **File** | ✓ | chave privada do SSH, sem senha (só deste deploy; a pública no `authorized_keys` do servidor) |
| `DEPLOY_SSH_KNOWN_HOSTS` | **File** | ✓ | chave do servidor: saída de `ssh-keyscan -p <porta> <servidor>`, conferida com o administrador do servidor |
| `DEPLOY_SSH_PORTA` | Variable | | porta do SSH (padrão 22) |
| `DEPLOY_PASTA` | Variable | | pasta temporária no servidor (padrão `/var/tmp`) |
| `DEPLOY_PREFIXO` | Variable | | pasta com `releases/` e `current` (padrão `/opt/distribuicao-metas`) |
| `DEPLOY_SERVICO` | Variable | | serviço systemd (padrão `distribuicao-metas`) |
| `DEPLOY_ENV_ARQUIVO` | Variable | | variáveis da aplicação (padrão `/etc/distribuicao-metas/metas.env`) |
| `DEPLOY_URL_SAUDE` | Variable | | `http://127.0.0.1:<porta>/<subpasta>/api/saude` (padrão: montado com `PORT` e `PUBLIC_URL` do arquivo acima; obrigatória se ele não existir) |
| `DEPLOY_BACKUP_CONFIRMADO` | Variable | MySQL | `sim` = o backup do MySQL é rotina do DBA e não precisa de confirmação a cada deploy |
| `DEPLOY_MODO` | Variable | | `aplicacao` (padrão na pipeline) ou `completo` |
| `METAS_RUNNER_TAG` | Variable | | tag do runner (padrão `linux`) |

Com MySQL e sem `DEPLOY_BACKUP_CONFIRMADO=sim`, o deploy para antes de mexer em qualquer coisa ("confirme o backup
com o DBA"). Nesse caso, depois da confirmação, defina a variável e rode o job de novo (Retry). Versões que
alteram as tabelas estão marcadas no [HISTORICO](HISTORICO.md) ("esquema MySQL").

Se o deploy falhar depois do envio, o pacote fica em `DEPLOY_PASTA` no servidor, e o log do job mostra o comando
para repetir à mão. Para voltar uma versão, use o 8.3, com as mesmas opções se o servidor foge do padrão
(`sudo metas-atualizar --voltar --prefixo <pasta> --servico <nome> --env <arquivo>`).

## 9. Backup

**MySQL**: o backup é do servidor de banco, na rotina do DBA (sugestão de `mysqldump` em [MYSQL.md](MYSQL.md),
seção 7). O instalador deixa desligado o backup local da aplicação.

**SQLite**:
- Automático: todo dia às 02:30, `distribuicao-metas-backup.timer` gera
  `/var/lib/distribuicao-metas/backups/metas-AAAAMMDD-HHMMSS.db` e apaga os com mais de 30 dias. A cópia é
  consistente com a aplicação no ar (`VACUUM INTO`).
- Manual: `sudo systemctl start distribuicao-metas-backup` (confira com `journalctl -u distribuicao-metas-backup -n 5`).
- Inclua `/var/lib/distribuicao-metas/backups/` na rotina de backup da TI, para ter cópia fora do servidor.

## 10. Operação do dia a dia

| Tarefa | Comando |
|---|---|
| Situação do serviço | `systemctl status distribuicao-metas` |
| Log em tempo real | `journalctl -u distribuicao-metas -f` |
| Banco em uso | `journalctl -u distribuicao-metas -b \| grep "banco de dados"` |
| Reiniciar (após mudar o metas.env) | `sudo systemctl restart distribuicao-metas` |
| Saúde da aplicação | `curl -s http://127.0.0.1:3000/api/saude` → `{"ok":true,"versao":"…","node":"…"}` (consulta o banco) |
| Versão ativa | `readlink /opt/distribuicao-metas/current` |
| Usuários e senhas | `sudo metas-admin listar` / `criar-admin` / `redefinir-senha` |

## 11. Checklist de segurança

- [ ] `APP_ENV=production`, `AUTH_MODE=local` e `PUBLIC_URL` com `https://`.
- [ ] `HOST=127.0.0.1`: a porta 3000 não fica aberta na rede, só o Apache (443) atende.
- [ ] `TRUST_PROXY=true` apenas porque o Apache está na frente. Confira em **Auditoria** que os logins mostram o IP
      de cada usuário, e não `127.0.0.1` para todos.
- [ ] Se os usuários chegam por NAT ou proxy corporativo (o mesmo IP para muitos), `LOGIN_IP_ISENTOS` com essa faixa.
- [ ] `metas.env` com permissão 640 (root:metas); a senha do MySQL só ali, ou em `DB_PASSWORD_FILE` com a mesma permissão.
- [ ] Conexão com o MySQL cifrada (`DB_SSL=true`, usuário com `REQUIRE SSL`), conferindo o certificado (`DB_SSL_CA`).
- [ ] Usuário do MySQL com permissões só no schema da aplicação e liberado só a partir do IP deste servidor.
- [ ] Certificado válido e HTTP redirecionando para HTTPS.
- [ ] SELinux em `enforcing` (`getenforce`), com `httpd_can_network_connect` ligado.
- [ ] Backup do banco na rotina do DBA (MySQL) ou da TI (pasta de backups do SQLite), com cópia fora do servidor.
- [ ] Revisão periódica da auditoria (`LOGIN_NEGADO`, `CONTA_BLOQUEADA`, `IP_BLOQUEADO`, `ACESSO_NEGADO`).

## 12. Migrar uma instalação Windows existente

1. No Windows, gere um backup (`npm.cmd run backup`, ou copie `data\metas.db` com o serviço parado).
2. Instale no Linux (passos 2 a 4) e leve o arquivo para o servidor. Copie os dados para o MySQL, que deve estar
   vazio:

   ```bash
   sudo systemctl stop distribuicao-metas
   sudo metas-admin importar-sqlite /tmp/metas-backup.db
   sudo systemctl start distribuicao-metas
   ```

   O comando copia todas as tabelas numa transação, preservando os ids ([MYSQL.md](MYSQL.md), seção 6). Com SQLite
   no servidor, basta copiar o arquivo:
   `sudo install -o metas -g metas -m 640 /tmp/metas-backup.db /var/lib/distribuicao-metas/metas.db`.
3. Os usuários que entravam pelo Entra ID continuam cadastrados (perfis, agências e histórico), mas **ainda não
   têm senha**. Crie o administrador com `metas-admin criar-admin` (ou use `metas-admin redefinir-senha` com o
   login de um administrador existente). Depois, em **Usuários e acessos**, use **Nova senha** para cada usuário.

## 13. Problemas comuns

| Sintoma | Causa provável | Solução |
|---|---|---|
| `instalar.sh` para com "Node.js não encontrado" ou "é antigo" | Node.js ausente ou < 22.13 (streams 18/20 do Rocky) | Passo 2, opção A ou B |
| `instalar.sh` para com "Preencha a conexão com o MySQL" | `metas.env` ainda com os valores de exemplo | Preencha `DB_*` e rode de novo (passo 4) |
| Serviço não sobe; log diz "Não foi possível abrir o banco de dados. MySQL (…)" | Conexão, permissão ou TLS do MySQL | A mensagem diz a causa; tabela em [MYSQL.md](MYSQL.md), seção 5 |
| Serviço não sobe; log diz "Em produção informe …" ou "… inválido" | Variável obrigatória ausente ou inválida | Corrija o `metas.env` e reinicie |
| Log diz "A porta 3000 já está em uso" | Outro programa na porta | `ss -ltnp \| grep 3000`; troque `PORT` no `metas.env` **e** no `ProxyPass` do Apache |
| Navegador mostra **503 Service Unavailable** | Node parado ou SELinux bloqueando o Apache | `systemctl status distribuicao-metas`; `getsebool httpd_can_network_connect` (APACHE.md) |
| Login volta sempre para a tela de entrada | Acesso por `http://` ou por um nome diferente do `PUBLIC_URL` (cookie `Secure`) | Acesse pelo endereço exato do `PUBLIC_URL`, com HTTPS |
| "Conta bloqueada por tentativas inválidas" | Erros de senha seguidos | Aguarde ou use **Nova senha** (ou `metas-admin redefinir-senha`) |
| Auditoria mostra `127.0.0.1` como IP de todos | `TRUST_PROXY` desligado | `TRUST_PROXY=true` e reinicie |
| "Muitas tentativas sem sucesso a partir desta rede" para várias pessoas (auditoria com `IP_BLOQUEADO`) | Muita gente errando a senha atrás do mesmo IP (NAT, proxy, `TRUST_PROXY` desligado) | A senha certa continua entrando. Para soltar na hora: `systemctl restart distribuicao-metas` (o contador fica só na memória). Para não repetir: `LOGIN_IP_ISENTOS` com a faixa da rede e confira o `TRUST_PROXY` |
| Painel lento com muitas agências | Latência entre a aplicação e o MySQL | Mantenha os dois servidores na mesma rede; confira a latência (`ping`) |
| `metas-admin`: "database is locked" (SQLite) | Operação longa em andamento no serviço | Tente de novo em alguns segundos |
