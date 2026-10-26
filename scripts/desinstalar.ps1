#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Remove a Distribuição de Metas: para a aplicação e remove tarefas agendadas e regra de firewall.
  Por padrão os arquivos e o banco de dados são mantidos.

.EXAMPLE
  .\desinstalar.ps1                              # mantém a pasta e os dados
  .\desinstalar.ps1 -RemoverAplicacao            # remove a aplicação, mantém data\ e backups\
  .\desinstalar.ps1 -RemoverAplicacao -RemoverDados   # remove tudo
#>
[CmdletBinding()]
param(
  [string]$Destino = (Split-Path -Parent $PSScriptRoot),
  [switch]$RemoverAplicacao,
  [switch]$RemoverDados
)

$ErrorActionPreference = 'Stop'
$Destino = [System.IO.Path]::GetFullPath($Destino)
if (-not (Test-Path (Join-Path $Destino 'server.js'))) { throw "Nenhuma instalação encontrada em $Destino." }

Write-Host '==> Parando a aplicação' -ForegroundColor Cyan
& (Join-Path $Destino 'scripts\servico.ps1') -Acao Parar

Write-Host '==> Removendo tarefas agendadas e regra de firewall' -ForegroundColor Cyan
foreach ($tarefa in 'DistribuicaoMetas', 'DistribuicaoMetas-Backup') {
  if (Get-ScheduledTask -TaskName $tarefa -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $tarefa -Confirm:$false
    Write-Host "Tarefa removida: $tarefa"
  }
}
Get-NetFirewallRule -Name 'DistribuicaoMetas-HTTP' -ErrorAction SilentlyContinue | Remove-NetFirewallRule

if ($RemoverAplicacao) {
  Write-Host '==> Removendo arquivos' -ForegroundColor Cyan
  $manter = if ($RemoverDados) { @() } else { @('data', 'backups') }
  Get-ChildItem $Destino -Force | Where-Object { $manter -notcontains $_.Name } | Remove-Item -Recurse -Force
  if ($RemoverDados) { Remove-Item $Destino -Recurse -Force -ErrorAction SilentlyContinue }
}

Write-Host ''
Write-Host 'Desinstalação concluída.' -ForegroundColor Green
if (-not $RemoverDados) { Write-Host "Banco de dados e backups preservados em $Destino." }
