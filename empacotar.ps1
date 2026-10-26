<#
.SYNOPSIS
  Gera o pacote de instalação dist\distribuicao-metas-<versão>.zip (+ .sha256).
  Roda os testes antes, a menos que -SemTestes seja informado.
#>
[CmdletBinding()]
param([switch]$SemTestes)

$ErrorActionPreference = 'Stop'
$Raiz = $PSScriptRoot
$versao = (Get-Content (Join-Path $Raiz 'package.json') -Raw | ConvertFrom-Json).version
$nome = "distribuicao-metas-$versao"
$dist = Join-Path $Raiz 'dist'
$staging = Join-Path $dist $nome
$zip = Join-Path $dist "$nome.zip"

if (-not $SemTestes) {
  Write-Host '==> Executando testes' -ForegroundColor Cyan
  Push-Location $Raiz
  try { & npm.cmd test; if ($LASTEXITCODE -ne 0) { throw 'Testes falharam: pacote não gerado.' } } finally { Pop-Location }
}

Write-Host "==> Montando $nome" -ForegroundColor Cyan
if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
if (Test-Path $zip) { Remove-Item $zip -Force }
New-Item -ItemType Directory -Force -Path $staging | Out-Null
foreach ($item in 'server.js', 'package.json', 'README.md', 'INSTALACAO.md', 'src', 'shared', 'public', 'scripts') {
  Copy-Item (Join-Path $Raiz $item) (Join-Path $staging $item) -Recurse
}

# O Windows PowerShell 5.1 lê .ps1 sem BOM como ANSI: grava com BOM para preservar acentos.
$utf8ComBom = New-Object System.Text.UTF8Encoding $true
Get-ChildItem $staging -Recurse -Filter *.ps1 | ForEach-Object {
  $texto = [System.IO.File]::ReadAllText($_.FullName, [System.Text.Encoding]::UTF8)
  [System.IO.File]::WriteAllText($_.FullName, $texto, $utf8ComBom)
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($staging, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $true)
Remove-Item $staging -Recurse -Force

$hash = (Get-FileHash $zip -Algorithm SHA256).Hash
Set-Content -Path "$zip.sha256" -Value "$hash  $nome.zip" -Encoding ASCII
Write-Host ''
Write-Host "Pacote: $zip ($([math]::Round((Get-Item $zip).Length / 1KB)) KB)" -ForegroundColor Green
Write-Host "SHA-256: $hash"
