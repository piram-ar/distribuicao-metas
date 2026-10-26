<#
.SYNOPSIS
  Inicia, para, reinicia ou mostra o status da Distribuição de Metas.

.EXAMPLE
  .\servico.ps1 -Acao Status
  .\servico.ps1 -Acao Reiniciar
#>
[CmdletBinding()]
param(
  [ValidateSet('Iniciar', 'Parar', 'Reiniciar', 'Status')]
  [string]$Acao = 'Status'
)

$ErrorActionPreference = 'Stop'
$NomeTarefa = 'DistribuicaoMetas'
$Raiz = Split-Path -Parent $PSScriptRoot
$ServidorJs = Join-Path $Raiz 'server.js'

function Obter-Config {
  $arquivo = Join-Path $Raiz 'config.json'
  if (Test-Path $arquivo) { return Get-Content $arquivo -Raw -Encoding UTF8 | ConvertFrom-Json }
  return [pscustomobject]@{ porta = 3000 }
}

# Endereço local da aplicação (https quando o Node tem certificado).
function Obter-Url {
  $config = Obter-Config
  $protocolo = if ($config.https -and $config.https.pfx) { 'https' } else { 'http' }
  return "${protocolo}://localhost:$($config.porta)"
}

# O certificado é emitido para o nome público, não para localhost: só a verificação local o aceita assim.
if (-not ('ValidacaoLocal' -as [type])) {
  Add-Type @'
using System.Net;
using System.Net.Security;
using System.Security.Cryptography.X509Certificates;
public static class ValidacaoLocal {
  public static bool Aceitar(object s, X509Certificate c, X509Chain ch, SslPolicyErrors e) {
    var r = s as HttpWebRequest;
    return e == SslPolicyErrors.None || (r != null && r.RequestUri.IsLoopback);
  }
}
'@
}
[System.Net.ServicePointManager]::ServerCertificateValidationCallback = [System.Net.Security.RemoteCertificateValidationCallback][ValidacaoLocal]::Aceitar
[System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12

# Processos node.exe desta instalação (identificados pelo caminho completo do server.js).
function Obter-Processos {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($ServidorJs) }
}

function Parar {
  if (Get-ScheduledTask -TaskName $NomeTarefa -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $NomeTarefa -ErrorAction SilentlyContinue
  }
  foreach ($p in Obter-Processos) { Stop-Process -Id $p.ProcessId -Force -Confirm:$false -ErrorAction SilentlyContinue }
  for ($i = 0; $i -lt 20 -and (Obter-Processos); $i++) { Start-Sleep -Milliseconds 500 }
  if (Obter-Processos) { throw 'Não foi possível encerrar o processo da aplicação.' }
  Write-Host 'Aplicação parada.'
}

function Testar-Saude {
  param([int]$Tentativas = 1)
  $url = Obter-Url
  for ($i = 0; $i -lt $Tentativas; $i++) {
    try {
      $r = Invoke-RestMethod -Uri "$url/api/saude" -TimeoutSec 3 -UseBasicParsing
      if ($r.ok) { return $r }
    } catch { }
    if ($i -lt $Tentativas - 1) { Start-Sleep -Seconds 1 }
  }
  return $null
}

function Iniciar {
  if (-not (Get-ScheduledTask -TaskName $NomeTarefa -ErrorAction SilentlyContinue)) {
    throw "Tarefa agendada '$NomeTarefa' não encontrada. Execute o instalar.ps1."
  }
  if (Obter-Processos) { Write-Host 'A aplicação já está em execução.'; return }
  Start-ScheduledTask -TaskName $NomeTarefa
  $saude = Testar-Saude -Tentativas 30
  if (-not $saude) {
    throw "A aplicação não respondeu em 30 segundos. Verifique $(Join-Path $Raiz 'logs\servidor.log')."
  }
  Write-Host "Aplicação no ar: $(Obter-Url) (versão $($saude.versao), Node.js $($saude.node))." -ForegroundColor Green
}

switch ($Acao) {
  'Iniciar' { Iniciar }
  'Parar' { Parar }
  'Reiniciar' { Parar; Iniciar }
  'Status' {
    $tarefa = Get-ScheduledTask -TaskName $NomeTarefa -ErrorAction SilentlyContinue
    $info = if ($tarefa) { Get-ScheduledTaskInfo -TaskName $NomeTarefa } else { $null }
    $processos = @(Obter-Processos)
    $saude = Testar-Saude
    [pscustomobject]@{
      Tarefa          = if ($tarefa) { $tarefa.State } else { 'não instalada' }
      UltimaExecucao  = if ($info) { $info.LastRunTime } else { $null }
      UltimoResultado = if ($info) { '0x{0:X}' -f $info.LastTaskResult } else { $null }
      Processo        = if ($processos.Count) { "node.exe (PID $($processos[0].ProcessId))" } else { 'parado' }
      Url             = Obter-Url
      Respondendo     = [bool]$saude
      Versao          = if ($saude) { $saude.versao } else { $null }
    } | Format-List
  }
}
