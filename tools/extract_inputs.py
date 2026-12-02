# -*- coding: utf-8 -*-
"""Извлекает реальные входные контракты агентов из исходников 2AOS."""
import io
import re
import json

FILES = ['commerce', 'documents', 'analytics', 'vision']
FUNCS = {
    'chatVoice': 'chat-voice', 'reputation': 'reputation', 'applicationScoring': 'application-scoring',
    'contentGeneration': 'content-generation', 'emailMarketing': 'email-marketing', 'presentation': 'presentation',
    'recruiting': 'recruiting', 'tutoring': 'tutoring', 'clinic': 'clinic',
    'invoiceOcr': 'invoice-ocr', 'accounting': 'accounting', 'rpa': 'rpa', 'knowledgeRag': 'knowledge-rag',
    'translator': 'translator', 'legal': 'legal',
    'driverLogistics': 'driver-logistics', 'forecasting': 'forecasting', 'reporting': 'reporting',
    'security': 'security', 'financialMonitoring': 'financial-monitoring', 'compliance': 'compliance',
    'moderation': 'moderation', 'predictiveMaintenance': 'predictive-maintenance', 'warehouse': 'warehouse',
    'visionQuality': 'vision-quality', 'constructionBim': 'construction-bim',
}

result = {}
for name in FILES:
    src = io.open(r'F:\2Aos\src\agents\%s.mjs' % name, encoding='utf-8').read()
    for func, slug in FUNCS.items():
        m = re.search(r'export (?:async )?function %s\(' % func, src)
        if not m:
            continue
        start = m.end()
        nxt = src.find('\nexport ', start)
        body = src[start:nxt if nxt > 0 else len(src)]
        fields = []
        for fm in re.finditer(r'\b(array|text|number|integer|object|boolean)\(\s*(?:input\.)?([A-Za-z_][\w.]*)', body):
            kind, field = fm.group(1), fm.group(2)
            if field in ('value', 'config', 'options', 'schema'):
                continue
            fields.append('%s:%s' % (field, kind))
        # верхнеуровневые input-поля
        top = re.findall(r'input\.([A-Za-z_]\w*)', body)
        result[slug] = {'fields': sorted(set(fields)), 'input': sorted(set(top))[:14]}

print(json.dumps(result, ensure_ascii=False, indent=1))
