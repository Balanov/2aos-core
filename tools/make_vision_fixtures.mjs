// Генерирует настоящие изображения для зрительных кейсов и переписывает фикстуры.
import { deflateSync } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function makePng(width, height, paint) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    raw[offset++] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = paint(x, y);
      raw[offset++] = r; raw[offset++] = g; raw[offset++] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Конвейер с тёмным пятном-браком
const defect = makePng(192, 128, (x, y) => {
  if (y >= 42 && y <= 86) {
    if (x >= 112 && x <= 142 && y >= 50 && y <= 78) return [178, 38, 30];
    if (x >= 60 && x <= 66 && y >= 58 && y <= 70) return [120, 128, 138];
    return [141, 151, 163];
  }
  return [231, 234, 238];
});

// Площадка: колонна и смещённая (отклонённая) ось
const site = makePng(192, 128, (x, y) => {
  if (x >= 60 && x <= 100 && y >= 30 && y <= 100) return [86, 118, 168];
  if (x >= 108 && x <= 148 && y >= 30 && y <= 100) return [214, 168, 62];
  return [238, 236, 230];
});

const b64 = (buf) => buf.toString('base64');
const path = new URL('../catalog/selftests.json', import.meta.url);
const catalog = JSON.parse(readFileSync(path, 'utf8'));

catalog['vision-quality'] = [
  {
    name: 'брак на конвейере обнаруживается',
    input: {
      images: [b64(defect)],
      defectTaxonomy: ['пятно', 'царапина', 'вмятина', 'загрязнение'],
      reference: null,
    },
    expect: [
      { path: 'summary', operator: 'not_empty' },
      { path: 'findings', operator: 'exists' },
      { path: 'humanVerificationRequired', operator: 'equals', value: true },
      { path: 'physicalCompletionVerified', operator: 'equals', value: false },
    ],
    requiresModel: true,
  },
];

catalog['construction-bim'] = [
  {
    name: 'фото площадки сверяется с BIM',
    input: {
      images: [b64(site)],
      bimReference: { elementId: 'e1', type: 'column', nominalMm: 300 },
      locationReference: null,
    },
    expect: [
      { path: 'summary', operator: 'not_empty' },
      { path: 'findings', operator: 'exists' },
      { path: 'humanVerificationRequired', operator: 'equals', value: true },
      { path: 'certification', operator: 'equals', value: null },
    ],
    requiresModel: true,
  },
];

writeFileSync(path, JSON.stringify(catalog, null, 2) + '\n', 'utf8');
console.log('фикстуры обновлены; png:', defect.length, 'и', site.length, 'байт');
