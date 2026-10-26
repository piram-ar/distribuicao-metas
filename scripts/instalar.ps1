#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Instala (ou atualiza) a Distribuição de Metas no Windows Server.

.DESCRIPTION
  - Verifica o Node.js (22.13 ou superior; recomendado 24 LTS).
  - Copia a aplicação para a pasta de destino, preservando data\, logs\, backups\, certificado\ e config.json.
  - Configura o login pelo Microsoft Entra ID (OpenID Connect) e o(s) administrador(es) inicial(is).
  - Opcional: HTTPS direto no Node com certificado .pfx (ou HTTPS no IIS, com -SomenteLocal).
  - Registra a tarefa agendada "DistribuicaoMetas", que inicia a aplicação com o Windows,
    roda como NETWORK SERVICE e reinicia em caso de falha.
  - Opcional: libera a porta no Firewall do Windows e agenda backup diário.

.EXAMPLE
  # Primeira instalação com Entra ID e HTTPS no próprio Node (porta 443):
  .\instalar.ps1 -TenantId '<id-do-locatario>' -ClientId '<id-do-aplicativo>' `
    -UrlPublica 'https://metas.cooperativa.com.br' -Administrador 'ti.planejamento@cooperativa.com.br' `
    -CertificadoPfx 'C:\Temp\metas.pfx' -AbrirFirewall -BackupDiario

.EXAMPLE
  # Atualização de versão: mantém config.json, banco, certificado e segredo.
  .\instalar.ps1
#>
[CmdletBinding()]
param(
  [string]$Destino = 'C:\Apps\DistribuicaoMetas',
  [ValidateRange(1, 65535)]
  [int]$Porta = 3000,
  # Escuta apenas em 127.0.0.1 (use quando houver IIS/proxy reverso na frente).
  [switch]$SomenteLocal,
  # Carrega a cooperativa de exemplo se o banco estiver vazio (homologação/treinamento).
  [switch]$DadosExemplo,
  [switch]$AbrirFirewall,
  # Endereços remotos permitidos na regra de firewall: LocalSubnet, um IP, uma faixa CIDR ou Any.
  [string[]]$RedePermitida = @('LocalSubnet'),
  [switch]$BackupDiario,
  [string]$HorarioBackup = '02:00',
  [ValidateRange(1, 3650)]
  [int]$DiasRetencaoBackup = 30,
  # Caminho do node.exe, se não estiver no PATH.
  [string]$NodePath,

  # ---- Microsoft Entra ID ----
  # ID do diretório (locatário) e ID do aplicativo (cliente), da página "Visão geral" do registro do aplicativo.
  [string]$TenantId,
  [string]$ClientId,
  # Valor do segredo do cliente. Se omitido numa primeira instalação, é solicitado sem eco na tela.
  [string]$ClientSecret,
  # Endereço pelo qual os usuários acessam a aplicação (https://...). O URI de redirecionamento é <UrlPublica>/auth/retorno.
  [string]$UrlPublica,
  # Login(s) Entra ID dos administradores iniciais (criados no banco se ainda não existirem).
  [string[]]$Administrador,
  # Instala sem login (todos entram como administrador). Não recomendado em produção.
  [switch]$SemAutenticacao,

  # ---- HTTPS no Node ----
  # Certificado .pfx (com chave privada) do nome usado em -UrlPublica. A senha é solicitada se omitida.
  [string]$CertificadoPfx,
  [string]$SenhaCertificado,

  # Proxy HTTP de saída para alcançar login.microsoftonline.com (ex.: http://proxy.coop.local:8080).
  [string]$ProxyHttp
)

$ErrorActionPreference = 'Stop'
$NomeTarefa = 'DistribuicaoMetas'
$NomeTarefaBackup = 'DistribuicaoMetas-Backup'
$NomeRegraFirewall = 'DistribuicaoMetas-HTTP'
$Origem = Split-Path -Parent $PSScriptRoot
$Destino = [System.IO.Path]::GetFullPath($Destino)
# Contas pelo SID: os nomes mudam com o idioma do Windows ("SERVIÇO DE REDE", "Administradores").
$SidRede = 'S-1-5-20'
$SidAdministradores = 'S-1-5-32-544'
$SidSistema = 'S-1-5-18'
$ContaRede = (New-Object System.Security.Principal.SecurityIdentifier $SidRede).Translate([System.Security.Principal.NTAccount]).Value

function Passo([string]$texto) { Write-Host "`n==> $texto" -ForegroundColor Cyan }

function Ler-Segredo([string]$rotulo) {
  $seguro = Read-Host -Prompt $rotulo -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($seguro)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

# PSCustomObject (ConvertFrom-Json) → hashtable ordenada, para editar e regravar o config.json.
function ConvertTo-Ordenado($valor) {
  if ($valor -is [System.Management.Automation.PSCustomObject]) {
    $h = [ordered]@{}
    foreach ($p in $valor.PSObject.Properties) { $h[$p.Name] = ConvertTo-Ordenado $p.Value }
    return $h
  }
  if ($valor -is [System.Array]) { return , @($valor | ForEach-Object { ConvertTo-Ordenado $_ }) }
  return $valor
}

function Testar-Guid([string]$valor, [string]$nome) {
  $g = [guid]::Empty
  if (-not [guid]::TryParse($valor, [ref]$g)) { throw "$nome deve ser um GUID (ex.: 8a1f...-....). Valor recebido: '$valor'." }
}

# Somente Administradores e SYSTEM controlam o arquivo; a conta do serviço apenas lê.
function Proteger([string]$caminho) {
  $h = if (Test-Path $caminho -PathType Container) { '(OI)(CI)' } else { '' }
  & icacls.exe $caminho /inheritance:r /grant:r "*${SidAdministradores}:${h}F" "*${SidSistema}:${h}F" "*${SidRede}:${h}R" /C /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Falha ao restringir permissões de $caminho." }
}

# ---------------------------------------------------------------- Node.js
Passo 'Verificando o Node.js'
if (-not $NodePath) {
  $comando = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $comando) {
    throw 'Node.js não encontrado no PATH. Instale o Node.js 24 LTS (x64) e abra um NOVO PowerShell como administrador.'
  }
  $NodePath = $comando.Source
}
if (-not (Test-Path $NodePath)) { throw "node.exe não encontrado em $NodePath." }
$versaoNode = (& $NodePath --version).Trim().TrimStart('v')
if ([version]$versaoNode -lt [version]'22.13.0') {
  throw "Node.js $versaoNode encontrado; é necessário 22.13 ou superior (recomendado 24 LTS)."
}
if ($ProxyHttp -and [version]$versaoNode -lt [version]'24.5.0') {
  throw "O proxy de saída (-ProxyHttp) requer Node.js 24.5 ou superior; encontrado $versaoNode."
}
Write-Host "Node.js $versaoNode em $NodePath"

# ---------------------------------------------------------------- Validação dos parâmetros
$arquivoConfig = Join-Path $Destino 'config.json'
$configAtual = if (Test-Path $arquivoConfig) { ConvertTo-Ordenado (Get-Content $arquivoConfig -Raw -Encoding UTF8 | ConvertFrom-Json) } else { $null }
$authAtual = if ($configAtual -and $configAtual.Contains('auth')) { $configAtual['auth'] } else { $null }
$parametrosEntra = @('TenantId', 'ClientId', 'ClientSecret', 'UrlPublica', 'Administrador') | Where-Object { $PSBoundParameters.ContainsKey($_) }

if ($SemAutenticacao -and $parametrosEntra) { throw '-SemAutenticacao não pode ser usado com os parâmetros do Entra ID.' }
# Atualização sem parâmetros do Entra ID preserva a seção auth existente (entra ou desativado).
if (-not $SemAutenticacao -and ($parametrosEntra -or -not $authAtual)) {
  # Primeira configuração do Entra ID (ou alteração, ex.: novo segredo): completa com o que já existe no config.json.
  $base = if ($authAtual -and $authAtual['modo'] -eq 'entra') { $authAtual } else { @{} }
  if (-not $TenantId) { $TenantId = $base['tenantId'] }
  if (-not $ClientId) { $ClientId = $base['clientId'] }
  if (-not $UrlPublica) { $UrlPublica = $base['urlPublica'] }
  if (-not $Administrador) { $Administrador = @($base['administradores']) | Where-Object { $_ } }
  $faltando = @()
  if (-not $TenantId) { $faltando += '-TenantId' }
  if (-not $ClientId) { $faltando += '-ClientId' }
  if (-not $UrlPublica) { $faltando += '-UrlPublica' }
  if (-not $Administrador) { $faltando += '-Administrador' }
  if ($faltando) {
    throw "Para o login pelo Microsoft Entra ID informe: $($faltando -join ', '). Veja a seção 'Microsoft Entra ID' do INSTALACAO.md (ou use -SemAutenticacao para instalar sem login)."
  }
  Testar-Guid $TenantId '-TenantId'
  Testar-Guid $ClientId '-ClientId'
  $uri = $null
  if (-not [Uri]::TryCreate($UrlPublica, 'Absolute', [ref]$uri) -or $uri.Scheme -ne 'https') {
    throw "-UrlPublica deve ser um endereço https:// (o Entra ID não aceita http fora de localhost). Valor: '$UrlPublica'."
  }
  $UrlPublica = $uri.GetLeftPart([UriPartial]::Authority)
  foreach ($login in $Administrador) { if ($login -notmatch '^[^\s@]+@[^\s@]+\.[^\s@]+$') { throw "Login de administrador inválido: '$login' (use usuario@dominio)." } }
  if (-not $ClientSecret) { $ClientSecret = $base['clientSecret'] }
  if (-not $ClientSecret) { $ClientSecret = Ler-Segredo 'Valor do segredo do cliente (Entra ID)' }
  if (-not $ClientSecret) { throw 'O segredo do cliente é obrigatório.' }
}
if ($CertificadoPfx) {
  if (-not (Test-Path $CertificadoPfx)) { throw "Certificado não encontrado: $CertificadoPfx" }
  if (-not $PSBoundParameters.ContainsKey('SenhaCertificado')) { $SenhaCertificado = Ler-Segredo 'Senha do arquivo .pfx' }
  try {
    $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2((Resolve-Path $CertificadoPfx).Path, $SenhaCertificado)
  } catch { throw "Não foi possível abrir o .pfx (senha incorreta ou arquivo inválido): $($_.Exception.Message)" }
  if (-not $cert.HasPrivateKey) { throw 'O .pfx não contém a chave privada.' }
  if ($cert.NotAfter -lt (Get-Date)) { throw "O certificado expirou em $($cert.NotAfter)." }
  Write-Host "Certificado: $($cert.Subject) (válido até $($cert.NotAfter.ToString('d')))"
  if (-not $PSBoundParameters.ContainsKey('Porta') -and -not $configAtual) { $Porta = 443 }
}

# ---------------------------------------------------------------- Arquivos
$atualizacao = Test-Path (Join-Path $Destino 'server.js')
if ($atualizacao) {
  Passo 'Instalação existente encontrada: parando a aplicação para atualizar'
  & (Join-Path $Destino 'scripts\servico.ps1') -Acao Parar
}

Passo "Copiando a aplicação para $Destino"
New-Item -ItemType Directory -Force -Path $Destino | Out-Null
if ([System.IO.Path]::GetFullPath($Origem).TrimEnd('\') -ieq $Destino.TrimEnd('\')) {
  Write-Host 'Executando a partir da pasta de destino: cópia de arquivos ignorada.'
} else {
  foreach ($item in 'server.js', 'package.json', 'README.md', 'INSTALACAO.md', 'src', 'shared', 'public', 'scripts') {
    $de = Join-Path $Origem $item
    if (-not (Test-Path $de)) { continue }
    $para = Join-Path $Destino $item
    if (Test-Path $para) { Remove-Item $para -Recurse -Force }
    Copy-Item $de $para -Recurse
  }
}
foreach ($pasta in 'data', 'logs', 'backups') { New-Item -ItemType Directory -Force -Path (Join-Path $Destino $pasta) | Out-Null }
Get-ChildItem $Destino -Recurse -File | Unblock-File

Passo 'Ajustando permissões (NETWORK SERVICE)'
& icacls.exe $Destino /grant "*${SidRede}:(OI)(CI)RX" /T /C /Q | Out-Null
foreach ($pasta in 'data', 'logs', 'backups') {
  & icacls.exe (Join-Path $Destino $pasta) /grant "*${SidRede}:(OI)(CI)M" /T /C /Q | Out-Null
}
Write-Host "Leitura na aplicação; modificação em data\, logs\ e backups\ para $ContaRede."

if ($CertificadoPfx) {
  $pastaCert = Join-Path $Destino 'certificado'
  New-Item -ItemType Directory -Force -Path $pastaCert | Out-Null
  Copy-Item $CertificadoPfx (Join-Path $pastaCert 'servidor.pfx') -Force
  Proteger $pastaCert
  Write-Host 'Certificado copiado para certificado\servidor.pfx (acesso restrito).'
}

# ---------------------------------------------------------------- Configuração
Passo 'Configuração'
if ($configAtual) {
  $config = $configAtual
  if ($PSBoundParameters.ContainsKey('Porta') -or $CertificadoPfx) { $config['porta'] = $Porta }
  if ($PSBoundParameters.ContainsKey('SomenteLocal')) { $config['host'] = if ($SomenteLocal) { '127.0.0.1' } else { '0.0.0.0' } }
  if ($PSBoundParameters.ContainsKey('DadosExemplo')) { $config['carregarDadosExemplo'] = [bool]$DadosExemplo }
  Write-Host 'config.json existente atualizado (valores não informados foram preservados).'
} else {
  $config = [ordered]@{
    porta                     = $Porta
    host                      = if ($SomenteLocal) { '127.0.0.1' } else { '0.0.0.0' }
    dbPath                    = 'data\metas.db'
    carregarDadosExemplo      = [bool]$DadosExemplo
    permitirRecarregarExemplo = $false
  }
  Write-Host 'config.json criado.'
}
if ($SemAutenticacao) {
  $config['auth'] = [ordered]@{ modo = 'desativado' }
} elseif ($TenantId) {
  $anterior = if ($authAtual) { $authAtual } else { @{} }
  $config['auth'] = [ordered]@{
    modo               = 'entra'
    tenantId           = $TenantId
    clientId           = $ClientId
    clientSecret       = $ClientSecret
    urlPublica         = $UrlPublica
    administradores    = @($Administrador)
    sessaoHoras        = if ($anterior['sessaoHoras']) { $anterior['sessaoHoras'] } else { 10 }
    inatividadeMinutos = if ($anterior['inatividadeMinutos']) { $anterior['inatividadeMinutos'] } else { 120 }
  }
}
if ($CertificadoPfx) { $config['https'] = [ordered]@{ pfx = 'certificado\servidor.pfx'; senha = $SenhaCertificado } }
if ($PSBoundParameters.ContainsKey('ProxyHttp')) { $config['proxyHttp'] = $ProxyHttp }
# Atrás do IIS (escutando só em 127.0.0.1), o IP do usuário vem no cabeçalho X-Forwarded-For.
$config['confiarProxy'] = ($config['host'] -eq '127.0.0.1')

$config | ConvertTo-Json -Depth 5 | Set-Content -Path $arquivoConfig -Encoding UTF8
Proteger $arquivoConfig
$Porta = [int]$config['porta']
$modoAuth = if ($config.Contains('auth')) { $config['auth']['modo'] } else { 'desativado' }
$usaHttps = $config.Contains('https') -and $config['https']
Write-Host "config.json gravado (somente Administradores e SYSTEM; leitura para $ContaRede)."
Write-Host "  Porta: $Porta   Escuta: $($config['host'])   Autenticação: $modoAuth   HTTPS no Node: $(if ($usaHttps) { 'sim' } else { 'não' })"

[ordered]@{
  versao      = (Get-Content (Join-Path $Destino 'package.json') -Raw | ConvertFrom-Json).version
  nodePath    = $NodePath
  nodeVersao  = $versaoNode
  instaladoEm = (Get-Date).ToString('s')
} | ConvertTo-Json | Set-Content -Path (Join-Path $Destino 'instalacao.json') -Encoding UTF8

# Script de inicialização chamado pela tarefa agendada (gira o log acima de 10 MB).
$linhasProxy = if ($config['proxyHttp']) {
  "set `"HTTPS_PROXY=$($config['proxyHttp'])`"`r`nset `"HTTP_PROXY=$($config['proxyHttp'])`"`r`nset `"NO_PROXY=localhost,127.0.0.1`"`r`nset NODE_USE_ENV_PROXY=1`r`n"
} else { '' }
$iniciar = @"
@echo off
cd /d "%~dp0"
$linhasProxy for %%F in ("logs\servidor.log") do if %%~zF GTR 10485760 move /y "logs\servidor.log" "logs\servidor.anterior.log" >nul
"$NodePath" --disable-warning=ExperimentalWarning "%~dp0server.js" >> "logs\servidor.log" 2>&1
"@
Set-Content -Path (Join-Path $Destino 'iniciar.cmd') -Value $iniciar -Encoding Default

# ---------------------------------------------------------------- Tarefa agendada
Passo "Registrando a tarefa agendada '$NomeTarefa'"
$acao = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"`"$Destino\iniciar.cmd`"`"" -WorkingDirectory $Destino
$gatilho = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId $ContaRede -LogonType ServiceAccount -RunLevel Limited
$opcoes = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $NomeTarefa -Action $acao -Trigger $gatilho -Principal $principal -Settings $opcoes `
  -Description 'Distribuição de Metas — servidor web (Node.js). Inicia com o Windows.' -Force | Out-Null
Write-Host "Tarefa registrada: inicia com o Windows como $ContaRede e reinicia a cada 1 min em caso de falha."

if ($BackupDiario) {
  Passo "Agendando backup diário às $HorarioBackup (retenção de $DiasRetencaoBackup dias)"
  $acaoBackup = New-ScheduledTaskAction -Execute 'powershell.exe' -WorkingDirectory $Destino `
    -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$Destino\scripts\backup.ps1`" -DiasRetencao $DiasRetencaoBackup"
  $gatilhoBackup = New-ScheduledTaskTrigger -Daily -At $HorarioBackup
  $opcoesBackup = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 1)
  Register-ScheduledTask -TaskName $NomeTarefaBackup -Action $acaoBackup -Trigger $gatilhoBackup -Principal $principal -Settings $opcoesBackup `
    -Description 'Distribuição de Metas — backup diário do banco de dados.' -Force | Out-Null
}

# ---------------------------------------------------------------- Firewall
if ($AbrirFirewall) {
  Passo "Liberando a porta TCP $Porta no Firewall do Windows (origem: $($RedePermitida -join ', '))"
  Get-NetFirewallRule -Name $NomeRegraFirewall -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  New-NetFirewallRule -Name $NomeRegraFirewall -DisplayName "Distribuição de Metas (TCP $Porta)" -Direction Inbound `
    -Protocol TCP -LocalPort $Porta -Action Allow -RemoteAddress $RedePermitida -Profile Domain, Private | Out-Null
}

# ---------------------------------------------------------------- Início
Passo 'Iniciando a aplicação'
& (Join-Path $Destino 'scripts\servico.ps1') -Acao Iniciar

$protocolo = if ($usaHttps) { 'https' } else { 'http' }
$nomeServidor = [System.Net.Dns]::GetHostName()
Write-Host ''
Write-Host ($(if ($atualizacao) { 'Atualização concluída.' } else { 'Instalação concluída.' })) -ForegroundColor Green
if ($modoAuth -eq 'entra') {
  Write-Host "  Acesso dos usuários: $($config['auth']['urlPublica'])"
  Write-Host "  URI de redirecionamento (cadastre no Entra ID, plataforma Web): $($config['auth']['urlPublica'])/auth/retorno" -ForegroundColor Yellow
  Write-Host "  Administrador(es) inicial(is): $(@($config['auth']['administradores']) -join ', ')"
} else {
  Write-Host "  Neste servidor:   ${protocolo}://localhost:$Porta"
  if ($config['host'] -ne '127.0.0.1') { Write-Host "  Pela rede:        ${protocolo}://${nomeServidor}:$Porta" }
  Write-Host '  Atenção: autenticação DESATIVADA — qualquer pessoa com acesso à rede entra como administrador.' -ForegroundColor Yellow
}
Write-Host "  Pasta:            $Destino"
Write-Host "  Banco de dados:   $(Join-Path $Destino 'data\metas.db')"
Write-Host "  Log:              $(Join-Path $Destino 'logs\servidor.log')"
if (-not $AbrirFirewall -and $config['host'] -ne '127.0.0.1') {
  Write-Host "  Atenção: a porta $Porta não foi liberada no firewall (use -AbrirFirewall para acesso pela rede)." -ForegroundColor Yellow
}
