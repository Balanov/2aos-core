# -*- coding: utf-8 -*-
"""Сквозной тест клиентского бандла: распаковка -> модель -> ядро -> обмен с CRM -> агенты."""
import json, os, shutil, subprocess, sys, time, urllib.request

ZIP = r"F:\baiagent-partner\site\2aos\2aos-core.zip"
DIR = r"F:\2Aos\.tmp\client-test"
PORT = "8792"
MANIFEST = {
    "token": "test_token_2aos_local_0123456789",
    "apiKey": "a2os_test_local_admin_key_0123456789",
    "client": {"name": "ИП Тест Демо", "company": "ИП Тест Демо", "email": "demo@example.com"},
    "agents": [
        {"slug": "chat-voice", "name": "ИИ-Чатбот / Голосовой бот", "trialDays": 7},
        {"slug": "invoice-ocr", "name": "OCR + IDP", "trialDays": 14},
    ],
    "entitlement": {"state": "trial", "monthsPaid": 0, "trialEndsAt": "2026-12-05T00:00:00Z"},
    "entitlementUrl": "http://127.0.0.1:8791/client-manifest.json",
    "bundleUrl": "http://127.0.0.1:8792/2aos-core.zip",
    "feedbackUrl": "http://127.0.0.1:8792/v1/feedback",
}

if os.path.isdir(DIR):
    shutil.rmtree(DIR, ignore_errors=True)
os.makedirs(DIR, exist_ok=True)
import zipfile
with zipfile.ZipFile(ZIP) as z:
    z.extractall(DIR)

with open(os.path.join(DIR, "2aos-client.json"), "w", encoding="utf-8") as fh:
    json.dump(MANIFEST, fh, ensure_ascii=False, indent=2)

env = dict(os.environ)
env["A2OS_PORT"] = PORT
env["A2OS_HOST"] = "127.0.0.1"

print("=== [1] подготовка локальной модели ===")
r = subprocess.run(["node", "bin/2aos-setup.mjs", "--install-runtime", "--pull"], cwd=DIR, env=env,
                   capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=600)
print(r.stdout[-1200:])
if r.stderr.strip():
    print("stderr:", r.stderr[-400:])

print("=== [2] запуск ядра ===")
core = subprocess.Popen(["node", "bin/2aos.mjs", "start"], cwd=DIR, env=env,
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace")
time.sleep(8)
try:
    ready = urllib.request.urlopen("http://127.0.0.1:%s/health/ready" % PORT, timeout=15).read().decode()
    print("health/ready:", ready[:400])
except Exception as error:
    print("health ERR:", error)

print("=== [3] установка под ключ (обмен с CRM + агенты + проверка) ===")
r2 = subprocess.run(["node", "bin/2aos-client-setup.mjs"], cwd=DIR, env=env,
                    capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900)
print(r2.stdout[-2200:])
if r2.stderr.strip():
    print("stderr:", r2.stderr[-600:])

print("=== [4] локальный интерфейс ===")
try:
    ui = urllib.request.urlopen("http://127.0.0.1:%s/" % PORT, timeout=15).read().decode()
    print("UI отдан:", len(ui), "байт; есть слайды:", ui.count('class="slide'))
except Exception as error:
    print("UI ERR:", error)

core.terminate()
try:
    core.wait(timeout=10)
except Exception:
    core.kill()
