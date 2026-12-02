# Запуск агента, если он ещё не работает, и открытие панели.
$ErrorActionPreference = 'SilentlyContinue'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $Root

function Find-Node {
    $command = Get-Command node -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    foreach ($candidate in @('C:\Program Files\nodejs\node.exe', "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
        if (Test-Path $candidate) { return $candidate }
    }
    return $null
}
$node = Find-Node
if (-not $node) { Write-Host '[!] Node.js не найден. Запустите УСТАНОВИТЬ.cmd.' -ForegroundColor Red; exit 1 }

$port = 8787
$busy = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if (-not $busy) {
    $logDir = Join-Path $Root 'logs'
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
    Start-Process -FilePath $node -ArgumentList 'bin/2aos.mjs', 'start' -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDir 'service.out.log') -RedirectStandardError (Join-Path $logDir 'service.err.log')
    Start-Sleep -Seconds 4
    $busy = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
}
if ($busy) { Write-Host '[OK] Агент работает.' -ForegroundColor Green }
else { Write-Host '[!] Агент не запустился — смотрите logs\agent.log.' -ForegroundColor Yellow }
Start-Process "http://127.0.0.1:$port/youtube"
