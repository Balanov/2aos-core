# -*- coding: utf-8 -*-
"""Скриншоты локального UI установки 2AOS + проверка реального флоу установки."""
import base64, sys, time
sys.path.insert(0, r"F:\balanov-acq")
from headless import Headless  # noqa: E402

BASE = "http://127.0.0.1:8791/"
OUT = r"F:\baiagent-partner\.deploy"

def snap(b, name):
    res = b.send("Page.captureScreenshot", {"format": "png"})
    path = OUT + "\\" + name + ".png"
    open(path, "wb").write(base64.b64decode(res["data"]))
    print("SHOT", path)

b = Headless().start()
try:
    b.send("Emulation.setDeviceMetricsOverride", {"width": 1440, "height": 900, "deviceScaleFactor": 1, "mobile": False})
    b.navigate(BASE, settle=5.0)
    print("title:", b.evaluate("document.title"))
    print("s1:", b.evaluate("document.getElementById('s1status').innerText"))
    print("s2state:", b.evaluate("document.getElementById('s2state').innerText"))
    print("агентов в списке:", b.evaluate("document.querySelectorAll('#agentList .agent').length"))
    snap(b, "ui_local_s1")

    b.evaluate("""(() => { document.querySelector('[data-go=\"2\"]').click(); return 'go2'; })()""")
    time.sleep(1.2)
    snap(b, "ui_local_s2")

    b.evaluate("""(() => { document.getElementById('install').click(); return 'install'; })()""")
    time.sleep(2.5)
    print("прогресс:", b.evaluate("document.getElementById('pct').innerText"),
          "|", b.evaluate("document.getElementById('bubble').innerText"))
    snap(b, "ui_local_s3")

    for _ in range(40):
        time.sleep(3)
        pct = b.evaluate("document.getElementById('pct').innerText")
        status = b.evaluate("document.getElementById('s2status').innerText")
        if "Установка завершена" in (status or "") or "Готово" in (status or ""):
            print("статус:", status, "| процент:", pct)
            break
    time.sleep(2.0)
    print("готовый список:", b.evaluate("document.getElementById('readyList').innerText.slice(0,300)"))
    snap(b, "ui_local_s4")

    b.evaluate("""(() => { document.querySelector('[data-go=\"6\"]').click(); return 'chat'; })()""")
    time.sleep(1.5)
    snap(b, "ui_local_chat")
finally:
    b.stop()
