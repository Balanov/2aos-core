"""Готовит клиентский бандл 2AOS: универсальный ZIP + установочные скрипты,
    принимающие манифест по ссылке (его выдаёт CRM)."""
import io
import re

P = r'F:\2Aos\bin\2aos-bundle.mjs'
src = io.open(P, encoding='utf-8').read()

# 1) install.sh: манифест может прийти по ссылке
old = """const INSTALL_SH = `#!/usr/bin/env bash
# Запуск 2AOS у клиента. Один шаг.
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Нужен Node.js 24 или новее: https://nodejs.org"
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "Нужен Node.js 24 или новее (сейчас $(node -v))"
  exit 1
fi

export A2OS_ADMIN_KEY="$(node -p 'require("./2aos-client.json").apiKey')"
export A2OS_PORT="\\${A2OS_PORT:-8787}"
export A2OS_HOST="\\${A2OS_HOST:-127.0.0.1}"
"""
new = """const INSTALL_SH = `#!/usr/bin/env bash
# Запуск 2AOS у клиента. Один шаг.
#   ./install.sh [ссылка-на-манифест]
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Нужен Node.js 24 или новее: https://nodejs.org"
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "Нужен Node.js 24 или новее (сейчас $(node -v))"
  exit 1
fi

MANIFEST_URL="\\${1:-}"
if [ -n "$MANIFEST_URL" ]; then
  echo "Получаю манифест запуска..."
  curl -fsSL "$MANIFEST_URL" -o 2aos-client.json
fi
if [ ! -f 2aos-client.json ]; then
  echo "Не найден манифест 2aos-client.json — запустите install.sh со ссылкой из CRM."
  exit 1
fi

export A2OS_ADMIN_KEY="$(node -p 'require("./2aos-client.json").apiKey')"
export A2OS_PORT="\\${A2OS_PORT:-8787}"
export A2OS_HOST="\\${A2OS_HOST:-127.0.0.1}"
"""
if old in src:
    src = src.replace(old, new, 1)
    print('install.sh: приём манифеста по ссылке')
else:
    print('!! install.sh: якорь не найден')

# 2) install.ps1 — то же самое
old2 = """$env:A2OS_ADMIN_KEY = (node -p 'require("./2aos-client.json").apiKey')"""
new2 = """$manifestUrl = $args[0]
if ($manifestUrl) {
  Write-Host "Получаю манифест запуска..."
  Invoke-WebRequest -Uri $manifestUrl -OutFile "$PSScriptRoot\\2aos-client.json"
}
if (-not (Test-Path "$PSScriptRoot\\2aos-client.json")) {
  Write-Host "Не найден манифест 2aos-client.json — запустите install.ps1 со ссылкой из CRM."
  exit 1
}
$env:A2OS_ADMIN_KEY = (node -p 'require("./2aos-client.json").apiKey')"""
if old2 in src:
    src = src.replace(old2, new2, 1)
    print('install.ps1: приём манифеста по ссылке')
else:
    print('!! install.ps1: якорь не найден')

# 3) универсальный режим: без встроенного манифеста
old3 = """  const manifest = {
    schemaVersion: '2aos.client-bundle/v1',"""
new3 = """  const generic = Boolean(options.generic);
  const manifest = {
    schemaVersion: '2aos.client-bundle/v1',"""
src = src.replace(old3, new3, 1)

old4 = """  const entries = collect(ROOT);
  entries['2aos-client.json'] = Buffer.from(`${canonicalJson(manifest)}\\n`, 'utf8');"""
new4 = """  const entries = collect(ROOT);
  if (!generic) entries['2aos-client.json'] = Buffer.from(`${canonicalJson(manifest)}\\n`, 'utf8');"""
src = src.replace(old4, new4, 1)

old5 = """  entries['README-КЛИЕНТ.md'] = Buffer.from(renderReadme(manifest.agents), 'utf8');"""
new5 = """  entries['README-КЛИЕНТ.md'] = Buffer.from(renderReadme(manifest.agents), 'utf8');
  if (generic) {
    entries['README-КЛИЕНТ.md'] = Buffer.from(renderReadme([]), 'utf8')
      .toString('utf8').replace('Агенты в комплекте:', 'Агенты подключаются манифестом запуска из CRM.').replace(/\\n- .*\\n/g, '\\n');
  }"""
src = src.replace(old5, new5, 1)

io.open(P, 'w', encoding='utf-8').write(src)
print('готово:', P)
