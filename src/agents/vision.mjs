import { nowIso, require, round } from '../util.mjs';
import { modelSchema, result } from './helpers.mjs';

const FINDING = { type: 'object', additionalProperties: false, required: ['type', 'severity', 'description', 'confidence'], properties: { type: { type: 'string', minLength: 1 }, severity: { enum: ['low', 'medium', 'high'] }, description: { type: 'string', minLength: 1 }, confidence: { type: 'number', minimum: 0, maximum: 1 }, boundingBox: { type: 'array', minItems: 4, maxItems: 4, items: { type: 'number' } }, cause: { type: 'string' }, category: { type: 'string' } } };
const SCHEMA = modelSchema({ findings: { type: 'array', maxItems: 100, items: FINDING }, summary: { type: 'string', minLength: 1 }, insufficientImageQuality: { type: 'boolean' } });
const CONSTRUCTION_SCHEMA = modelSchema({
  findings: { type: 'array', maxItems: 100, items: FINDING },
  summary: { type: 'string', minLength: 1 },
  insufficientImageQuality: { type: 'boolean' },
  measurements: {
    type: 'array', maxItems: 20,
    items: { type: 'object', additionalProperties: false, required: ['measuredMm'], properties: { elementId: { type: 'string' }, measuredMm: { type: 'number' }, method: { type: 'string' }, confidence: { type: 'number', minimum: 0, maximum: 1 } } }
  },
  safetyViolations: {
    type: 'array', maxItems: 50,
    items: { type: 'object', additionalProperties: false, required: ['code', 'description'], properties: { code: { type: 'string', minLength: 1 }, description: { type: 'string', minLength: 1 }, zone: { type: 'string' }, severity: { enum: ['low', 'medium', 'high'] } } }
  }
});

// Принимаем base64-строку, data-URL или объект с полем base64/data/content.
// Всё, что не является изображением, не тащим в модель — честно отмечаем плохое качество.
function normalizeImages(raw) {
  const usable = [];
  const invalid = [];
  for (const item of raw) {
    let value = null;
    if (typeof item === 'string') value = item;
    else if (item && typeof item === 'object') value = item.base64 || item.data || item.content || item.image || null;
    if (typeof value !== 'string') { invalid.push(item); continue; }
    const cleaned = value.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '');
    if (cleaned.length > 64 && /^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) usable.push(cleaned);
    else invalid.push(item);
  }
  return { usable, invalid, total: raw.length };
}

function unusableReport({ invalid, total }, kind) {
  const summary = kind === 'construction'
    ? 'Изображения непригодны для сверки с BIM: получено ' + total + ', пригодных 0. Нужен файл изображения (PNG или JPEG).'
    : 'Изображения непригодны для контроля качества: получено ' + total + ', пригодных 0. Нужен файл изображения (PNG или JPEG).';
  return {
    findings: [],
    summary,
    insufficientImageQuality: true,
    invalidInputs: invalid.length,
  };
}

// Кадры пачки: одиночный кадр, массив images и последовательность batch [{image, at, line}].
const FRAME_LIMIT = 60;
function collectFrames(input, sources) {
  const frames = [];
  for (const source of sources) {
    if (source === 'image' && input.image) frames.push({ image: input.image, at: input.at ?? null, line: input.line ?? null, source });
    if (source === 'images' && Array.isArray(input.images)) for (const item of input.images) frames.push({ image: item, at: null, line: null, source });
    if (source === 'batch' && Array.isArray(input.batch)) for (const item of input.batch) {
      if (!item || typeof item !== 'object') continue;
      frames.push({ image: item.image ?? item.base64 ?? item.data ?? null, at: item.at ?? null, line: item.line ?? input.line ?? null, source });
    }
    if (source === 'video' && Array.isArray(input.video)) for (const item of input.video) frames.push({ image: item, at: null, line: null, source });
    if (source === 'frames' && Array.isArray(input.frames)) for (const item of input.frames) {
      if (item && typeof item === 'object') frames.push({ image: item.image ?? item.base64 ?? item.data ?? null, at: item.at ?? null, line: item.line ?? null, source });
      else frames.push({ image: item, at: null, line: null, source });
    }
  }
  return frames;
}
function prepareFrames(frames) {
  const prepared = [];
  const unreadable = [];
  frames.forEach((frame, index) => {
    const normalized = normalizeImages([frame.image]);
    if (!normalized.usable.length) { unreadable.push({ index, at: frame.at, line: frame.line, reason: 'unreadable_image' }); return; }
    prepared.push({ index, at: frame.at, line: frame.line, image: normalized.usable[0] });
  });
  return { prepared, unreadable };
}

// Классификация дефекта: недолив, маркировка, повреждения и прочие категории.
const CATEGORY_RULES = [
  { code: 'underfill', pattern: /недолив|не долит|недостаточно|неполн|мало|underfill|short fill/i },
  { code: 'marking', pattern: /маркиров|этикет|штрих|код\s+изделия|марк|label/i },
  { code: 'contamination', pattern: /загрязн|гряз|пыл|contaminat|dirty/i },
  { code: 'damage', pattern: /царап|вмятин|трещин|скол|деформац|scratch|dent|crack/i },
  { code: 'missing_part', pattern: /не хватает|отсутств|некомплект|missing|shortage/i }
];
function classifyCategory(finding) {
  const haystack = `${finding?.type || ''} ${finding?.description || ''} ${finding?.category || ''}`;
  for (const rule of CATEGORY_RULES) if (rule.pattern.test(haystack)) return rule.code;
  return 'other';
}
function tokenize(value) {
  return String(value ?? '').toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) || [];
}
function matchesDefect(finding, entry) {
  const haystack = `${finding?.type || ''} ${finding?.description || ''}`.toLowerCase();
  if (entry.name && haystack.includes(entry.name.toLowerCase())) return true;
  if (entry.code && haystack.includes(entry.code.toLowerCase())) return true;
  if (!entry.tokens.length) return false;
  const found = entry.tokens.filter((token) => haystack.includes(token)).length;
  return found > 0 && found / entry.tokens.length >= 0.5;
}
// Сверка со справочником дефектов: код, количество, вероятность.
function classifyDefects(findings, catalog) {
  const entries = (Array.isArray(catalog) ? catalog : [])
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({ code: String(item.code ?? ''), name: String(item.name ?? ''), tokens: tokenize(item.name ?? '') }));
  const rows = entries.map((entry) => {
    const matched = findings.filter((finding) => matchesDefect(finding, entry));
    return {
      code: entry.code || null,
      name: entry.name || null,
      count: matched.length,
      probability: findings.length ? round(matched.length / findings.length, 2) : 0,
      frames: [...new Set(matched.map((finding) => finding.frameIndex))],
      severity: matched.some((finding) => finding.severity === 'high') ? 'high' : matched.length ? 'medium' : null
    };
  });
  const matched = findings.filter((finding) => entries.some((entry) => matchesDefect(finding, entry)));
  return {
    catalog: rows,
    classified: findings.length - matched.length,
    unclassified: findings.filter((finding) => !entries.some((entry) => matchesDefect(finding, entry)))
      .map((finding) => ({ frameIndex: finding.frameIndex, type: finding.type, description: finding.description }))
  };
}
function shiftOf(at) {
  if (!at) return 'не определена';
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return 'не определена';
  const hour = date.getHours();
  if (hour >= 8 && hour < 16) return 'смена 1';
  if (hour >= 16 && hour < 24) return 'смена 2';
  return 'смена 3';
}
function timeBucketOf(at) {
  if (!at) return 'не определено';
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return 'не определено';
  return date.toISOString().slice(0, 10);
}
function groupStats(frames, keyOf) {
  const groups = new Map();
  for (const frame of frames) {
    const key = keyOf(frame);
    if (!groups.has(key)) groups.set(key, { key, total: 0, defective: 0 });
    const group = groups.get(key);
    group.total += 1;
    if (frame.defective) group.defective += 1;
  }
  return [...groups.values()].map((group) => ({ ...group, rate: group.total ? round(group.defective / group.total, 3) : 0 }));
}
function countBy(values) {
  const counts = new Map();
  for (const value of values) {
    const key = value || 'не определено';
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count);
}

// Статистика брака: типы, причины, линии, смены, время и доля брака.
function qualityStats(perFrame, findings, framesTotal, unreadableCount) {
  const processed = perFrame.length;
  const defective = perFrame.filter((frame) => frame.defective).length;
  const byType = countBy(findings.map((finding) => finding.category));
  const byCause = countBy(findings.map((finding) => finding.cause || finding.category));
  return {
    frames: { total: framesTotal, processed, unreadable: unreadableCount, defective },
    defectRate: processed ? round(defective / processed, 3) : 0,
    findingCount: findings.length,
    byType: byType.map((row) => ({ type: row.key, count: row.count, share: round(row.count / (findings.length || 1), 3) })),
    byCause: byCause.map((row) => ({ cause: row.key, count: row.count, share: round(row.count / (findings.length || 1), 3) })),
    byLine: groupStats(perFrame, (frame) => frame.line || 'не указана'),
    byShift: groupStats(perFrame, (frame) => shiftOf(frame.at)),
    byTime: groupStats(perFrame, (frame) => timeBucketOf(frame.at)),
    rejects: perFrame.filter((frame) => frame.defective).map((frame) => ({ frameIndex: frame.index, at: frame.at, line: frame.line, findings: frame.findings.length })),
    generatedAt: nowIso()
  };
}

export async function visionQuality(input, context) {
  const frames = collectFrames(input, ['image', 'images', 'batch']);
  require(frames.length > 0, 422, 'validation_error', 'image, images or batch is required');
  const { prepared, unreadable } = prepareFrames(frames);
  if (!prepared.length) {
    const output = unusableReport({ invalid: unreadable.length, total: frames.length }, 'quality');
    return result({ ...output, humanVerificationRequired: true, physicalCompletionVerified: false, frames: { total: frames.length, processed: 0, unreadable: unreadable.length } }, { artifacts: [{ kind: 'vision.quality_report', content: output, metadata: { imageCount: frames.length, usableImages: 0 } }], usage: { unit: 'image', quantity: Math.max(1, frames.length) } });
  }
  const limit = Number.isFinite(input.maxFrames) ? Math.min(Math.max(1, input.maxFrames), 200) : FRAME_LIMIT;
  const processed = prepared.slice(0, limit);
  const notProcessed = prepared.slice(limit);
  const findings = [];
  const perFrame = [];
  const summaries = [];
  let insufficient = false;
  for (const frame of processed) {
    const output = await context.model.complete({ system: 'You are a visual quality inspection assistant. Report only visible evidence, never claim a physical defect was removed or a device was actuated. Mark insufficient image quality. Detect underfill and missing or damaged marking explicitly. Return strict JSON.', prompt: JSON.stringify({ task: 'visual_quality_inspection', defectTaxonomy: input.defectTaxonomy || [], reference: input.reference || null, frame: { at: frame.at, line: frame.line } }), images: [frame.image], vision: true, schema: SCHEMA });
    const frameFindings = (output.findings || []).map((finding) => ({ ...finding, frameIndex: frame.index, at: frame.at, line: frame.line, category: classifyCategory(finding) }));
    findings.push(...frameFindings);
    perFrame.push({ index: frame.index, at: frame.at, line: frame.line, findings: frameFindings, summary: output.summary || null, defective: frameFindings.length > 0 });
    if (output.insufficientImageQuality === true) insufficient = true;
    if (output.summary) summaries.push(output.summary);
  }
  const merged = {
    findings,
    summary: summaries.length ? summaries.join(' ') : (findings.length ? `Обнаружено замечаний: ${findings.length}.` : 'Замечаний не обнаружено.'),
    insufficientImageQuality: insufficient || unreadable.length > 0
  };
  const defectClassification = classifyDefects(findings, input.defects);
  const stats = qualityStats(perFrame, findings, frames.length, unreadable.length);
  const checks = {
    underfill: { detected: findings.some((finding) => finding.category === 'underfill'), frames: [...new Set(findings.filter((finding) => finding.category === 'underfill').map((finding) => finding.frameIndex))] },
    marking: { detected: findings.some((finding) => finding.category === 'marking'), frames: [...new Set(findings.filter((finding) => finding.category === 'marking').map((finding) => finding.frameIndex))] },
    defects: { detected: findings.some((finding) => finding.category !== 'underfill' && finding.category !== 'marking'), frames: [...new Set(findings.filter((finding) => finding.category !== 'underfill' && finding.category !== 'marking').map((finding) => finding.frameIndex))] }
  };
  const effects = input.signalRejector
    ? perFrame.filter((frame) => frame.defective).map((frame) => ({ type: 'manufacturing.rejector_signal', integration: input.integration || 'plc', payload: { frameIndex: frame.index, at: frame.at, line: frame.line, findings: frame.findings, action: 'reject' }, consequential: true }))
    : [];
  const needs = notProcessed.length ? ['vision:frame_limit'] : [];
  return result({
    ...merged,
    humanVerificationRequired: true,
    physicalCompletionVerified: false,
    frames: { total: frames.length, processed: processed.length, unreadable: unreadable.length, notProcessed: notProcessed.length },
    checks,
    defectClassification,
    qualityStats: stats,
    needs
  }, {
    artifacts: [
      { kind: 'vision.quality_report', content: merged, metadata: { imageCount: frames.length, usableImages: prepared.length } },
      { kind: 'manufacturing.quality_stats', content: stats, metadata: { frames: frames.length, defective: stats.frames.defective } }
    ],
    effects,
    usage: { unit: 'image', quantity: Math.max(1, frames.length) }
  });
}

export async function constructionBim(input, context) {
  const frames = collectFrames(input, ['image', 'images', 'video', 'frames']);
  const needs = [];
  const video = input.video;
  const videoInfo = {
    provided: video !== undefined && video !== null && video !== '',
    kind: Array.isArray(video) ? 'frames' : typeof video === 'string' ? 'reference' : 'none',
    framesAvailable: Array.isArray(video) ? video.length : 0
  };
  if (videoInfo.provided && videoInfo.kind === 'reference') {
    // Видео без кадров разбирать нечем — честно помечаем потребность.
    videoInfo.needs = ['video-frames'];
    needs.push('video-frames');
  }
  const { prepared, unreadable } = prepareFrames(frames);
  if (!prepared.length) {
    const output = unusableReport({ invalid: unreadable.length, total: frames.length }, 'construction');
    return result({ ...output, humanVerificationRequired: true, certification: null, video: videoInfo, needs, disclaimer: 'Предварительный визуальный анализ; не заменяет технический надзор и измерения на объекте.' }, { artifacts: [{ kind: 'construction.inspection_draft', content: output, metadata: { bimReference: input.bimReference, usableImages: 0 } }], usage: { unit: 'image', quantity: Math.max(1, frames.length) } });
  }
  const limit = Number.isFinite(input.maxFrames) ? Math.min(Math.max(1, input.maxFrames), 200) : FRAME_LIMIT;
  const processed = prepared.slice(0, limit);
  const notProcessed = prepared.slice(limit);
  const findings = [];
  const summaries = [];
  const measurements = [];
  const modelViolations = [];
  let insufficient = false;
  for (const frame of processed) {
    const output = await context.model.complete({ system: 'Compare site images with supplied BIM reference. Report only observable deviations and safety concerns with uncertainty. Measure element dimensions in millimetres when the reference allows it. Do not certify construction compliance. Return strict JSON.', prompt: JSON.stringify({ task: 'construction_bim_comparison', bimReference: input.bimReference, locationReference: input.locationReference || null, safety: input.safety || null, frame: { at: frame.at, line: frame.line } }), images: [frame.image], vision: true, schema: CONSTRUCTION_SCHEMA });
    const frameFindings = (output.findings || []).map((finding) => ({ ...finding, frameIndex: frame.index, at: frame.at, line: frame.line, category: classifyCategory(finding) }));
    findings.push(...frameFindings);
    for (const measurement of output.measurements || []) measurements.push({ ...measurement, frameIndex: frame.index });
    for (const violation of output.safetyViolations || []) modelViolations.push({ ...violation, frameIndex: frame.index });
    if (output.insufficientImageQuality === true) insufficient = true;
    if (output.summary) summaries.push(output.summary);
  }
  const merged = {
    findings,
    summary: summaries.length ? summaries.join(' ') : (findings.length ? `Выявлено отклонений и замечаний: ${findings.length}.` : 'Отклонений по кадрам не выявлено.'),
    insufficientImageQuality: insufficient || unreadable.length > 0
  };

  // Сравнение с BIM по размерам: отклонение в мм и в процентах.
  const bim = input.bimReference && typeof input.bimReference === 'object' ? input.bimReference : null;
  const deviations = [];
  if (bim) {
    const nominal = Number(bim.nominalMm);
    const tolerance = Number.isFinite(Number(bim.toleranceMm)) ? Number(bim.toleranceMm) : null;
    const measurement = measurements.find((item) => !bim.elementId || item.elementId === bim.elementId) || measurements[0];
    const measured = measurement && Number.isFinite(Number(measurement.measuredMm)) ? Number(measurement.measuredMm) : null;
    if (measured === null) {
      needs.push('bim:measurement');
      deviations.push({ elementId: bim.elementId ?? null, type: bim.type ?? null, nominalMm: Number.isFinite(nominal) ? nominal : null, toleranceMm: tolerance, measuredMm: null, deviationMm: null, deviationPercent: null, withinTolerance: null, status: 'measurement_missing' });
    } else {
      const deviationMm = Number.isFinite(nominal) ? round(measured - nominal, 2) : null;
      const deviationPercent = Number.isFinite(nominal) && nominal !== 0 ? round(((measured - nominal) / nominal) * 100, 2) : null;
      const withinTolerance = tolerance === null || deviationMm === null ? null : Math.abs(deviationMm) <= tolerance;
      deviations.push({
        elementId: bim.elementId ?? measurement.elementId ?? null,
        type: bim.type ?? null,
        nominalMm: Number.isFinite(nominal) ? nominal : null,
        toleranceMm: tolerance,
        measuredMm: measured,
        deviationMm,
        deviationPercent,
        withinTolerance,
        status: withinTolerance === null ? 'no_tolerance' : withinTolerance ? 'within_tolerance' : 'out_of_tolerance',
        method: measurement.method ?? null,
        confidence: measurement.confidence ?? null
      });
    }
  }

  // Нарушения техники безопасности: по нормам из input.safety и по кодам модели.
  const safety = input.safety && typeof input.safety === 'object' ? input.safety : null;
  const violations = [];
  const seenViolation = new Set();
  const pushViolation = (violation) => {
    const key = `${violation.code}|${violation.description}`;
    if (seenViolation.has(key)) return;
    seenViolation.add(key);
    violations.push(violation);
  };
  for (const violation of modelViolations) pushViolation({ code: violation.code, description: violation.description, zone: violation.zone ?? null, severity: violation.severity ?? 'medium', source: 'model', frameIndex: violation.frameIndex });
  if (safety) {
    const forbidden = Array.isArray(safety.forbidden) ? safety.forbidden : [];
    const zones = Array.isArray(safety.zones) ? safety.zones : [];
    for (const finding of findings) {
      const haystack = `${finding.type || ''} ${finding.description || ''}`.toLowerCase();
      for (const item of forbidden) {
        const needle = String(item ?? '').toLowerCase();
        if (needle && haystack.includes(needle)) pushViolation({ code: `forbidden:${item}`, description: finding.description, zone: null, severity: finding.severity ?? 'medium', source: 'forbidden_list', frameIndex: finding.frameIndex });
      }
      for (const zone of zones) {
        const label = typeof zone === 'string' ? zone : (zone?.label ?? zone?.id ?? '');
        const code = typeof zone === 'string' ? zone : (zone?.code ?? '');
        if (label && haystack.includes(String(label).toLowerCase())) pushViolation({ code: `zone:${code || label}`, description: finding.description, zone: String(label), severity: finding.severity ?? 'medium', source: 'zone_list', frameIndex: finding.frameIndex });
      }
    }
  }

  // Акт осмотра: перечень отклонений и нарушений.
  const act = {
    status: 'draft',
    elementId: bim?.elementId ?? null,
    bimType: bim?.type ?? null,
    frames: processed.length,
    deviations,
    safetyViolations: violations,
    findings,
    createdAt: nowIso(),
    note: 'Черновик акта осмотра: требует проверки специалистом и подписи ответственного лица.'
  };
  const effects = input.createActs !== false && (deviations.length || violations.length || findings.length)
    ? [{ type: 'construction.create_inspection_act', integration: input.integration || 'bim', payload: act, consequential: true }]
    : [];
  if (notProcessed.length) needs.push('vision:frame_limit');
  return result({
    ...merged,
    humanVerificationRequired: true,
    certification: null,
    frames: { total: frames.length, processed: processed.length, unreadable: unreadable.length, notProcessed: notProcessed.length },
    video: videoInfo,
    bimDeviations: deviations,
    safetyViolations: violations,
    inspectionAct: act,
    needs,
    disclaimer: 'Предварительный визуальный анализ; не заменяет технический надзор и измерения на объекте.'
  }, {
    artifacts: [
      { kind: 'construction.inspection_draft', content: merged, metadata: { bimReference: input.bimReference } },
      { kind: 'construction.inspection_act', content: act, metadata: { elementId: act.elementId, deviations: deviations.length, safetyViolations: violations.length } }
    ],
    effects,
    usage: { unit: 'image', quantity: Math.max(1, frames.length) }
  });
}
