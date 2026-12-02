# Установка агента YouTube. Одно действие: запустите УСТАНОВИТЬ.cmd в папке.
#
# Что делает скрипт:
#   1) ставит Node.js, если его нет;
#   2) ставит локальный рантайм моделей и скачивает модель 14B;
#   3) создаёт настройки и папку базы знаний;
#   4) запускает агента как службу и пишет журнал в logs\agent.log;
#   5) включает автозапуск в Windows и сторож;
#   6) открывает панель в браузере.
#
# Данные не покидают компьютер: наружу идут только YouTube и Telegram.

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $Root

$Model = 'qwen3:14b'
$Port = 8787
$TaskName = '2AOS-YouTube'
$WatchName = '2AOS-YouTube-Watchdog'

function Say($text) { Write-Host $text }
function Step($text) { Write-Host ''; Write-Host "--- $text" -ForegroundColor Cyan }

function Refresh-Path {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = (($machine, $user) -join ';')
}
function Find-Node {
    $command = Get-Command node -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    foreach ($candidate in @('C:\Program Files\nodejs\node.exe', "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
        if (Test-Path $candidate) { return $candidate }
    }
    return $null
}
function Find-Ollama {
    $command = Get-Command ollama -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    foreach ($candidate in @("$env:LOCALAPPDATA\Programs\Ollama\ollama.exe", 'C:\Program Files\Ollama\ollama.exe')) {
        if (Test-Path $candidate) { return $candidate }
    }
    return $null
}
function Install-WithWinget($id, $title) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        Say "[!] $title не установлен: нет winget. Скачайте вручную и запустите установку снова." -ForegroundColor Yellow
        return $false
    }
    Say "[*] Ставлю $title (это может занять несколько минут)..."
    & winget install --id $id -e --silent --accept-source-agreements --accept-package-agreements | Out-Null
    Refresh-Path
    return $true
}

Say ''
Say '  Агент YouTube — установка' -ForegroundColor Green
Say '  Работает целиком на вашем компьютере.'

Step '1/6 Проверяю Node.js'
Refresh-Path
$node = Find-Node
if (-not $node) {
    Say '[*] Node.js не найден — ставлю.'
    Install-WithWinget 'OpenJS.NodeJS.LTS' 'Node.js' | Out-Null
    Refresh-Path
    $node = Find-Node
}
if (-not $node) {
    Say '[!] Node.js не установился. Поставьте Node.js 24+ с nodejs.org и запустите установку снова.' -ForegroundColor Red
    exit 1
}
$major = [int]((& $node -p "process.versions.node.split('.')[0]"))
if ($major -lt 24) {
    Say '[*] Версия Node.js старая — ставлю актуальную (24+).'
    Install-WithWinget 'OpenJS.NodeJS' 'актуальный Node.js' | Out-Null
    Refresh-Path
    $node = Find-Node
    if ($node) { $major = [int]((& $node -p "process.versions.node.split('.')[0]")) }
}
if ($major -lt 24) {
    Say "[!] Нужен Node.js 24 или новее (сейчас $(& $node -v)). Поставьте вручную с nodejs.org и запустите снова." -ForegroundColor Red
    exit 1
}
Say "[OK] Node.js $(& $node -v)"

Step '2/6 Проверяю локальный рантайм моделей'
$ollama = Find-Ollama
if (-not $ollama) {
    Say '[*] Локальный рантайм не найден — ставлю (нужны права администратора).'
    Install-WithWinget 'Ollama.Ollama' 'локальный рантайм моделей' | Out-Null
    Refresh-Path
    $ollama = Find-Ollama
}
if (-not $ollama) {
    Say '[!] Локальный рантайм не установился. Агент запустится, но отвечать не сможет.' -ForegroundColor Yellow
} else {
    Say '[OK] Локальный рантайм на месте.'
    $apiReady = $false
    for ($i = 0; $i -lt 30; $i++) {
        try { Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/tags' -TimeoutSec 3 | Out-Null; $apiReady = $true; break } catch { Start-Sleep -Seconds 2 }
    }
    if (-not $apiReady) {
        Say '[*] Рантайм не отвечает — запускаю его.'
        Start-Process -FilePath $ollama -ArgumentList 'serve' -WindowStyle Hidden
        Start-Sleep -Seconds 6
    }
    $models = & $ollama list 2>$null | Out-String
    if ($models -match [regex]::Escape($Model)) {
        Say "[OK] Модель $Model уже скачана."
    } else {
        Say "[*] Скачиваю модель $Model — это около 9 ГБ, нужно один раз. Не выключайте компьютер."
        & $ollama pull $Model
    }
}

Step '3/6 Готовлю настройки и базу знаний'
$envFile = Join-Path $Root '.env'
$adminKey = $null
if (Test-Path $envFile) {
    $line = Select-String -Path $envFile -Pattern '^A2OS_ADMIN_KEY=(.*)$' | Select-Object -First 1
    if ($line) { $adminKey = $line.Matches[0].Groups[1].Value.Trim() }
}
if (-not $adminKey) {
    $adminKey = 'a2os_' + ([guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')).Substring(0, 40)
    if (Test-Path $envFile) {
        Add-Content -Path $envFile -Value ("A2OS_ADMIN_KEY=$adminKey") -Encoding UTF8
    } else {
        $envContent = @(
            'A2OS_HOST=127.0.0.1'
            "A2OS_PORT=$Port"
            'A2OS_DATA_DIR=.2aos'
            'A2OS_LOG_LEVEL=info'
            "A2OS_ADMIN_KEY=$adminKey"
            'A2OS_MODEL_ENABLED=true'
            'A2OS_MODEL_KIND=ollama'
            'A2OS_MODEL_URL=http://127.0.0.1:11434'
            "A2OS_MODEL_NAME=$Model"
            'A2OS_ALLOWED_ENDPOINTS=http://127.0.0.1:11434,http://localhost:11434,https://www.googleapis.com,https://oauth2.googleapis.com'
            'A2OS_YOUTUBE_ENABLED=true'
            'A2OS_YOUTUBE_QUOTA_LIMIT=10000'
            'A2OS_TELEGRAM_BOT_ENABLED=true'
            'A2OS_TELEGRAM_BOT_POLL_SECONDS=5'
            'A2OS_LOG_FILE=logs/agent.log'
            ''
        ) -join [Environment]::NewLine
        Set-Content -Path $envFile -Value $envContent -Encoding UTF8
    }
    Say "[OK] Ключ доступа создан: $adminKey" -ForegroundColor Green
} else {
    Say '[OK] Настройки уже есть.'
}
$manifestPath = Join-Path $Root '2aos-client.json'
if (-not (Test-Path $manifestPath)) {
    $manifestTemplate = @'
{
  "schemaVersion": "2aos.client-bundle/v1",
  "tenant": { "name": "YouTube-агент", "region": "" },
  "apiKey": "__KEY__",
  "trialDays": 0,
  "agents": [ { "slug": "youtube-comments", "name": "Ответы на комментарии YouTube", "trialDays": 0 } ]
}
'@
    Set-Content -Path $manifestPath -Value $manifestTemplate.Replace('__KEY__', $adminKey) -Encoding UTF8
}
$configTemplate = Join-Path $Root 'youtube-config.json'
if (-not (Test-Path $configTemplate)) {
    Copy-Item -Path (Join-Path $PSScriptRoot 'youtube-config.example.json') -Destination $configTemplate -Force
    Say '[OK] Создан youtube-config.json — впишите в него данные канала.'
}
$knowledge = Join-Path $Root 'knowledge'
if (-not (Test-Path $knowledge)) {
    New-Item -ItemType Directory -Path $knowledge -Force | Out-Null
    $templates = Join-Path $PSScriptRoot 'knowledge\*'
    if (Test-Path $templates) {
        Copy-Item -Path $templates -Destination $knowledge -Force
        Say '[OK] Шаблоны базы знаний в папке knowledge — заполните их своими данными.'
    } else {
        Say '[!] Шаблоны базы знаний не найдены в комплекте — заполните папку knowledge вручную.' -ForegroundColor Yellow
    }
} else {
    Say '[OK] База знаний на месте.'
}

Step '4/6 Запускаю агента'
$logDir = Join-Path $Root 'logs'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($busy) {
    Say '[OK] Агент уже работает.'
} else {
    Start-Process -FilePath $node -ArgumentList 'bin/2aos.mjs', 'start' -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDir 'service.out.log') -RedirectStandardError (Join-Path $logDir 'service.err.log')
    Start-Sleep -Seconds 5
    $busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if ($busy) { Say "[OK] Агент запущен, порт $Port." } else { Say '[!] Агент не поднялся — смотрите logs\agent.log.' -ForegroundColor Yellow }
}

Step '5/6 Подключаю канал и Telegram'
& $node (Join-Path $PSScriptRoot 'setup-youtube.mjs')

Step '6/6 Включаю автозапуск'
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Say '[!] Нужны права администратора — автозапуск не настроен.' -ForegroundColor Yellow
    Say '    Запустите setup-autostart.cmd из этой папки правой кнопкой -> Запуск от имени администратора.' -ForegroundColor Yellow
} else {
    try {
        $action = New-ScheduledTaskAction -Execute $node -Argument 'bin/2aos.mjs start' -WorkingDirectory $Root
        $trigger = New-ScheduledTaskTrigger -AtLogOn
        $settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 3650) -MultipleInstances IgnoreNew -StartWhenAvailable
        Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Description 'Агент YouTube: запуск при входе в Windows и перезапуск при сбое' -Force | Out-Null
        Say "[OK] Задача '$TaskName': автозапуск при входе в Windows."

        $watchArgs = '-NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $PSScriptRoot 'watchdog.ps1') + '"'
        $watchAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $watchArgs -WorkingDirectory $Root
        $watchTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
        Register-ScheduledTask -TaskName $WatchName -Action $watchAction -Trigger $watchTrigger -Settings (New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew) -Description 'Сторож: поднимает агента, если он перестал отвечать' -Force | Out-Null
        Say "[OK] Задача '$WatchName': сторож раз в 5 минут."
    } catch {
        Say "[!] Автозапуск не настроен: $($_.Exception.Message)" -ForegroundColor Yellow
    }
}

$desktop = [Environment]::GetFolderPath('Desktop')
if ($desktop) {
    $shortcut = Join-Path $desktop 'Агент YouTube.url'
    $urlContent = "[InternetShortcut]`r`nURL=http://127.0.0.1:$Port/youtube`r`nIconFile=$node`r`nIconIndex=0`r`n"
    Set-Content -Path $shortcut -Value $urlContent -Encoding ASCII
    Say '[OK] Ярлык «Агент YouTube» на рабочем столе.'
}

Write-Host ''
Write-Host '  Готово.' -ForegroundColor Green
Write-Host ''
Write-Host "  Панель агента:   http://127.0.0.1:$Port/youtube"
Write-Host '  Журнал работы:   logs\agent.log'
Write-Host '  Заявки:          leads.md'
Write-Host '  База знаний:     knowledge\'
Write-Host ''
Write-Host '  Что сделать дальше (всё в браузере, файлы править не нужно):'
Write-Host '   1. В Google Cloud включите YouTube Data API v3 и создайте OAuth-клиент.'
Write-Host '      Подробности: docs\YOUTUBE-AGENT.md'
Write-Host '   2. Откройте панель, вставьте Client ID, Client Secret и Telegram.'
Write-Host '   3. На странице Google нажмите «Разрешить» — и канал подключён.'
Write-Host '   4. Заполните базу знаний на панели: услуги, цены, частые вопросы.'
Write-Host ''
try { Start-Process "http://127.0.0.1:$Port/youtube" } catch { }
