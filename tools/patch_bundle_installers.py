# -*- coding: utf-8 -*-
"""Патчит сборщик бандла: установщики поднимают модель, обмен с CRM и открывают UI."""
from pathlib import Path

path = Path(r"F:\2Aos\bin\2aos-bundle.mjs")
text = path.read_text(encoding="utf-8")
before = text

SH_MODEL = (
    'echo "Готовлю локальную модель 2AOS — это нужно, чтобы агенты работали сразу..."\n'
    'node bin/2aos-setup.mjs --install-runtime --pull || echo "Локальная модель не поднялась: часть задач (перевод, зрение) потребует модели."\n'
    'echo ""\n'
)
PS_MODEL = (
    'Write-Host "Готовлю локальную модель 2AOS — это нужно, чтобы агенты работали сразу..."\n'
    'node bin/2aos-setup.mjs --install-runtime --pull\n'
    'Write-Host ""\n'
)

# 1) install.sh: модель перед запуском ядра
anchor_sh = 'echo "Запускаю 2AOS на http://$A2OS_HOST:$A2OS_PORT ..."'
assert text.count(anchor_sh) == 1, "не найден anchor install.sh"
text = text.replace(anchor_sh, SH_MODEL + anchor_sh)

# 2) install.ps1: модель перед запуском ядра
anchor_ps = 'Write-Host "Запускаю 2AOS на http://$env:A2OS_HOST:$env:A2OS_PORT ..."'
assert text.count(anchor_ps) == 1, "не найден anchor install.ps1"
text = text.replace(anchor_ps, PS_MODEL + anchor_ps)

# 3) вместо apply — полный сценарий установки
assert text.count("node bin/2aos-client.mjs apply") == 2, "ожидалось 2 вхождения apply"
text = text.replace("node bin/2aos-client.mjs apply", "node bin/2aos-client-setup.mjs")

# 4) открыть локальный интерфейс установки
sh_open = (
    'echo "Открываю интерфейс установки: http://$A2OS_HOST:$A2OS_PORT/"\n'
    '( sleep 2; open "http://$A2OS_HOST:$A2OS_PORT/" >/dev/null 2>&1 || xdg-open "http://$A2OS_HOST:$A2OS_PORT/" >/dev/null 2>&1 || true ) &\n'
)
anchor_sh_done = 'echo "Свою обратную связь можно отправлять прямо здесь:'
assert text.count(anchor_sh_done) == 1, "не найден anchor подсказки sh"
text = text.replace(anchor_sh_done, sh_open + anchor_sh_done)

ps_open = (
    'Start-Process "http://$($env:A2OS_HOST):$($env:A2OS_PORT)/"\n'
)
anchor_ps_done = 'Write-Host "Остановить: Stop-Process -Id $($job.Id)"'
assert text.count(anchor_ps_done) == 1, "не найден anchor ps"
text = text.replace(anchor_ps_done, anchor_ps_done + "\n" + ps_open)

# 5) клиентский CLI: перед apply подтверждаем установку в CRM
cli_anchor = "const command = process.argv[2] || 'apply';"
assert text.count(cli_anchor) == 1, "не найден anchor CLI"
exchange_fn = (
    cli_anchor + "\n\n"
    "async function exchange() {\n"
    "  try {\n"
    "    const result = await call('/v1/client/exchange', 'POST', { token: manifest.token, apiKey: manifest.apiKey, entitlementUrl: manifest.entitlementUrl });\n"
    "    if (result.agents && result.agents.length) manifest.agents = result.agents;\n"
    "    console.log('CRM подтвердил установку, агентов в договоре:', manifest.agents.length);\n"
    "  } catch (error) {\n"
    "    console.log('CRM не подтвердил установку (' + error.message + ') — продолжаю с ключом из манифеста.');\n"
    "  }\n"
    "}"
)
text = text.replace(cli_anchor, exchange_fn)

apply_anchor = "if (command === 'apply') {"
assert text.count(apply_anchor) == 1, "не найден anchor apply"
text = text.replace(apply_anchor, "if (command === 'apply') {\n  await exchange();")

path.write_text(text, encoding="utf-8")
print("патч применён, символов:", len(before), "->", len(text))
