# Установка будильника на ПК клиента (Windows). Один шаг.
# Что делает: кладёт ключ клиента в .env, поднимает ядро, ставит агента будильника,
# включает автозапуск при входе в Windows и открывает панель будильника.
# Повторный запуск ничего не ломает: ключ и агент уже настроены.
$ErrorActionPreference = 'Stop'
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
if (-not $node) { Write-Host '[!] Node.js не найден. Установите Node.js 24 или новее: https://nodejs.org' -ForegroundColor Red; exit 1 }
$major = [int]((& $node -p 'process.versions.node.split(".")[0]'))
if ($major -lt 24) { Write-Host "[!] Нужен Node.js 24 или новее (сейчас $(& $node -v))" -ForegroundColor Red; exit 1 }

# Ключ клиента: из манифеста комплекта, иначе из .env. Без него панель не увидит ядро.
$envPath = Join-Path $Root '.env'
$envLines = @()
if (Test-Path $envPath) { $envLines = @(Get-Content $envPath) }
$clientKey = ''
$manifestPath = Join-Path $Root '2aos-client.json'
if (Test-Path $manifestPath) {
    try { $clientKey = (Get-Content $manifestPath -Raw | ConvertFrom-Json).apiKey } catch { $clientKey = '' }
}
if (-not $clientKey) {
    $line = $envLines | Where-Object { $_ -match '^A2OS_ADMIN_KEY=' } | Select-Object -First 1
    if ($line) { $clientKey = ($line -split '=', 2)[1].Trim() }
}
if (-not $clientKey) {
    Write-Host '[!] Нет ключа A2OS_ADMIN_KEY: нет 2aos-client.json и нет ключа в .env. Скачайте комплект с ключом в CRM.' -ForegroundColor Red
    exit 1
}
if (-not ($envLines | Where-Object { $_ -match '^A2OS_ADMIN_KEY=' })) {
    $envLines += 'A2OS_ADMIN_KEY=' + $clientKey
}
# Файл без BOM: иначе ядро и установщик не прочитают первую строку.
[System.IO.File]::WriteAllLines($envPath, $envLines)
$env:A2OS_ADMIN_KEY = $clientKey
Write-Host '[OK] Ключ клиента сохранён в .env — панель будет работать и после перезагрузки.' -ForegroundColor Green

$port = 8787
$busy = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if (-not $busy) {
    $logDir = Join-Path $Root 'logs'
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
    Write-Host 'Запускаю ядро 2AOS...'
    Start-Process -FilePath $node -ArgumentList 'bin/2aos.mjs', 'start' -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDir 'service.out.log') -RedirectStandardError (Join-Path $logDir 'service.err.log')
    Start-Sleep -Seconds 5
    $busy = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
}
if (-not $busy) { Write-Host '[!] Ядро не запустилось — смотрите logs\service.err.log' -ForegroundColor Red; exit 1 }
Write-Host '[OK] Ядро работает.' -ForegroundColor Green

Write-Host 'Ставлю агента будильника...'
& $node 'client-kit/setup-alarm-clock.mjs'
if ($LASTEXITCODE -ne 0) { Write-Host '[!] Настройка агента не завершилась — смотрите текст выше.' -ForegroundColor Yellow; exit 1 }

Write-Host 'Включаю автозапуск при входе в Windows...'
$action = New-ScheduledTaskAction -Execute $node -Argument 'bin/2aos.mjs start' -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 3650) -MultipleInstances IgnoreNew -StartWhenAvailable
try {
    Register-ScheduledTask -TaskName '2AOS-AlarmClock' -Action $action -Trigger $trigger -Settings $settings -Description 'Будильник 2AOS: автозапуск при входе в Windows' -Force | Out-Null
    Write-Host '[OK] Автозапуск настроен.' -ForegroundColor Green
} catch {
    Write-Host '[!] Автозапуск не настроен (нужны права администратора). Ядро запускайте вручную.' -ForegroundColor Yellow
}

Start-Process "http://127.0.0.1:$port/alarm-clock"
Write-Host ''
Write-Host 'Готово. Панель будильника открыта в браузере.' -ForegroundColor Green
Write-Host 'Чтобы открыть её позже — запустите client-kit\start-alarm-clock.ps1.'
