import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LOCAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = [
  process.env.JHO_CLI_PATH,
  path.join(LOCAL_ROOT, 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.veycraft', 'bin', 'cli.mjs'),
  path.join(os.homedir(), '.job-hunter-os', 'bin', 'cli.mjs'),
].find(p => p && fs.existsSync(p));
assert.ok(CLI_PATH, 'Could not locate bin/cli.mjs');
const BIN_DIR = path.dirname(CLI_PATH);
const PACKAGE_ROOT = path.resolve(BIN_DIR, '..');

const {
  PDF_LIMITS,
  extractPdfText,
  extractCvDocument,
  normalizeResumeDate,
  checkWorkHistoryConsistency,
  validateResumeData,
  extractStructuredResumeData,
  summarizeResumeForBrief,
  runResumeDataCli,
} = await import(pathToFileURL(path.join(BIN_DIR, 'resume-data.mjs')).href);

const {
  runOnboardingWizard,
  compileCandidateBrief,
  BRIEF_MAX_BYTES,
} = await import(pathToFileURL(path.join(BIN_DIR, 'fast-ops.mjs')).href);

const { auditCvFile } = await import(pathToFileURL(path.join(BIN_DIR, 'core-ops.mjs')).href);

function makeTempDir(prefix = 'veycraft-p11-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, 'context'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  return dir;
}

// Build a minimal valid PDF buffer (uncompressed or FlateDecode, optional ToUnicode CMap, optional Image XObject)
function buildSyntheticPdf({
  contentStreams = [],
  compress = false,
  cmapText = null,
  includeImageXObject = false,
  encrypt = false,
  omitEof = false,
} = {}) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };
  const pageCount = Math.max(1, contentStreams.length);
  const catalogId = addObj(''); // placeholder 1
  const pagesId = addObj('');   // placeholder 2
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  const contentIds = [];
  for (const contentStr of contentStreams) {
    const raw = Buffer.from(contentStr, 'latin1');
    const data = compress ? zlib.deflateSync(raw) : raw;
    const filter = compress ? '/Filter /FlateDecode ' : '';
    contentIds.push(addObj(Buffer.concat([
      Buffer.from(`<< ${filter}/Length ${data.length} >>\nstream\n`, 'latin1'),
      data,
      Buffer.from('\nendstream', 'latin1'),
    ])));
  }

  if (cmapText) {
    const raw = Buffer.from(cmapText, 'latin1');
    const data = compress ? zlib.deflateSync(raw) : raw;
    const filter = compress ? '/Filter /FlateDecode ' : '';
    addObj(Buffer.concat([
      Buffer.from(`<< ${filter}/Length ${data.length} >>\nstream\n`, 'latin1'),
      data,
      Buffer.from('\nendstream', 'latin1'),
    ]));
  }

  if (includeImageXObject) {
    const fakeImg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    addObj(Buffer.concat([
      Buffer.from(`<< /Type /XObject /Subtype /Image /Width 800 /Height 1100 /Filter /DCTDecode /Length ${fakeImg.length} >>\nstream\n`, 'latin1'),
      fakeImg,
      Buffer.from('\nendstream', 'latin1'),
    ]));
  }

  const pageIds = [];
  for (let i = 0; i < pageCount; i++) {
    const cRef = contentIds[i] ? `/Contents ${contentIds[i]} 0 R ` : '';
    pageIds.push(addObj(`<< /Type /Page /Parent ${pagesId} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> ${cRef}>>`));
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  const chunks = [Buffer.from('%PDF-1.4\n', 'latin1')];
  for (let i = 0; i < objects.length; i++) {
    chunks.push(Buffer.from(`${i + 1} 0 obj\n`, 'latin1'));
    chunks.push(Buffer.isBuffer(objects[i]) ? objects[i] : Buffer.from(objects[i], 'latin1'));
    chunks.push(Buffer.from('\nendobj\n', 'latin1'));
  }
  const encryptPart = encrypt ? ' /Encrypt 99 0 R' : '';
  chunks.push(Buffer.from(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R${encryptPart} >>\n`, 'latin1'));
  if (!omitEof) chunks.push(Buffer.from('%%EOF\n', 'latin1'));
  return Buffer.concat(chunks);
}

// Build a minimal valid ZIP/DOCX buffer with real deflate compression
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildSyntheticDocx(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.from(content, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 6);
    localHdr.writeUInt16LE(8, 8); // deflate
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, compBuf);

    const cdHdr = Buffer.alloc(46);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(0, 8);
    cdHdr.writeUInt16LE(8, 10);
    cdHdr.writeUInt32LE(crc, 16);
    cdHdr.writeUInt32LE(compBuf.length, 20);
    cdHdr.writeUInt32LE(rawBuf.length, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt32LE(offset, 42);
    centralParts.push(cdHdr, nameBuf);

    offset += localHdr.length + nameBuf.length + compBuf.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const SAMPLE_CV_LINES = [
  'Nadia Mansour',
  'Senior Backend Node.js Engineer',
  'nadia.mansour@career-test.org | +20 100 555 0144 | Cairo, Egypt',
  'https://linkedin.com/in/nadia-mansour | https://github.com/nadia-mansour | https://nadiamansour.dev',
  'Summary',
  'Backend engineer specializing in distributed Node.js and PostgreSQL systems.',
  'Work Experience',
  'Senior Backend Engineer | Nile Cloud Systems | Cairo, Egypt | Jan 2022 - Present',
  '- Architected Node.js payment API handling 95,000 daily requests with 99.95% uptime.',
  '- Reduced PostgreSQL p95 query latency by 42% using covering indexes and connection pooling.',
  'Software Engineer | Delta Fintech | Cairo, Egypt | Mar 2019 - Dec 2021',
  '- Built TypeScript microservices and automated 140 integration tests.',
  'Education',
  'B.Sc. in Computer Science | Cairo University | 2015 - 2019',
  'Skills',
  'Node.js (5 years), TypeScript, PostgreSQL, Redis, Docker',
  'Certifications',
  '- AWS Certified Solutions Architect',
  'Languages',
  'Arabic (Native), English (Fluent)',
];

test('1. Local PDF extraction handles uncompressed, FlateDecode compressed, TJ kerning, and ToUnicode CMap streams', () => {
  const ws = makeTempDir('veycraft-p11-pdf-');
  try {
    // 1a. Uncompressed PDF with Tj, TJ kerning, and Td line breaks
    const contentStream = [
      'BT /F1 12 Tf 72 720 Td',
      ...SAMPLE_CV_LINES.map((l, idx) => {
        const esc = l.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
        return idx === 0 ? `(${esc}) Tj` : `0 -16 Td (${esc}) Tj`;
      }),
      '0 -16 Td [(Kerning) -220 (Test) -180 (Works)] TJ',
      'ET',
    ].join('\n');

    const plainPdf = buildSyntheticPdf({ contentStreams: [contentStream], compress: false });
    const resPlain = extractPdfText(plainPdf);
    assert.equal(resPlain.ok, true);
    assert.equal(resPlain.is_scanned, false);
    assert.equal(resPlain.needs_ocr, false);
    assert.match(resPlain.text, /Nadia Mansour/);
    assert.match(resPlain.text, /Senior Backend Node\.js Engineer/);
    assert.match(resPlain.text, /Nile Cloud Systems/);
    assert.match(resPlain.text, /Kerning Test Works/);

    // 1b. FlateDecode compressed PDF with ToUnicode CMap (hex CID glyphs)
    const cmap = [
      'beginbfchar',
      '<0001> <004E>', // N
      '<0002> <0061>', // a
      '<0003> <0064>', // d
      '<0004> <0069>', // i
      'endbfchar',
      'beginbfrange',
      '<0010> <0013> <0041>', // A B C D
      'endbfrange',
    ].join('\n');
    const compressedStream = [
      'BT /F1 12 Tf 72 720 Td',
      '<00010002000300040002> Tj',
      '0 -16 Td (Senior TypeScript Backend Engineer with 5 years of Node.js and PostgreSQL production systems) Tj',
      '0 -16 Td <0010001100120013> Tj',
      'ET',
    ].join('\n');
    const compPdf = buildSyntheticPdf({ contentStreams: [compressedStream], compress: true, cmapText: cmap });
    const resComp = extractPdfText(compPdf);
    assert.equal(resComp.ok, true);
    assert.equal(resComp.has_tounicode_cmap, true);
    assert.match(resComp.text, /Nadia/);
    assert.match(resComp.text, /ABCD/);
    assert.match(resComp.text, /Senior TypeScript Backend Engineer/);

    // 1c. `auditCvFile` now natively audits text-layer PDFs!
    const pdfPath = path.join(ws, 'nadia-cv.pdf');
    fs.writeFileSync(pdfPath, buildSyntheticPdf({ contentStreams: [contentStream], compress: true }));
    const audit = auditCvFile(pdfPath, { root: ws, source: PACKAGE_ROOT, home: os.homedir(), cwd: ws });
    assert.equal(audit.format, 'pdf');
    assert.ok(audit.word_count >= 50);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('2. DOCX extraction reuses hardened SEC-03 extractor and extracts structured text cleanly', () => {
  const ws = makeTempDir('veycraft-p11-docx-');
  try {
    const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${SAMPLE_CV_LINES.map(l => `<w:p><w:r><w:t>${l.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</w:t></w:r></w:p>`).join('\n')}
  </w:body>
</w:document>`;
    const docxBuf = buildSyntheticDocx([
      { name: '[Content_Types].xml', content: '<Types/>' },
      { name: 'word/document.xml', content: docXml },
    ]);
    const docxPath = path.join(ws, 'nadia-cv.docx');
    fs.writeFileSync(docxPath, docxBuf);

    const doc = extractCvDocument(docxPath, { root: ws });
    assert.equal(doc.ok, true);
    assert.equal(doc.format, 'docx');
    assert.equal(doc.is_scanned, false);
    assert.match(doc.text, /Nadia Mansour/);
    assert.match(doc.text, /Nile Cloud Systems/);
    assert.match(doc.text, /Cairo University/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('3. Scanned PDF detection identifies image-only PDFs, explains OCR/manual options, and blocks silent empty ingestion', async () => {
  const ws = makeTempDir('veycraft-p11-scanned-');
  const fakeHome = makeTempDir('veycraft-p11-scanned-home-');
  try {
    const scannedPdf = buildSyntheticPdf({
      contentStreams: ['q 612 0 0 792 0 0 cm /Im1 Do Q'],
      includeImageXObject: true,
    });
    const res = extractPdfText(scannedPdf);
    assert.equal(res.ok, false);
    assert.equal(res.is_scanned, true);
    assert.equal(res.needs_ocr, true);
    assert.equal(res.extraction_quality, 'scanned_or_image_only');
    assert.equal(res.image_count, 1);
    assert.match(res.guidance || '', /scanned|image-only/i);
    assert.match(res.guidance || '', /ocr/i);

    const scannedPath = path.join(ws, 'scanned-cv.pdf');
    fs.writeFileSync(scannedPath, scannedPdf);

    // CLI `resume extract` reports scanned_pdf_requires_ocr clearly
    const cliRes = runResumeDataCli(ws, ['extract', scannedPath, '--json'], { home: fakeHome, cwd: ws });
    assert.equal(cliRes.exitCode, 1);
    assert.equal(cliRes.data.blocked_by, 'scanned_pdf_requires_ocr');
    assert.equal(cliRes.data.needs_ocr, true);

    // Onboarding rejects scanned PDF cleanly instead of writing empty garbage to context/cv.md
    await assert.rejects(
      () => runOnboardingWizard(ws, { cvPath: scannedPath, nonInteractive: true, home: fakeHome, cwd: ws }),
      /scanned\/image-only PDF.*OCR/i,
    );
    assert.equal(fs.existsSync(path.join(ws, 'context', 'cv.md')), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('4. Invalid, encrypted, truncated, and corrupted CV files fail closed with clear errors', () => {
  const ws = makeTempDir('veycraft-p11-corrupt-');
  try {
    // Empty PDF
    assert.throws(() => extractPdfText(Buffer.alloc(0)), /empty PDF/i);

    // Non-PDF bytes
    assert.throws(() => extractPdfText(Buffer.from('not a pdf file at all')), /missing %PDF- header/i);

    // Encrypted PDF
    const encPdf = buildSyntheticPdf({ contentStreams: ['BT (Secret) Tj ET'], encrypt: true });
    assert.throws(() => extractPdfText(encPdf), /Encrypted\/password-protected PDF/i);

    // Corrupt FlateDecode stream with zero readable text
    const badFlate = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length 12 >>\nstream\nCORRUPTBYTES\nendstream\nendobj\n%%EOF\n',
      'latin1',
    );
    assert.throws(() => extractPdfText(badFlate), /Corrupted or unreadable PDF/i);

    // Oversized PDF limit
    const smallValid = buildSyntheticPdf({ contentStreams: ['BT (Hello World CV Text) Tj ET'] });
    assert.throws(() => extractPdfText(smallValid, { maxInputBytes: 20 }), /exceeds maximum safe size/i);

    // Legacy binary OLE2 .doc
    const olePath = path.join(ws, 'legacy.doc');
    fs.writeFileSync(olePath, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    assert.throws(() => extractCvDocument(olePath, { root: ws }), /Legacy binary \.doc/i);

    // Corrupt .docx (invalid ZIP)
    const badDocx = path.join(ws, 'corrupt.docx');
    fs.writeFileSync(badDocx, Buffer.from('PK\x03\x04corrupted_not_a_zip'));
    assert.throws(() => extractCvDocument(badDocx, { root: ws }));

    // NUL-byte binary disguised as .txt
    const nulTxt = path.join(ws, 'binary.txt');
    fs.writeFileSync(nulTxt, Buffer.from([0x41, 0x00, 0x42, 0x00]));
    assert.throws(() => extractCvDocument(nulTxt, { root: ws }), /Unsupported binary CV file/i);

    // Outside workspace boundary rejected
    const outsidePath = path.join(os.tmpdir(), 'veycraft-outside-cv.txt');
    fs.writeFileSync(outsidePath, 'Outside CV', 'utf8');
    try {
      assert.throws(() => extractCvDocument(outsidePath, { root: ws }), /outside workspace boundary/i);
    } finally {
      fs.rmSync(outsidePath, { force: true });
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('5. Structured extraction, schema validation parity, date consistency, and verified vs. inferred fact provenance', () => {
  const rawText = SAMPLE_CV_LINES.join('\n');
  const extracted = extractStructuredResumeData(rawText, {
    source: 'assets/nadia-cv.pdf',
    nowIso: '2026-11-29T00:00:00Z',
  });
  const rd = extracted.resume_data;

  // Owner verification MUST default false until human confirms
  assert.equal(rd.owner_verified, false);
  assert.equal(rd.verified_at, null);
  assert.equal(extracted.schema_valid, true, JSON.stringify(extracted.schema_errors));

  // Identity & contact extracted from evidence
  assert.equal(rd.first_name, 'Nadia');
  assert.equal(rd.last_name, 'Mansour');
  assert.equal(rd.email, 'nadia.mansour@career-test.org');
  assert.equal(rd.phone_country_code, '+20');
  assert.equal(rd.phone_national, '100 555 0144');
  assert.equal(rd.city_autocomplete, 'Cairo, Egypt');
  assert.equal(rd.linkedin_url, 'https://linkedin.com/in/nadia-mansour');
  assert.equal(rd.github_url, 'https://github.com/nadia-mansour');
  assert.equal(rd.portfolio_url, 'https://nadiamansour.dev');

  // Work history & education & skills
  assert.equal(rd.work_history.length, 2);
  assert.equal(rd.work_history[0].employer, 'Nile Cloud Systems');
  assert.equal(rd.work_history[0].start_date, '2022-01');
  assert.equal(rd.work_history[0].end_date, null);
  assert.equal(rd.work_history[0].current, true);
  assert.ok(rd.work_history[0].measurable_impact.length >= 2);
  assert.equal(rd.work_history[1].start_date, '2019-03');
  assert.equal(rd.work_history[1].end_date, '2021-12');
  assert.equal(rd.work_history[1].current, false);
  assert.equal(rd.education.length, 1);
  assert.equal(rd.education[0].institution, 'Cairo University');
  assert.equal(rd.education[0].degree, 'B.Sc.');
  assert.equal(rd.education[0].field_of_study, 'Computer Science');
  assert.equal(rd.skills_with_years['Node.js'], 5);
  assert.ok(rd.skills_with_years.TypeScript >= 2);

  // Never invents unmentioned skills
  assert.equal(Object.prototype.hasOwnProperty.call(rd.skills_with_years, 'Kubernetes'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(rd.skills_with_years, 'Rust'), false);

  // Strict provenance separation: verified_facts vs inferred_info (requires_confirmation: true)
  const fp = rd.fact_provenance;
  assert.ok(fp.verified_facts.some(f => f.claim.includes('nadia.mansour@career-test.org') && f.source === 'assets/nadia-cv.pdf'));
  assert.ok(fp.verified_facts.some(f => f.claim.includes('Node.js (5 years)')));
  assert.ok(fp.inferred_info.length >= 2);
  assert.ok(fp.inferred_info.every(i => i.requires_confirmation === true));
  assert.ok(fp.inferred_info.some(i => /Total non-overlapping work experience/i.test(i.claim)));
  assert.ok(fp.inferred_info.some(i => /Estimated TypeScript experience/i.test(i.claim)));
  assert.equal(fp.verified_facts.some(f => /Total non-overlapping/i.test(f.claim)), false, 'Computed totals must stay in inferred_info, not verified_facts');

  // Verify schema file parity: all required keys in schemas/resume-data.schema.json are present on rd
  const schemaJson = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'schemas', 'resume-data.schema.json'), 'utf8'));
  for (const reqKey of schemaJson.required) {
    assert.ok(Object.prototype.hasOwnProperty.call(rd, reqKey), `Missing schema required key: ${reqKey}`);
  }

  // Schema validator rejects malformed fields, invalid skills_order, and unconfirmed inference schema violation
  const badRes = validateResumeData({
    ...rd,
    email: 'not-an-email',
    phone_country_code: '20',
    linkedin_url: 'http://linkedin.com/in/insecure',
    skills_order: ['NonExistentSkill'],
    fact_provenance: {
      ...fp,
      inferred_info: [{ claim: 'Fake', basis: 'Guess', requires_confirmation: false }],
    },
  });
  assert.equal(badRes.valid, false);
  assert.ok(badRes.errors.some(e => /email/i.test(e)));
  assert.ok(badRes.errors.some(e => /phone_country_code/i.test(e)));
  assert.ok(badRes.errors.some(e => /linkedin_url/i.test(e)));
  assert.ok(badRes.errors.some(e => /skills_order/i.test(e)));
  assert.ok(badRes.errors.some(e => /requires_confirmation: true/i.test(e)));
});

test('6. Date normalization and work-history consistency catch inverted/future/contradictory dates and merge overlapping spans', () => {
  assert.deepEqual(normalizeResumeDate('Jan 2022'), { present: false, iso: '2022-01', precision: 'month' });
  assert.deepEqual(normalizeResumeDate('03/2019'), { present: false, iso: '2019-03', precision: 'month' });
  assert.deepEqual(normalizeResumeDate('Present'), { present: true, iso: null });

  // Overlapping roles (2020-01..2022-12 and 2021-01..2023-12) span 48 months total (4.0 yrs), NOT 72 months (6.0 yrs)!
  const overlap = checkWorkHistoryConsistency([
    { employer: 'Co A', title: 'Engineer', start_date: '2020-01', end_date: '2022-12', current: false, bullets: ['Built A'] },
    { employer: 'Co B', title: 'Consultant', start_date: '2021-01', end_date: '2023-12', current: false, bullets: ['Built B'] },
  ], { nowIso: '2026-11-29T00:00:00Z' });
  assert.equal(overlap.ok, true);
  assert.equal(overlap.total_experience_years, 4);
  assert.equal(overlap.overlapping_pairs.length, 1);
  assert.ok(overlap.warnings.some(w => /Overlapping work dates/i.test(w)));

  // Contradictory & inverted dates fail validation
  const broken = checkWorkHistoryConsistency([
    { employer: 'Bad1', title: 'Dev', start_date: '2024-05', end_date: '2023-01', current: false, bullets: ['X'] },
    { employer: 'Bad2', title: 'Dev', start_date: '2022-01', end_date: '2024-01', current: true, bullets: ['Y'] },
    { employer: 'Bad3', title: 'Dev', start_date: '2029-06', end_date: null, current: true, bullets: ['Z'] },
  ], { nowIso: '2026-11-29T00:00:00Z' });
  assert.equal(broken.ok, false);
  assert.ok(broken.errors.some(e => /after end_date/i.test(e)));
  assert.ok(broken.errors.some(e => /current=true requires end_date=null/i.test(e)));
  assert.ok(broken.errors.some(e => /in the future/i.test(e)));
});

test('7. Onboarding supports DOCX and PDF CVs, writes structured resume-data.json, enriches brief.json (<400 tokens, zero PII), and keeps CLI resume commands working', async () => {
  const wsDocx = makeTempDir('veycraft-p11-onboard-docx-');
  const wsPdf = makeTempDir('veycraft-p11-onboard-pdf-');
  const fakeHome = makeTempDir('veycraft-p11-onboard-home-');
  try {
    // 7a. DOCX onboarding end-to-end
    const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
${SAMPLE_CV_LINES.map(l => `<w:p><w:r><w:t>${l.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</w:t></w:r></w:p>`).join('\n')}
</w:body></w:document>`;
    const docxPath = path.join(wsDocx, 'nadia.docx');
    fs.writeFileSync(docxPath, buildSyntheticDocx([
      { name: '[Content_Types].xml', content: '<Types/>' },
      { name: 'word/document.xml', content: docXml },
    ]));

    const onbDocx = await runOnboardingWizard(wsDocx, {
      cvPath: 'nadia.docx',
      nonInteractive: true,
      home: fakeHome,
      cwd: wsDocx,
    });
    assert.equal(onbDocx.ok, true);
    assert.equal(onbDocx.cv_ingestion?.format, 'docx');
    assert.ok(onbDocx.written_files.includes('context/cv.md'));
    assert.ok(onbDocx.written_files.includes('context/resume-data.json'));
    assert.ok(onbDocx.written_files.includes('context/brief.json'));
    assert.equal(onbDocx.brief.ready, true);
    assert.ok(onbDocx.brief.bytes <= BRIEF_MAX_BYTES + 16);
    assert.ok(onbDocx.brief.est_tokens <= 400);

    const briefRaw = fs.readFileSync(path.join(wsDocx, 'context', 'brief.json'), 'utf8');
    // Zero PII in brief.json!
    assert.equal(briefRaw.includes('nadia.mansour@career-test.org'), false, 'brief.json must never leak email');
    assert.equal(briefRaw.includes('100 555 0144'), false, 'brief.json must never leak phone');
    const brief = JSON.parse(briefRaw);
    assert.ok(brief.candidate_profile, 'brief.json must include structured candidate_profile');
    assert.equal(brief.candidate_profile.owner_verified, false);
    assert.ok(brief.candidate_profile.experience_years >= 4);
    assert.equal(brief.candidate_profile.seniority, 'senior');
    assert.ok(brief.candidate_profile.provenance.verified_count >= 5);
    assert.ok(brief.candidate_profile.provenance.inferred_count >= 2);

    // Editing resume-data.json invalidates brief.json cache
    const rdPath = path.join(wsDocx, 'context', 'resume-data.json');
    const rdParsed = JSON.parse(fs.readFileSync(rdPath, 'utf8'));
    rdParsed.owner_verified = true;
    rdParsed.verified_at = '2026-11-29T00:00:00Z';
    fs.writeFileSync(rdPath, JSON.stringify(rdParsed, null, 2), 'utf8');
    const recompiled = compileCandidateBrief(wsDocx, { home: fakeHome });
    assert.equal(recompiled.cached, false);
    assert.equal(recompiled.brief.candidate_profile.owner_verified, true);

    // 7b. PDF onboarding + CLI `veycraft resume extract` & `veycraft resume validate`
    const contentStream = [
      'BT /F1 12 Tf 72 720 Td',
      ...SAMPLE_CV_LINES.map((l, idx) => {
        const esc = l.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
        return idx === 0 ? `(${esc}) Tj` : `0 -16 Td (${esc}) Tj`;
      }),
      'ET',
    ].join('\n');
    const pdfPath = path.join(wsPdf, 'nadia.pdf');
    fs.writeFileSync(pdfPath, buildSyntheticPdf({ contentStreams: [contentStream], compress: true }));

    const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, VEYCRAFT_HOME: path.join(fakeHome, '.veycraft'), NO_COLOR: '1' };
    const extractSub = spawnSync(process.execPath, [CLI_PATH, 'resume', 'extract', 'nadia.pdf', '--write', '--json'], { cwd: wsPdf, env, encoding: 'utf8' });
    assert.equal(extractSub.status, 0, extractSub.stderr);
    const extJson = JSON.parse(extractSub.stdout);
    assert.equal(extJson.ok, true);
    assert.equal(extJson.format, 'pdf');
    assert.equal(extJson.schema_valid, true);
    assert.equal(extJson.written_path, 'context/resume-data.json');

    const valSub = spawnSync(process.execPath, [CLI_PATH, 'resume', 'validate', '--json'], { cwd: wsPdf, env, encoding: 'utf8' });
    assert.equal(valSub.status, 0, valSub.stderr);
    const valJson = JSON.parse(valSub.stdout);
    assert.equal(valJson.valid, true);
    assert.equal(valJson.owner_verified, false);
  } finally {
    fs.rmSync(wsDocx, { recursive: true, force: true });
    fs.rmSync(wsPdf, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
