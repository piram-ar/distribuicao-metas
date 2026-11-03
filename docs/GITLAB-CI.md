# Guia: deploy automático pelo GitLab

Passo a passo para configurar o GitLab, o runner e o servidor de produção para a pipeline do `.gitlab-ci.yml`.
Referência técnica: [DEPLOY-LINUX.md](DEPLOY-LINUX.md), seção 8.4. Os nomes `gitlab.interno`, `servidor-prod` e
`deploy` são exemplos: troque pelos reais.

**Fluxo:** você envia o código para a `main` do GitLab. O runner, um Rocky Linux separado da produção, roda os testes,
gera o pacote Linux e o envia por SSH ao servidor de produção. Lá, o `metas-atualizar --so-aplicacao` troca só a
aplicação e reinicia o serviço. Ele não mexe em Apache, systemd nem `metas.env`.

| Máquina | Papel |
|---|---|
| Sua máquina (Windows) | traz o código do GitHub e envia ao GitLab |
| GitLab interno | repositório, pipeline e variáveis de CI/CD |
| Runner (Rocky Linux) | testes, pacote e deploy por SSH |
| Produção (Rocky Linux) | recebe o pacote e troca a versão |

## Etapa 1 – Produção: conferir a estrutura da aplicação

O deploy espera três coisas:
- a pasta `<prefixo>/releases/` com uma subpasta por versão (padrão `/opt/distribuicao-metas`);
- o link `<prefixo>/current`, apontando para a versão ativa;
- o serviço systemd rodando a aplicação a partir de `<prefixo>/current`.

1. Confira:
   ```bash
   ls -l /opt/distribuicao-metas/ /opt/distribuicao-metas/releases/
   readlink -f /opt/distribuicao-metas/current
   systemctl cat distribuicao-metas | grep -E "ExecStart|WorkingDirectory|EnvironmentFile"
   ```
2. Anote o que for diferente do padrão. Esses valores viram variáveis na Etapa 6:
   - a pasta da aplicação → `DEPLOY_PREFIXO`;
   - o nome do serviço → `DEPLOY_SERVICO`;
   - o arquivo de variáveis (padrão `/etc/distribuicao-metas/metas.env`) → `DEPLOY_ENV_ARQUIVO`.
3. **Só se a aplicação estiver numa pasta fixa**, sem `releases/` e `current`, adapte uma vez:
   ```bash
   sudo mkdir -p /opt/distribuicao-metas/releases
   sudo mv <pasta-atual-da-app> /opt/distribuicao-metas/releases/<versão-atual>
   sudo ln -sfn /opt/distribuicao-metas/releases/<versão-atual> /opt/distribuicao-metas/current
   ```
   Depois aponte o `ExecStart` e o `WorkingDirectory` do serviço para `/opt/distribuicao-metas/current`, rode
   `sudo systemctl daemon-reload` e `sudo systemctl restart <serviço>`, e confira que a aplicação abriu.
4. Teste o endereço de saúde. A resposta deve trazer `"versao":"..."`:
   ```bash
   curl -s http://127.0.0.1:3000/<subpasta>/api/saude
   ```
   O deploy monta esse endereço sozinho com o `PORT` e o `PUBLIC_URL` do arquivo de variáveis. Se esse arquivo não
   existir, anote o endereço para a variável `DEPLOY_URL_SAUDE`.
5. Confira que o servidor tem `curl`, `tar` e `sha256sum`: `which curl tar sha256sum`.

## Etapa 2 – Produção: usuário do deploy e sudo

1. Crie o usuário e a pasta do SSH:
   ```bash
   sudo useradd -m deploy
   sudo install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
   ```
2. Libere o sudo sem senha só para o script de atualização. Abra o arquivo com
   `sudo visudo -f /etc/sudoers.d/metas-deploy` e escreva:
   ```
   deploy ALL=(root) NOPASSWD: /usr/bin/bash /var/tmp/metas-atualizar-*
   ```
   Confira o caminho do `bash` com `which bash`. Como o próprio usuário `deploy` envia esse script, na prática ele tem
   root. Por isso o usuário é exclusivo e a chave fica só no GitLab.
3. Confira que o `deploy` grava em `/var/tmp`: `sudo -u deploy touch /var/tmp/teste && rm /var/tmp/teste`.

## Etapa 3 – Runner: instalar e preparar

Faça como root, no Rocky do runner. Não use o próprio servidor de produção como runner: qualquer código que chegasse
à `main` executaria lá.

1. Instale as ferramentas e o Node.js. O AppStream do Rocky 9.4 não tem o Node 22, então use o oficial em `/opt`:
   ```bash
   dnf install -y git openssh-clients tar xz
   curl -fsSLO https://nodejs.org/dist/v24.11.1/node-v24.11.1-linux-x64.tar.xz
   tar -xJf node-v24.11.1-linux-x64.tar.xz -C /opt
   ln -sfn /opt/node-v24.11.1-linux-x64 /opt/nodejs
   ln -sfn /opt/nodejs/bin/node /usr/local/bin/node
   ln -sfn /opt/nodejs/bin/npm /usr/local/bin/npm
   ```
2. Instale o GitLab Runner:
   ```bash
   curl -fsSL https://packages.gitlab.com/install/repositories/runner/gitlab-runner/script.rpm.sh | bash
   dnf install -y gitlab-runner
   ```
3. Confira se o runner alcança a produção na porta do SSH. Pode ser preciso liberar no firewall:
   ```bash
   timeout 5 bash -c '</dev/tcp/servidor-prod/22' && echo "porta aberta"
   ```
4. Confira se ele alcança o registro do npm: `curl -sI https://registry.npmjs.org/ | head -1`. Se a rede usa proxy ou
   espelho interno, você configura na Etapa 5.

## Etapa 4 – Chaves SSH

Faça no runner.

1. Gere a chave do deploy, sem senha:
   ```bash
   ssh-keygen -t ed25519 -N "" -C "deploy-gitlab-metas" -f /root/metas-deploy
   ```
2. Copie o conteúdo de `/root/metas-deploy.pub` para a produção:
   ```bash
   sudo tee /home/deploy/.ssh/authorized_keys      # cole a linha e tecle Ctrl+D
   sudo chown deploy:deploy /home/deploy/.ssh/authorized_keys
   sudo chmod 600 /home/deploy/.ssh/authorized_keys
   ```
3. De volta ao runner, gere o known_hosts com a chave do servidor:
   ```bash
   ssh-keyscan -p 22 servidor-prod > /root/known_hosts_prod
   ssh-keygen -lf /root/known_hosts_prod
   ```
4. Compare o fingerprint com o da produção, mostrado por `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` no
   servidor. Os dois precisam ser iguais.
5. Teste com as mesmas opções que a pipeline usa. A primeira linha responde `ok`, e a segunda lista a regra
   `/usr/bin/bash /var/tmp/metas-atualizar-*`:
   ```bash
   ssh -i /root/metas-deploy -o UserKnownHostsFile=/root/known_hosts_prod -o StrictHostKeyChecking=yes -o BatchMode=yes deploy@servidor-prod "echo ok"
   ssh -i /root/metas-deploy -o UserKnownHostsFile=/root/known_hosts_prod -o BatchMode=yes deploy@servidor-prod "sudo -n -l"
   ```

## Etapa 5 – GitLab: projeto e runner

1. Crie um projeto **vazio** no GitLab interno, sem README.
2. Na sua máquina Windows, na pasta do projeto, envie o código:
   ```powershell
   git pull
   npm.cmd run gitlab -- https://gitlab.interno/grupo/distribuicao-metas.git
   git push --tags
   ```
   A partir daí, todo `git push` envia ao GitHub e ao GitLab. Se preferir manter os dois remotos separados:
   `git remote add gitlab <url>` e `git push gitlab main --tags`.
3. Em **Settings → Repository → Protected branches**, confira que a `main` está protegida.
4. Em **Settings → CI/CD → Runners → New project runner**:
   - Tags: `linux`;
   - desmarque "Run untagged jobs";
   - crie o runner e copie o token.
5. No runner, registre com o token e escolha o executor **shell**:
   ```bash
   gitlab-runner register --url https://gitlab.interno --token <token> --executor shell
   systemctl enable --now gitlab-runner
   sudo -u gitlab-runner node --version
   ```
   O último comando confere que o usuário do runner encontra o Node.
6. **Só se houver proxy:** em `/etc/gitlab-runner/config.toml`, dentro de `[[runners]]`, acrescente
   `environment = ["HTTPS_PROXY=http://proxy:porta", "HTTP_PROXY=http://proxy:porta"]` e rode
   `systemctl restart gitlab-runner`.
7. Confira que o runner aparece **online**, com bolinha verde, em Settings → CI/CD → Runners.

## Etapa 6 – GitLab: variáveis de CI/CD

Cadastre em **Settings → CI/CD → Variables → Add variable**. Em todas, marque **Protected**. Nas do tipo File,
desmarque **Expand variable reference**.

| Variável | Tipo | Valor | Quando |
|---|---|---|---|
| `DEPLOY_SSH` | Variable | `deploy@servidor-prod` | sempre |
| `DEPLOY_SSH_CHAVE` | **File** | conteúdo inteiro de `/root/metas-deploy` (de `-----BEGIN` a `END-----`) | sempre |
| `DEPLOY_SSH_KNOWN_HOSTS` | **File** | conteúdo de `/root/known_hosts_prod` | sempre |
| `DEPLOY_BACKUP_CONFIRMADO` | Variable | `sim` | produção com MySQL e backup diário do DBA |
| `DEPLOY_SSH_PORTA` | Variable | porta | SSH fora da 22 |
| `DEPLOY_PREFIXO` | Variable | pasta da Etapa 1 | se não for `/opt/distribuicao-metas` |
| `DEPLOY_SERVICO` | Variable | nome do serviço | se não for `distribuicao-metas` |
| `DEPLOY_ENV_ARQUIVO` | Variable | caminho do arquivo | se não for `/etc/distribuicao-metas/metas.env` |
| `DEPLOY_URL_SAUDE` | Variable | endereço da Etapa 1 | se o arquivo de variáveis não existir |
| `DEPLOY_PASTA` | Variable | pasta temporária | se não puder ser `/var/tmp` |
| `NPM_CONFIG_REGISTRY` | Variable | endereço do espelho | se houver espelho interno do npm |
| `METAS_RUNNER_TAG` | Variable | tag | se a tag do runner não for `linux` |

Depois de cadastrar, apague a chave privada do disco do runner: `shred -u /root/metas-deploy`. Ela passa a existir
só no GitLab.

## Etapa 7 – Primeiro deploy

1. **MySQL:** antes de uma versão que atualiza as tabelas (ver [HISTORICO](HISTORICO.md), "esquema MySQL"), rode
   `npm.cmd run test:mysql` num schema de teste e peça ao DBA um backup recente.
2. No GitLab, abra **Build → Pipelines → Run pipeline**, na `main`. Se preferir, faça um push na `main`.
3. Acompanhe os jobs:
   - `pacote`: os testes passam e o pacote é gerado;
   - `deploy-producao`: termina com "Atualização concluída: versão X no ar".
4. Confira no navegador a versão no rodapé. Na produção, `ls /opt/distribuicao-metas/releases/` deve mostrar a pasta
   da versão nova.

## Etapa 8 – No dia a dia

- **Nova versão:** suba o `version` no `package.json`, faça o commit e envie para a `main`. A pipeline testa, gera o
  pacote e instala sozinha.
- **Outros branches:** só rodam os testes. Não há deploy.
- **Voltar uma versão:** um administrador do servidor, não o usuário `deploy`, roda `sudo metas-atualizar --voltar`
  (acrescente `--prefixo`, `--servico` e `--env` se o servidor foge do padrão).
- **Histórico de deploys:** Operate → Environments → `producao`. O pacote de cada execução fica 30 dias como artefato
  do job `pacote`.

## Se algo falhar

| Sintoma no job | O que conferir |
|---|---|
| Job parado em "pending" | runner offline, ou tag diferente de `linux`/`METAS_RUNNER_TAG` |
| `node: command not found` | `sudo -u gitlab-runner node --version`, links em `/usr/local/bin` |
| Erro de rede no `npm ci` | proxy no `config.toml` ou `NPM_CONFIG_REGISTRY` |
| Job `deploy-producao` não aparece | `DEPLOY_SSH` ausente, ou `main` não protegida com variável *Protected* |
| "informe DEPLOY_SSH_KNOWN_HOSTS" | variável ausente ou não protegida |
| `Host key verification failed` | known_hosts errado ou chave do servidor trocada (refaça os passos 3 e 4 da Etapa 4) |
| `Permission denied (publickey)` | `authorized_keys` do `deploy` e permissões 700/600 |
| `sudo: a password is required` | regra do sudoers, caminho do `bash` |
| "confirme o backup com o DBA… --backup-confirmado" | `DEPLOY_BACKUP_CONFIRMADO=sim`; depois, **Retry** no job |
| "…/releases não encontrado" | `DEPLOY_PREFIXO`, ou estrutura da Etapa 1 |
| "não respondeu" e voltou para a anterior | `journalctl -u <serviço> -n 50` na produção |
