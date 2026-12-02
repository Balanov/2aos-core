# -*- coding: utf-8 -*-
"""Правка эталонных кейсов под реальные контракты агентов 2AOS."""
import io
import json

P = r'F:\2Aos\catalog\selftests.json'
d = json.load(io.open(P, encoding='utf-8'))

d['rpa'][0]['expect'] = [
    {'path': 'matched', 'operator': 'equals', 'value': 1},
    {'path': 'missingRight', 'operator': 'not_empty'},
    {'path': 'balancesEqual', 'operator': 'equals', 'value': False},
]

d['driver-logistics'][0]['expect'] = [
    {'path': 'stopIds', 'operator': 'not_empty'},
    {'path': 'feasible', 'operator': 'equals', 'value': True},
]

d['compliance'][0]['input'] = {
    'messages': [{'id': 'm1', 'text': 'Переведите оплату на карту, без договора', 'observedAt': '2026-11-01T00:00:00Z'}],
    'policies': [{'name': 'Оплата только по договору', 'forbidden': ['переведите оплату'], 'required': ['договор']}],
}

d['legal'][0]['input'] = {
    'text': 'Исполнитель вправе в одностороннем порядке изменить стоимость услуг, а также несёт полную '
            'ответственность за все убытки, включая упущенную выгоду.',
}
d['legal'][0]['expect'] = [
    {'path': 'findings', 'operator': 'not_empty'},
    {'path': 'humanReviewRequired', 'operator': 'equals', 'value': True},
]

d['predictive-maintenance'][0]['input'] = {
    'assets': [{'id': 'a1', 'readings': [
        {'at': '2026-11-01T00:00:00Z', 'value': 2.1}, {'at': '2026-11-02T00:00:00Z', 'value': 2.3},
        {'at': '2026-11-03T00:00:00Z', 'value': 2.0}, {'at': '2026-11-04T00:00:00Z', 'value': 2.4},
        {'at': '2026-11-05T00:00:00Z', 'value': 2.2}, {'at': '2026-11-06T00:00:00Z', 'value': 2.5},
        {'at': '2026-11-07T00:00:00Z', 'value': 2.3}, {'at': '2026-11-08T00:00:00Z', 'value': 9.9}]}],
    'horizonDays': 7,
}

d['email-marketing'][0]['input'] = {
    'contacts': [
        {'email': 'client@example.ru', 'consentAt': '2026-11-01T00:00:00Z'},
        {'email': 'optout@example.ru', 'consentAt': '2026-11-01T00:00:00Z', 'optedOutAt': '2026-11-02T00:00:00Z'},
    ],
    'template': 'Здравствуйте! Новое предложение.',
    'subject': 'Новое предложение',
}
d['email-marketing'][0]['expect'] = [
    {'path': 'selected', 'operator': 'equals', 'value': 1},
    {'path': 'excluded', 'operator': 'equals', 'value': 1},
]

d['vision-quality'][0]['requiresModel'] = True
d['construction-bim'][0]['requiresModel'] = True

io.open(P, 'w', encoding='utf-8').write(json.dumps(d, ensure_ascii=False, indent=2) + '\n')
print('фикстуры обновлены')
