# Запуск будильника: поднимает ядро, если оно ещё не работает, и открывает панель.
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
if (-not $node) { Write-Host '[!] Node.js не найден — запустите client-kit\install-alarm-clock.ps1.' -ForegroundColor Red; exit 1 }

$port = 8787
$busy = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if (-not $busy) {
    $logDir = Join-Path $Root 'logs'
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
    Start-Process -FilePath $node -ArgumentList 'bin/2aos.mjs', 'start' -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDir 'service.out.log') -RedirectStandardError (Join-Path $logDir 'service.err.log')
    Start-Sleep -Seconds 4
    $busy = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
}
if ($busy) { Write-Host '[OK] Будильник работает.' -ForegroundColor Green }
else { Write-Host '[!] Ядро не запустился — смотрите logs\service.err.log.' -ForegroundColor Yellow }
Start-Process "http://127.0.0.1:$port/alarm-clock"
