<#
.SYNOPSIS
  Gera um backup consistente do banco (seguro com a aplicação em execução) e remove os antigos.

.EXAMPLE
  .\backup.ps1
  .\backup.ps1 -Pasta 'E:\Backups\DistribuicaoMetas' -DiasRetencao 90
#>
[CmdletBinding()]
param(
  [string]$Pasta,
  [ValidateRange(0, 3650)]
  [int]$DiasRetencao = 30
)

$ErrorActionPreference = 'Stop'
$Raiz = Split-Path -Parent $PSScriptRoot
if (-not $Pasta) { $Pasta = Join-Path $Raiz 'backups' }

$NodePath = $null
$instalacao = Join-Path $Raiz 'instalacao.json'
if (Test-Path $instalacao) { $NodePath = (Get-Content $instalacao -Raw | ConvertFrom-Json).nodePath }
if (-not $NodePath -or -not (Test-Path $NodePath)) { $NodePath = (Get-Command node.exe -ErrorAction Stop).Source }

Push-Location $Raiz
try {
  & $NodePath --disable-warning=ExperimentalWarning (Join-Path $Raiz 'src\backup.js') $Pasta $DiasRetencao
  if ($LASTEXITCODE -ne 0) { throw "O backup falhou (código $LASTEXITCODE)." }
} finally {
  Pop-Location
}
