# Отдельная настройка автозапуска. Запускать от имени администратора.
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $Root
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host '[!] Запустите эту программу от имени администратора.' -ForegroundColor Red
    exit 1
}
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }
if (-not (Test-Path $node)) { Write-Host '[!] Node.js не найден.' -ForegroundColor Red; exit 1 }

$action = New-ScheduledTaskAction -Execute $node -Argument 'bin/2aos.mjs start' -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 3650) -MultipleInstances IgnoreNew -StartWhenAvailable
Register-ScheduledTask -TaskName '2AOS-YouTube' -Action $action -Trigger $trigger -Settings $settings -Description 'Агент YouTube: автозапуск и перезапуск' -Force | Out-Null
Write-Host '[OK] Автозапуск настроен: агент стартует при входе в Windows.' -ForegroundColor Green
