# Сторож: если агент не отвечает — поднимает его заново.
# Запускается по расписанию Windows раз в 5 минут.
$ErrorActionPreference = 'SilentlyContinue'
Set-Location $PSScriptRoot
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

$port = 8787
$health = "http://127.0.0.1:$port/health/ready"
$logFile = Join-Path $Root 'logs\agent.log'

function Write-Log($text) {
    try {
        New-Item -ItemType Directory -Path (Join-Path $Root 'logs') -Force | Out-Null
        Add-Content -Path $logFile -Value ((Get-Date -Format s) + ' WATCHDOG ' + $text) -Encoding UTF8
    } catch { }
}

try {
    $response = Invoke-WebRequest -Uri $health -TimeoutSec 8 -UseBasicParsing
    if ($response.StatusCode -eq 200) { exit 0 }
} catch { }

# Порт занят другим процессом — значит сервис жив, трогать нечего.
$busy = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($busy) { exit 0 }

function Find-Node {
    $command = Get-Command node -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    foreach ($candidate in @('C:\Program Files\nodejs\node.exe', "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
        if (Test-Path $candidate) { return $candidate }
    }
    return $null
}
$node = Find-Node
if (-not $node) { Write-Log 'node не найден — перезапуск невозможен'; exit 1 }

Write-Log "агент не отвечает ($health) — перезапускаю"
Start-Process -FilePath $node -ArgumentList 'bin/2aos.mjs', 'start' -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $Root 'logs\service.out.log') -RedirectStandardError (Join-Path $Root 'logs\service.err.log')
Start-Sleep -Seconds 5
