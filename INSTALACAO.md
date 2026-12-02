# Guia de instalação — Distribuição de Metas no Windows Server

> **Produção em Linux:** desde a versão 1.3 o ambiente de produção previsto é Rocky Linux com Apache e login com
> usuário e senha. Use [docs/DEPLOY-LINUX.md](docs/DEPLOY-LINUX.md). Este guia continua válido para instalações em
> Windows Server com login pelo Microsoft Entra ID.

Passo a passo para instalar a aplicação em uma VM com **Windows Server 2025** (também vale para o 2022), com
login pelo **Microsoft Entra ID** (antigo Azure AD, o mesmo login do Microsoft 365).
Tempo estimado: 40 minutos, incluindo o registro do aplicativo no Entra ID.

---

## 1. Como a aplicação roda no servidor

```
 Navegadores ──HTTPS:443──▶ Windows Server
     │                       └─ Tarefa agendada "DistribuicaoMetas" (inicia com o Windows,
     │                          conta NETWORK SERVICE, reinício automático em falha)
     │                          └─ node.exe server.js
     │                             ├─ interface web, API, sessões
     │                             ├─ banco SQLite embutido: data\metas.db
     │                             └─ HTTPS de saída ──▶ login.microsoftonline.com (validação do login)
     └──── login ─────────────▶ login.microsoftonline.com (tela de login da Microsoft, MFA)
```

- É um único processo Node.js. **Não há servidor de banco de dados separado**: o SQLite já vem dentro do Node.js.
- **Não há pacotes npm a instalar**: o pacote já contém tudo, inclusive o leitor de XLSX e o cliente OpenID Connect.
- **Quem pode entrar e o que pode fazer** é definido na própria aplicação (tela *Usuários e acessos*). O Entra
  ID só confirma a identidade da pessoa; a senha nunca passa pela aplicação.

---

## 2. Dependências e requisitos

### Obrigatórios

| Item | Versão / requisito | Observação |
|---|---|---|
| Sistema operacional | Windows Server 2025 (ou 2022), 64 bits | Desktop Experience ou Server Core |
| **Node.js** | **24.x LTS (x64)**, mínimo 22.13 (24.5+ se usar proxy de saída) | Única dependência a instalar. Download: <https://nodejs.org/pt/download> — "Windows Installer (.msi)", x64 |
| Windows PowerShell | 5.1 | Já vem no Windows Server |
| Privilégio | Administrador local | Só para instalar/atualizar |
| **Registro de aplicativo no Microsoft Entra ID** | Feito por um administrador do Entra ID (seção 4) | Fornece o ID do locatário, o ID do aplicativo e o segredo do cliente |
| **Nome DNS** | Ex.: `metas.cooperativa.com.br` | O Entra ID exige endereço HTTPS fixo para devolver o usuário |
| **Certificado TLS** | `.pfx` com chave privada, emitido para o nome DNS | Da AC interna (confiada pelas estações) ou pública |
| **Saída HTTPS do servidor** | `login.microsoftonline.com:443` | Direta ou por proxy (`-ProxyHttp`) |
| Relógio do servidor | Sincronizado (NTP/domínio) | Tokens com mais de 5 minutos de diferença são recusados |
| Porta de entrada | TCP 443 (configurável) | Liberada no firewall para a rede dos usuários |
| Hardware | 2 vCPU, 2 GB RAM, 1 GB livre em disco | Consumo real baixo (~100 MB de RAM) |

### Do lado dos usuários

| Item | Requisito |
|---|---|
| Navegador | Microsoft Edge ou Google Chrome atualizados (Firefox recente também funciona) |
| Conta | Conta da cooperativa no Microsoft Entra ID (a mesma do Microsoft 365) |
| Rede | Acesso HTTPS ao servidor e à internet (`login.microsoftonline.com`) |

### Não são necessários

IIS, SQL Server, Python, Visual C++ Redistributable, Git, `npm install` ou ferramentas de terceiros para
serviço (NSSM/WinSW). O IIS é opcional (seção 10.3).

---

## 3. Conteúdo do pacote

`distribuicao-metas-<versão>.zip` contém:

| Caminho | Conteúdo |
|---|---|
| `server.js`, `src\`, `shared\`, `public\` | Aplicação |
| `scripts\instalar.ps1` | Instala ou atualiza |
| `scripts\servico.ps1` | Inicia / para / reinicia / mostra o status |
| `scripts\backup.ps1` | Backup do banco (seguro com a aplicação no ar) |
| `scripts\desinstalar.ps1` | Remove tarefas e firewall (mantém os dados por padrão) |
| `scripts\iis-web.config.exemplo` | Proxy reverso opcional pelo IIS |
| `INSTALACAO.md`, `README.md` | Este guia e a documentação funcional |

Junto do ZIP vem o arquivo `.sha256` com o hash para conferir a integridade do pacote.

---

## 4. Registrar o aplicativo no Microsoft Entra ID

Feito uma única vez, por quem administra o Entra ID da cooperativa, no portal <https://entra.microsoft.com>.
Defina antes o endereço da aplicação. Os exemplos abaixo usam `https://metas.cooperativa.com.br`.

1. **Identidade → Aplicativos → Registros de aplicativo → Novo registro**
   - Nome: `Distribuição de Metas`
   - Tipos de conta: **Somente contas deste diretório organizacional** (locatário único)
   - URI de redirecionamento: plataforma **Web**, `https://metas.cooperativa.com.br/auth/retorno`
2. Na **Visão geral** do aplicativo, anote:
   - **ID do aplicativo (cliente)** → parâmetro `-ClientId`
   - **ID do diretório (locatário)** → parâmetro `-TenantId`
3. **Certificados e segredos → Segredos do cliente → Novo segredo do cliente**. Escolha a validade
   (ex.: 24 meses) e **copie o Valor** na hora, porque ele não é mostrado de novo. Esse é o `-ClientSecret`.
   **Anote a data de expiração** (veja a seção 9.5).
4. **Autenticação**: em *URL de logoff de front-channel*, informe `https://metas.cooperativa.com.br/`.
   Deixe desmarcados os tokens de acesso e de ID do fluxo implícito: a aplicação usa o fluxo de código com PKCE.
5. **Permissões de API**: mantenha `Microsoft Graph → User.Read` e adicione as permissões delegadas `openid`,
   `profile` e `email`. Clique em **Conceder consentimento do administrador**.
6. *(Recomendado)* **Aplicativos empresariais → Distribuição de Metas → Propriedades → Atribuição necessária = Sim**
   e, em *Usuários e grupos*, atribua o grupo das pessoas que usarão o sistema. Assim, quem está fora do grupo
   é barrado já na tela da Microsoft. A permissão dentro do sistema continua vindo da tela *Usuários e acessos*.
7. *(Opcional)* Aplique políticas de **Acesso Condicional/MFA** ao aplicativo, como nos demais sistemas.

> **Login dos usuários (UPN):** é o endereço usado para entrar no Microsoft 365 (ex.: `ana.souza@cooperativa.com.br`).
> No cadastro de usuários da aplicação informe exatamente esse login.

---

## 5. Preparar o servidor

### 5.1 Atualizar o Windows

Aplique as atualizações pendentes do Windows Update e reinicie se for solicitado.

### 5.2 Instalar o Node.js 24 LTS

1. Baixe em <https://nodejs.org/pt/download> o **Windows Installer (.msi) x64** da versão **24 LTS** mais recente.
2. Execute o `.msi` com as opções padrão. **Não** marque *"Automatically install the necessary tools"*.

   Instalação silenciosa, se preferir (PowerShell como administrador, na pasta do arquivo):

   ```powershell
   msiexec /i node-v24.*-x64.msi /qn /norestart
   ```

3. **Abra um novo** PowerShell como administrador e confira: `node --version` deve mostrar `v24.x.x`.

### 5.3 DNS, certificado e conectividade

1. Crie o registro DNS (ex.: `metas.cooperativa.com.br` → IP da VM).
2. Obtenha o certificado para esse nome em formato **.pfx com chave privada**. Se ele já estiver instalado no
   repositório do computador, exporte-o:

   ```powershell
   $cert = Get-ChildItem Cert:\LocalMachine\My | Where-Object Subject -like '*metas.cooperativa.com.br*'
   Export-PfxCertificate -Cert $cert -FilePath C:\Instaladores\metas.pfx -Password (Read-Host -AsSecureString 'Senha do pfx')
   ```

3. Confirme que o servidor alcança a Microsoft (deve mostrar `TcpTestSucceeded : True`):

   ```powershell
   Test-NetConnection login.microsoftonline.com -Port 443
   ```

   Se a saída for por proxy, anote o endereço (ex.: `http://proxy.cooperativa.local:8080`) para o `-ProxyHttp`.

---

## 6. Instalar a aplicação

### 6.1 Copiar, conferir e desbloquear o pacote

Copie o ZIP e o `.sha256` para o servidor (ex.: `C:\Instaladores`) e, no PowerShell:

```powershell
cd C:\Instaladores
(Get-FileHash .\distribuicao-metas-1.2.0.zip -Algorithm SHA256).Hash
Get-Content .\distribuicao-metas-1.2.0.zip.sha256     # os dois valores devem ser iguais
Unblock-File .\distribuicao-metas-1.2.0.zip           # antes de extrair
Expand-Archive .\distribuicao-metas-1.2.0.zip -DestinationPath C:\Instaladores
```

### 6.2 Executar o instalador

No PowerShell **como administrador**:

```powershell
cd C:\Instaladores\distribuicao-metas-1.2.0\scripts
powershell -ExecutionPolicy Bypass -File .\instalar.ps1 `
  -TenantId '00000000-0000-0000-0000-000000000000' `
  -ClientId '11111111-1111-1111-1111-111111111111' `
  -UrlPublica 'https://metas.cooperativa.com.br' `
  -Administrador 'ana.souza@cooperativa.com.br' `
  -CertificadoPfx 'C:\Instaladores\metas.pfx' `
  -AbrirFirewall -BackupDiario
```

O instalador **pede o segredo do cliente e a senha do .pfx sem mostrá-los na tela**. Não os coloque na linha
de comando, porque ficariam no histórico do PowerShell.

O instalador:

1. confere a versão do Node.js e valida os dados do Entra ID e do certificado;
2. copia a aplicação para `C:\Apps\DistribuicaoMetas`;
3. ajusta as permissões. A conta NETWORK SERVICE recebe leitura na aplicação e escrita só em `data\`, `logs\` e
   `backups\`. O `config.json` (que guarda o segredo) e a pasta `certificado\` ficam acessíveis só a
   Administradores e SYSTEM, com leitura para o serviço;
4. grava o `config.json` com `auth.modo = "entra"` e cadastra o(s) **administrador(es) inicial(is)**;
5. registra a tarefa agendada **DistribuicaoMetas**;
6. com `-AbrirFirewall`, libera a porta (443 com certificado) só para a sub-rede local;
7. com `-BackupDiario`, agenda backup diário às 02:00 com retenção de 30 dias;
8. inicia a aplicação, testa se ela responde e mostra o **URI de redirecionamento** para conferir no Entra ID.

#### Parâmetros do instalador

| Parâmetro | Padrão | Descrição |
|---|---|---|
| `-TenantId` | — | ID do diretório (locatário) do Entra ID |
| `-ClientId` | — | ID do aplicativo (cliente) registrado |
| `-ClientSecret` | solicitado | Valor do segredo do cliente. Prefira digitar quando o instalador pedir |
| `-UrlPublica` | — | Endereço HTTPS de acesso dos usuários. O retorno do login é `<UrlPublica>/auth/retorno` |
| `-Administrador` | — | Login(s) Entra ID dos primeiros administradores (separados por vírgula) |
| `-CertificadoPfx` | — | Certificado `.pfx` para HTTPS direto no Node (a porta passa a ser 443) |
| `-SenhaCertificado` | solicitado | Senha do `.pfx` |
| `-ProxyHttp` | — | Proxy de saída para alcançar `login.microsoftonline.com` (requer Node 24.5+) |
| `-SemAutenticacao` | — | Instala **sem login** (todos entram como administrador). Só para testes isolados |
| `-Destino` | `C:\Apps\DistribuicaoMetas` | Pasta de instalação (evite pastas sincronizadas, como OneDrive) |
| `-Porta` | `3000` (`443` com certificado) | Porta de escuta |
| `-SomenteLocal` | — | Escuta só em `127.0.0.1` (HTTPS feito pelo IIS — seção 10.3) |
| `-AbrirFirewall` | — | Cria a regra de entrada no Firewall do Windows |
| `-RedePermitida` | `LocalSubnet` | Origens permitidas no firewall: `LocalSubnet`, IP, faixa CIDR (`10.20.0.0/16`) ou lista separada por vírgula |
| `-BackupDiario` | — | Agenda o backup diário |
| `-HorarioBackup` | `02:00` | Horário do backup diário |
| `-DiasRetencaoBackup` | `30` | Dias de backups mantidos |
| `-DadosExemplo` | — | Carrega a cooperativa de exemplo no banco vazio (homologação e treinamento) |
| `-NodePath` | node do PATH | Caminho do `node.exe`, se não estiver no PATH |

---

## 7. Primeiro acesso e cadastro de usuários

1. Confira o status: `C:\Apps\DistribuicaoMetas\scripts\servico.ps1 -Acao Status` deve mostrar
   `Tarefa : Running` e `Respondendo : True`.
2. Em uma estação, abra `https://metas.cooperativa.com.br`. O navegador vai para a tela de login da
   Microsoft e volta para a aplicação.
3. Entre com a conta informada em `-Administrador`. No primeiro acesso a conta do Entra ID é **vinculada** ao
   cadastro pelo identificador imutável (`oid`). Se o login mudar depois, por exemplo por troca de sobrenome,
   o vínculo se mantém.
4. Em **Usuários e acessos → Novo usuário**, cadastre as pessoas: login Entra ID, nome e perfil. Para o
   planejador agência, marque as agências; para o GRD, escolha o cadastro de GRD correspondente.

### Perfis

| Funcionalidade | Administrador | Planejador master | GRD | Planejador agência |
|---|:-:|:-:|:-:|:-:|
| Painel do ciclo e Mesa: consultar | todas | todas | agências sob gestão | agências vinculadas |
| Mesa: editar e salvar no rascunho | ✓ | — | ✓ | ✓ |
| Enviar a distribuição para validação do GRD | ✓ | — | — | ✓ |
| Ajustar a distribuição já enviada | ✓ | — | ✓ | — |
| Validar (o enviado ou direto a sugestão do modelo) e devolver | ✓ | — | ✓ | — |
| Reabrir agência validada | ✓ | ✓ | — | — |
| Metas da Matriz, parâmetros do ciclo e importação de dados | ✓ | ✓ | — | — |
| Cadastros (agências, GRDs, gerentes, carteiras, grupos, produtos) | ✓ | ✓ | — | — |
| Exportar para Power BI | ✓ | ✓ | — | — |
| Usuários, perfis e auditoria | ✓ | — | — | — |

**Fluxo da distribuição por agência:** *Rascunho* (a agência distribui; o GRD também pode ajustar) →
*Enviada* (só o GRD ajusta, valida ou devolve com um motivo) → *Validada* (bloqueada; o planejamento pode
reabrir). O GRD pode validar direto um rascunho, inclusive a sugestão do modelo sem ajustes. Cada passo fica
no histórico do fluxo da agência e na auditoria.

O GRD enxerga as agências que estão **hoje** sob a gestão do cadastro de GRD dele. Na promoção ou no
desligamento, transfira as agências em **Cadastros → Gerentes Regionais → Agências**: o acesso muda na hora e
a troca entra no histórico com a data de vigência.

- O servidor confere a permissão **em cada operação**. Esconder o menu é só conveniência da interface.
- Quem **não está cadastrado**, ou está **inativo**, vê "Acesso não autorizado" mesmo com login válido na Microsoft.
- Inativar um usuário encerra na hora as sessões abertas dele. Usuários que já acessaram não podem ser
  excluídos, só inativados, para preservar a auditoria.
- Sempre resta ao menos um administrador ativo: a aplicação não deixa inativar nem rebaixar o último.
- A sessão expira após **2 horas sem uso** ou **10 horas** no total (ajustável no `config.json`).

### Auditoria

A aba **Usuários e acessos → Auditoria** registra login, logout, tentativas negadas (com o motivo), acessos
negados por perfil e toda alteração: cadastros, vínculos, cargas, parâmetros, salvamento da mesa, envio,
validação, devolução, reabertura e usuários. Cada registro traz usuário, data e IP.

---

## 8. Primeira carga de dados (produção)

Em produção o banco começa **vazio**. Com um usuário administrador ou planejador master, carregue os dados
nesta ordem, porque cada cadastro referencia os anteriores. Em cada tela de **Cadastros** use
**Importar CSV/XLSX → Modelo XLSX** para baixar a planilha modelo, que traz uma aba de instruções.

| Ordem | Onde | O quê |
|---|---|---|
| 1 | Cadastros → Segmentos | Segmentos de associados |
| 2 | Cadastros → Gerentes Regionais (GRD) | GRDs |
| 3 | Cadastros → Agências | Agências, porte (I a VI) e GRD |
| 4 | Cadastros → Produtos e Serviços | Produtos, natureza (fluxo/estoque) e unidade |
| 5 | Cadastros → Gerentes, Assistentes e Promotores de Negócio | Responsáveis pelos grupos (referenciam agência e segmento) |
| 6 | Cadastros → Carteiras de Associados | Carteiras ativas da agência (agência e segmento; o grupo pode ficar vazio) |
| 7 | Cadastros → Grupos de Carteira | Grupos com gerente, assistente e promotor (cada um opcional); no formulário, marque as carteiras de cada grupo |
| 8 | Importação de dados → Histórico de Movimentação | 12 a 24 meses de realizado por carteira |
| 9 | Importação de dados → Posição Atual da Carteira | Baseline de associados e volume |
| 10 | Importação de dados → Metas Anuais da Matriz | Cria o ciclo automaticamente |
| 11 | Parâmetros do ciclo | Pesos, curva de sazonalidade e o calendário (janela de distribuição e janelas mensais de ajuste); a trava de alçada fica no cadastro de cada produto |
| 12 | Usuários e acessos | Planejadores de agência (com as agências) e GRDs (com o cadastro de GRD) |

Na carga inicial, informe a coluna `data_vigencia` com o início real dos vínculos (ex.: o primeiro mês do
histórico). Assim o realizado antigo já fica atribuído aos grupos e gerentes certos nas bases do Power BI.
Depois disso os planejadores de agência já podem usar a **Mesa de distribuição**.

---

## 9. Operação do dia a dia

Todos os comandos abaixo rodam no PowerShell como administrador, na pasta `C:\Apps\DistribuicaoMetas\scripts`.

### 9.1 Iniciar, parar e reiniciar

```powershell
.\servico.ps1 -Acao Status
.\servico.ps1 -Acao Parar
.\servico.ps1 -Acao Iniciar
.\servico.ps1 -Acao Reiniciar
```

A tarefa também aparece no **Agendador de Tarefas** como `DistribuicaoMetas`.

### 9.2 Logs

`C:\Apps\DistribuicaoMetas\logs\servidor.log`. Ao passar de 10 MB, o arquivo é renomeado para
`servidor.anterior.log` no próximo início.

```powershell
Get-Content C:\Apps\DistribuicaoMetas\logs\servidor.log -Tail 50 -Encoding UTF8
```

(Sem `-Encoding UTF8`, o Windows PowerShell 5.1 mostra os acentos trocados; o arquivo em si está correto.)

### 9.3 Backup e restauração

- **Automático:** com `-BackupDiario`, grava todo dia em `C:\Apps\DistribuicaoMetas\backups\metas-AAAAMMDD-HHMMSS.db`.
- **Manual**, com a aplicação no ar: `.\backup.ps1` ou `.\backup.ps1 -Pasta '\\servidor-arquivos\backups\metas' -DiasRetencao 90`.
  Para gravar num compartilhamento pela tarefa automática, a conta de computador (`DOMINIO\NOMEDOSERVIDOR$`)
  precisa de permissão de escrita nele.
- O backup inclui usuários, perfis e auditoria. **Copie os backups para fora da VM.**
- O `config.json` (com o segredo) **não** entra no backup do banco: guarde o segredo no cofre de senhas da TI.

Restaurar:

```powershell
.\servico.ps1 -Acao Parar
Copy-Item C:\Apps\DistribuicaoMetas\data\metas.db C:\Apps\DistribuicaoMetas\data\metas.antes-da-restauracao.db
Copy-Item C:\Apps\DistribuicaoMetas\backups\metas-20270115-020000.db C:\Apps\DistribuicaoMetas\data\metas.db -Force
.\servico.ps1 -Acao Iniciar
```

### 9.4 Atualizar para uma nova versão

1. Faça um backup: `.\backup.ps1`.
2. Copie, confira, desbloqueie e extraia o novo pacote (seção 6.1).
3. Execute o `instalar.ps1` **do novo pacote**, sem parâmetros (ou com `-AbrirFirewall -BackupDiario` para
   reaplicar essas opções). Ele preserva `config.json`, `certificado\`, `data\`, `logs\` e `backups\`, e
   atualiza o banco automaticamente.

> **Vindo da versão 1.0 (sem login):** na primeira atualização informe os parâmetros do Entra ID (seção 6.2).
> Para continuar sem login de forma consciente, use `-SemAutenticacao`.

> **Vindo da versão 1.0 ou 1.1 para a 1.2:** a meta passa a ser distribuída por **grupo de carteira** e o
> banco é convertido sozinho na primeira subida. Faça o backup antes. A conversão:
> - mantém cadastros, histórico, posições, metas, usuários e auditoria;
> - leva o gerente para o grupo (o gerente mais frequente entre as carteiras do grupo) e registra os vínculos
>   atuais com início em 01/01/2000 (data desconhecida);
> - **descarta as distribuições em andamento e as homologações**: o motor regera as sugestões por grupo e as
>   agências refazem o fluxo (envio e validação do GRD);
> - deixa o **porte** das agências em branco (novo padrão Porte I a VI) e as agências **sem GRD**.
>
> Depois da atualização: cadastre os GRDs e vincule as agências, preencha o porte, confira o gerente de cada
> grupo (a auditoria, ação `MIGRACAO`, informa quantas carteiras tinham gerente diferente do grupo) e
> cadastre os usuários GRD.

### 9.5 Renovar o segredo do cliente e o certificado

O segredo do cliente **expira** na data escolhida no Entra ID. Depois disso ninguém consegue entrar, e o log
mostra `AADSTS7000222`. Antes do vencimento:

1. Crie um novo segredo no registro do aplicativo (seção 4, passo 3).
2. No servidor: `.\instalar.ps1 -ClientSecret (Read-Host 'Novo segredo')`. Os demais dados são preservados.
3. Teste o login e, só então, exclua o segredo antigo no Entra ID.

Para trocar o certificado: `.\instalar.ps1 -CertificadoPfx 'C:\Instaladores\novo.pfx'`.

### 9.6 Desinstalar

```powershell
.\desinstalar.ps1                                  # remove tarefas e firewall; mantém arquivos e dados
.\desinstalar.ps1 -RemoverAplicacao                # remove também a aplicação; mantém data\ e backups\
.\desinstalar.ps1 -RemoverAplicacao -RemoverDados  # remove tudo
```

Remova também o registro do aplicativo no Entra ID, se ele não for mais usado.

---

## 10. Segurança

### 10.1 O que a aplicação faz

- Login pelo Entra ID com **OpenID Connect, fluxo de código com PKCE**. O `id_token` tem a assinatura conferida
  pelas chaves públicas da Microsoft e são validados emissor, audiência, locatário, `nonce` e validade.
- O `state` do login é amarrado ao navegador por cookie, o que impede login forjado.
- Cookie de sessão `HttpOnly`, `SameSite=Lax` e `Secure` (com HTTPS), com token aleatório de 256 bits. O
  banco guarda só o hash do token.
- Toda alteração exige um cabeçalho próprio da aplicação, o que protege contra CSRF.
- Cabeçalhos `Content-Security-Policy` (sem script nem estilo inline), `X-Frame-Options: DENY`,
  `Strict-Transport-Security` (com HTTPS), `nosniff`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`
  e `Permissions-Policy`.
- Formulário de login vindo de outro site é recusado, e erros internos não são mostrados ao navegador (ficam no log).
- Permissões verificadas no servidor em cada rota, com escopo por agência para o planejador agência e o GRD,
  e restrições por etapa do fluxo (enviada/validada).

### 10.2 Cuidados na operação

- **Proteja o `config.json`**: ele contém o segredo do cliente e a senha do certificado. O instalador já
  restringe as permissões. Não o copie para pastas compartilhadas nem para chamados.
- Restrinja a porta no firewall às redes dos usuários (`-RedePermitida`).
- Use **Atribuição necessária = Sim** e MFA/Acesso Condicional no Entra ID (seção 4, passos 6 e 7).
- Revise periodicamente a aba **Auditoria** e os usuários ativos.
- `permitirRecarregarExemplo` deve ficar `false` em produção, porque essa opção apaga o banco.
- Mantenha o Node.js atualizado na linha 24 LTS. Depois de atualizar o Node, rode o `instalar.ps1` de novo.
- Se o antivírus inspecionar `data\metas.db` em tempo real e houver lentidão, avalie excluir `data\` da
  varredura em tempo real, conforme a política da empresa.

### 10.3 Alternativa: HTTPS pelo IIS

Se a cooperativa preferir publicar pelo IIS, por exemplo para reaproveitar um site e certificado já
existentes:

1. `Install-WindowsFeature Web-Server -IncludeManagementTools` e os módulos **URL Rewrite** e **ARR**. No
   Gerenciador do IIS, em *Application Request Routing → Server Proxy Settings*, marque **Enable proxy**.
2. Instale a aplicação **sem** `-CertificadoPfx`, escutando só localmente:

   ```powershell
   .\instalar.ps1 -SomenteLocal -TenantId ... -ClientId ... -UrlPublica 'https://metas.cooperativa.com.br' -Administrador ...
   ```

3. Crie o site com binding **HTTPS** e copie `scripts\iis-web.config.exemplo` como `web.config`. Mantenha a
   **autenticação anônima** no IIS, porque o login é feito pela aplicação com o Entra ID.

Com `-SomenteLocal`, a aplicação passa a usar o cabeçalho `X-Forwarded-For` do IIS para registrar o IP real
na auditoria.

---

## 11. Configuração (`config.json`)

Fica em `C:\Apps\DistribuicaoMetas\config.json` (acesso restrito). Depois de alterar, rode `.\servico.ps1 -Acao Reiniciar`.

```json
{
  "porta": 443,
  "host": "0.0.0.0",
  "dbPath": "data\\metas.db",
  "carregarDadosExemplo": false,
  "permitirRecarregarExemplo": false,
  "confiarProxy": false,
  "https": { "pfx": "certificado\\servidor.pfx", "senha": "••••" },
  "auth": {
    "modo": "entra",
    "tenantId": "00000000-0000-0000-0000-000000000000",
    "clientId": "11111111-1111-1111-1111-111111111111",
    "clientSecret": "••••",
    "urlPublica": "https://metas.cooperativa.com.br",
    "administradores": ["ana.souza@cooperativa.com.br"],
    "sessaoHoras": 10,
    "inatividadeMinutos": 120
  }
}
```

| Campo | Descrição |
|---|---|
| `porta`, `host` | Porta e interface de escuta (`127.0.0.1` = só local, para uso com IIS) |
| `dbPath` | Caminho do banco, relativo à pasta da aplicação ou absoluto |
| `carregarDadosExemplo` | `true` popula a cooperativa de exemplo quando o banco está vazio |
| `permitirRecarregarExemplo` | `true` mostra ao administrador o botão que **apaga** o banco e recarrega o exemplo |
| `confiarProxy` | `true` usa `X-Forwarded-For` como IP do usuário (só atrás do IIS) |
| `https.pfx`, `https.senha` | Certificado para HTTPS direto no Node |
| `proxyHttp` | Proxy de saída gravado pelo instalador em `iniciar.cmd` |
| `auth.modo` | `entra` (produção), `desativado` (sem login) ou `simulado` (desenvolvimento, só em `127.0.0.1`) |
| `auth.tenantId`, `auth.clientId`, `auth.clientSecret` | Dados do registro do aplicativo |
| `auth.urlPublica` | Endereço público; o retorno do login é `<urlPublica>/auth/retorno` |
| `auth.administradores` | Logins criados como administradores se ainda não existirem |
| `auth.sessaoHoras`, `auth.inatividadeMinutos` | Duração máxima da sessão e tempo sem uso até expirar |

As variáveis de ambiente `PORT`, `HOST`, `DB_PATH` e `ENTRA_CLIENT_SECRET` têm prioridade sobre o arquivo.

---

## 12. Solução de problemas

| Sintoma | Causa provável | Como resolver |
|---|---|---|
| *"a execução de scripts foi desabilitada"* | ZIP não desbloqueado | `Unblock-File` no ZIP antes de extrair, ou `powershell -ExecutionPolicy Bypass -File ...` |
| *"Node.js não encontrado no PATH"* | PowerShell aberto antes de instalar o Node | Feche e abra um novo PowerShell como administrador |
| *"A aplicação não respondeu em 30 segundos"* | Erro na inicialização | Veja `logs\servidor.log`, por exemplo *"Configuração do Entra ID incompleta"* ou senha do pfx |
| Log: *"A porta 443 já está em uso"* | IIS ou outro serviço na porta | `Get-NetTCPConnection -LocalPort 443`; pare o site padrão do IIS ou use a seção 10.3 |
| Tela da Microsoft: **AADSTS50011** (*redirect URI mismatch*) | URI cadastrado diferente | Cadastre exatamente `<UrlPublica>/auth/retorno` (plataforma Web) |
| **AADSTS7000215 / 7000222** (segredo inválido/expirado) | Segredo errado ou vencido | Seção 9.5 |
| **AADSTS50105** (*não atribuído*) | Atribuição necessária = Sim e usuário fora do grupo | Atribua o usuário/grupo no aplicativo empresarial |
| *"não está cadastrado na Distribuição de Metas"* | Login válido, sem cadastro | Administrador cadastra o login em *Usuários e acessos* |
| *"vinculado a outra conta do Entra ID"* | Conta recriada no Entra ID com o mesmo login | Administrador edita o usuário e marca *Desfazer o vínculo com a conta do Entra ID* |
| *"Não foi possível contatar o Microsoft Entra ID"* | Servidor sem saída para a internet | `Test-NetConnection login.microsoftonline.com -Port 443`; use `-ProxyHttp` |
| *"O id_token expirou / ainda não é válido"* | Relógio do servidor errado | `w32tm /resync`; confira a sincronização com o domínio |
| *"Login expirado"* | Mais de 10 minutos na tela de login, ou outra aba | Clique em *Entrar novamente* |
| Aviso de certificado no navegador | Certificado de AC não confiada ou nome diferente | Use certificado emitido para o nome da `UrlPublica` por AC confiada pelas estações |
| Abre no servidor, mas não nas estações | Firewall do Windows ou de rede | Rode o instalador com `-AbrirFirewall`; confira o `-RedePermitida` |
| Log: `SQLITE_CANTOPEN` | Sem permissão de escrita em `data\` | Rode o `instalar.ps1` de novo (reaplica as permissões) |
| Planejador agência vê "Nenhuma agência vinculada" | Usuário sem agências | Administrador vincula as agências em *Usuários e acessos* |
| GRD vê "Nenhuma agência sob a sua gestão" | Cadastro de GRD sem agências ou usuário sem cadastro de GRD | Vincule as agências em *Cadastros → Gerentes Regionais → Agências* e o cadastro de GRD no usuário |
| Botão "Enviar para validação" desabilitado | Pendências (saldo, alçada, estrutura mudou) ou agência sem GRD | Veja a lista de pendências na Mesa; indique o GRD no cadastro da agência |
| "Carteiras ativas sem grupo não recebem meta" | Carteira cadastrada mas não incluída em nenhum grupo | Inclua-a em *Cadastros → Grupos de Carteira* e regere a sugestão |
