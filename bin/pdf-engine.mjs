// Zero-dependency PDF-Only Resume Rendering & Validation Engine for Veycraft.
// Rendering engines:
//   1. Chrome CDP Page.printToPDF via in-memory Page.setDocumentContent (zero HTML files on disk; full Unicode/Arabic/RTL & CSS layout).
//   2. Native pure-JS WinAnsi A4 PDF generator for ASCII/Latin-1 resumes when Chrome is unavailable (explicitly rejects unsupported Unicode/Arabic characters).
// Security & reliability invariants:
//   - NEVER writes .html resume files to disk (not in logs/, workspace/, or os.tmpdir()).
//   - Refuses symlinks and out-of-boundary output paths.
//   - Validates every generated PDF via structural checks, extractPdfText(), link annotations, contact/date/history checks, and zero-placeholder/anti-hallucination checks.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { isObj, isWithinDir, refuseSymlink, writeAtomic } from './fs-safety.mjs';
import { extractPdfText } from './resume-data.mjs';
import { BANNED_AI_CLICHES } from './career-intelligence.mjs';

function findBannedCliches(text) {
  const txt = String(text || '');
  const found = [];
  for (const cliche of BANNED_AI_CLICHES) {
    const esc = String(cliche).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`, 'i').test(txt)) {
      found.push(cliche);
    }
  }
  return found;
}

export const MAX_ATS_PDF_BYTES = 5 * 1024 * 1024; // 5 MB standard ATS resume upload ceiling
export const MIN_VALID_PDF_BYTES = 250;

const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

// Supported WinAnsi characters beyond basic printable ASCII (0x20-0x7E)
const WINANSI_EXTENDED_MAP = new Map([
  ['\u2013', 0x96], // en-dash
  ['\u2014', 0x97], // em-dash
  ['\u2022', 0x95], // bullet
  ['\u2018', 0x91], // left single quote
  ['\u2019', 0x92], // right single quote
  ['\u201C', 0x93], // left double quote
  ['\u201D', 0x94], // right double quote
  ['\u2026', 0x85], // ellipsis
  ['\u00A0', 0x20], // nbsp -> space
  ['\u20AC', 0x80], // Euro sign
  ['\u00A3', 0xA3], // Pound
  ['\u00A5', 0xA5], // Yen
  ['\u00B7', 0xB7], // middle dot
  ['\u00E9', 0xE9], // e acute
  ['\u00E8', 0xE8], // e grave
  ['\u00EA', 0xEA], // e circumflex
  ['\u00E1', 0xE1], // a acute
  ['\u00ED', 0xED], // i acute
  ['\u00F3', 0xF3], // o acute
  ['\u00FA', 0xFA], // u acute
  ['\u00FC', 0xFC], // u umlaut
  ['\u00F6', 0xF6], // o umlaut
  ['\u00E4', 0xE4], // a umlaut
  ['\u00F1', 0xF1], // n tilde
  ['\u00E7', 0xE7], // c cedilla
]);

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function findLocalPdfBrowser({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  existsSync = fs.existsSync,
} = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const candidates = [];
  if (platform === 'win32') {
    const winPF = env.PROGRAMFILES || 'C:\\Program Files';
    const winPF86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const winLocal = env.LOCALAPPDATA || home;
    candidates.push(
      pathMod.join(winPF, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      pathMod.join(winPF86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      pathMod.join(winLocal, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      pathMod.join(winPF, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      pathMod.join(winPF86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      pathMod.join(winLocal, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/opt/google/chrome/chrome',
      '/usr/bin/microsoft-edge',
    );
  }
  return candidates.find((p) => {
    try { return Boolean(p && existsSync(p)); } catch { return false; }
  }) || null;
}

export function findUnsupportedNativePdfChars(text) {
  const unsupported = [];
  const seen = new Set();
  for (const ch of String(text || '')) {
    if (ch === '\n' || ch === '\r' || ch === '\t') continue;
    const code = ch.codePointAt(0);
    if (code >= 0x20 && code <= 0x7E) continue;
    if (WINANSI_EXTENDED_MAP.has(ch)) continue;
    if (code >= 0xA0 && code <= 0xFF) continue;
    if (!seen.has(ch)) {
      seen.add(ch);
      unsupported.push({
        char: ch,
        codepoint: `U+${code.toString(16).toUpperCase().padStart(4, '0')}`,
        is_arabic: ARABIC_CHAR_RE.test(ch),
      });
    }
  }
  return unsupported;
}

export function collectDraftStringsForCharacterAudit(draft = {}) {
  const parts = [
    draft.headline,
    draft.summary,
    ...(Array.isArray(draft.skills) ? draft.skills : []),
    ...(Array.isArray(draft.verified_links) ? draft.verified_links.flatMap(l => [l?.label, l?.url]) : []),
    ...(Array.isArray(draft.experience) ? draft.experience.flatMap(r => [r?.title, r?.company, r?.date_range, ...(Array.isArray(r?.bullets) ? r.bullets : [])]) : []),
    ...(Array.isArray(draft.projects) ? draft.projects.flatMap(p => [p?.title, p?.tech, p?.description]) : []),
    ...(Array.isArray(draft.user_confirmed_additions) ? draft.user_confirmed_additions : []),
    ...(Array.isArray(draft.education) ? draft.education.flatMap(e => [e?.degree, e?.institution, e?.end_date]) : []),
    ...(Array.isArray(draft.languages) ? draft.languages : []),
    draft.contact?.name,
    draft.contact?.email,
    draft.contact?.phone,
    draft.contact?.location,
  ];
  return parts.filter(Boolean).join('\n');
}

// ---------------- Ephemeral In-Memory HTML Builder (NEVER Written to Disk) ----------------

export function buildInMemoryResumeHtml(draft, { titleSuffix = 'Resume' } = {}) {
  const headlineIsArabic = ARABIC_CHAR_RE.test(String(draft.headline || draft.contact?.name || ''));
  const dirAttr = headlineIsArabic ? ' dir="rtl" lang="ar"' : ' dir="ltr" lang="en"';

  const contactBits = [
    draft.contact?.email || null,
    draft.contact?.phone || null,
    draft.contact?.location || null,
  ].filter(Boolean);

  const contactHtml = contactBits.length > 0
    ? `<p class="contact" dir="auto">${contactBits.map(c => escapeHtml(c)).join(' | ')}</p>`
    : '';

  const linksHtml = Array.isArray(draft.verified_links) && draft.verified_links.length > 0
    ? `<p class="links" dir="ltr">${draft.verified_links.map(l => `<a href="${escapeHtml(l.url)}">${escapeHtml(l.label)}: ${escapeHtml(l.url)}</a>`).join(' | ')}</p>`
    : '';

  const summaryHtml = draft.summary
    ? `<section><h2>Summary</h2><p dir="auto">${escapeHtml(draft.summary)}</p></section>`
    : '';

  const skillsHtml = Array.isArray(draft.skills) && draft.skills.length > 0
    ? `<section><h2>Core Skills</h2><p dir="auto">${escapeHtml(draft.skills.join(', '))}</p></section>`
    : '';

  const expHtml = Array.isArray(draft.experience) && draft.experience.length > 0
    ? `<section><h2>Experience</h2>${draft.experience.map(r => [
        `<div class="role">`,
        `<h3 dir="auto">${escapeHtml(r.title)} | ${escapeHtml(r.company)} <span class="dates">(${escapeHtml(r.date_range)})</span></h3>`,
        Array.isArray(r.bullets) && r.bullets.length > 0 ? `<ul>${r.bullets.map(b => `<li dir="auto">${escapeHtml(b)}</li>`).join('')}</ul>` : '',
        `</div>`,
      ].join('')).join('')}</section>`
    : '';

  const projectsHtml = Array.isArray(draft.projects) && draft.projects.length > 0
    ? `<section><h2>Selected Projects</h2><ul>${draft.projects.map(p => {
        const tech = p.tech ? ` (${escapeHtml(p.tech)})` : '';
        const desc = p.description ? `: ${escapeHtml(p.description)}` : '';
        return `<li dir="auto"><strong>${escapeHtml(p.title)}</strong>${tech}${desc}</li>`;
      }).join('')}</ul></section>`
    : '';

  const additionsHtml = Array.isArray(draft.user_confirmed_additions) && draft.user_confirmed_additions.length > 0
    ? `<section><h2>Additional Confirmed Highlights</h2><ul>${draft.user_confirmed_additions.map(a => `<li dir="auto">${escapeHtml(a)}</li>`).join('')}</ul></section>`
    : '';

  const eduHtml = Array.isArray(draft.education) && draft.education.length > 0
    ? `<section><h2>Education</h2><ul>${draft.education.map(ed => `<li dir="auto">${escapeHtml([ed.degree, ed.institution, ed.end_date].filter(Boolean).join(', '))}</li>`).join('')}</ul></section>`
    : '';

  const displayName = draft.contact?.name || draft.headline || 'Candidate Resume';
  const subHeadline = draft.contact?.name && draft.headline && draft.contact.name !== draft.headline
    ? `<p class="headline" dir="auto">${escapeHtml(draft.headline)}</p>`
    : '';

  return [
    '<!doctype html>',
    `<html${dirAttr}>`,
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="referrer" content="no-referrer">',
    '  <meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src \'none\'; base-uri \'none\'; form-action \'none\'">',
    `  <title>${escapeHtml(displayName)} - ${escapeHtml(titleSuffix)}</title>`,
    '  <style>',
    '    @page { size: A4; margin: 12mm 14mm; }',
    '    @media print {',
    '      html, body { width: 100%; -webkit-print-color-adjust: exact; print-color-adjust: exact; }',
    '      h1, h2, h3 { break-after: avoid; page-break-after: avoid; }',
    '      li, .role { break-inside: avoid; page-break-inside: avoid; }',
    '    }',
    '    *, *::before, *::after { box-sizing: border-box; }',
    '    body { font-family: "Segoe UI", Tahoma, Arial, Helvetica, sans-serif; color: #111; background: #fff; margin: 0; padding: 0; max-width: 100%; font-size: 10pt; line-height: 1.38; }',
    '    h1 { font-size: 18pt; margin: 0 0 3pt; color: #0f172a; }',
    '    .headline { font-size: 10.5pt; font-weight: 600; color: #1e293b; margin: 0 0 4pt; }',
    '    .contact, .links { font-size: 9pt; color: #334155; margin: 0 0 4pt; overflow-wrap: anywhere; }',
    '    .links a { color: #0f172a; text-decoration: none; }',
    '    h2 { font-size: 10.8pt; text-transform: uppercase; letter-spacing: 0.4pt; border-bottom: 1px solid #cbd5e1; padding-bottom: 2pt; margin: 10pt 0 5pt; color: #0f172a; }',
    '    h3 { font-size: 10pt; margin: 6pt 0 2pt; color: #0f172a; }',
    '    .dates { font-weight: 400; color: #475569; font-size: 9.2pt; }',
    '    p { margin: 2pt 0 5pt; overflow-wrap: anywhere; max-width: 100%; }',
    '    ul { margin: 2pt 0 6pt; padding: 0 14pt; list-style-position: outside; max-width: 100%; }',
    '    li { margin: 2pt 0; overflow-wrap: anywhere; max-width: 100%; }',
    '  </style>',
    '</head>',
    '<body>',
    `  <h1>${escapeHtml(displayName)}</h1>`,
    subHeadline ? `  ${subHeadline}` : '',
    contactHtml ? `  ${contactHtml}` : '',
    linksHtml ? `  ${linksHtml}` : '',
    summaryHtml ? `  ${summaryHtml}` : '',
    skillsHtml ? `  ${skillsHtml}` : '',
    expHtml ? `  ${expHtml}` : '',
    projectsHtml ? `  ${projectsHtml}` : '',
    additionsHtml ? `  ${additionsHtml}` : '',
    eduHtml ? `  ${eduHtml}` : '',
    '</body>',
    '</html>',
  ].filter(Boolean).join('\n');
}

// ---------------- Native Pure-JS Zero-Dependency WinAnsi PDF Writer ----------------

function encodeWinAnsiPdfBytes(str) {
  const bytes = [];
  for (const ch of String(str || '')) {
    const code = ch.codePointAt(0);
    if (code >= 0x20 && code <= 0x7E) {
      bytes.push(code);
    } else if (WINANSI_EXTENDED_MAP.has(ch)) {
      bytes.push(WINANSI_EXTENDED_MAP.get(ch));
    } else if (code >= 0xA0 && code <= 0xFF) {
      bytes.push(code);
    } else {
      throw new Error(`unsupported_characters_for_native_pdf: Unsupported character U+${code.toString(16).toUpperCase().padStart(4, '0')}`);
    }
  }
  return Buffer.from(bytes);
}

function pdfEscapeStringLiteral(str) {
  const buf = encodeWinAnsiPdfBytes(str);
  let out = '';
  for (const b of buf) {
    if (b === 0x28 || b === 0x29 || b === 0x5C) {
      out += '\\' + String.fromCharCode(b);
    } else if (b < 0x20 || b > 0x7E) {
      out += '\\' + b.toString(8).padStart(3, '0');
    } else {
      out += String.fromCharCode(b);
    }
  }
  return out;
}

function wrapLines(text, maxChars) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length === 0) return [];
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (!cur) {
      if (w.length <= maxChars) {
        cur = w;
      } else {
        for (let i = 0; i < w.length; i += maxChars) {
          lines.push(w.slice(i, i + maxChars));
        }
      }
      continue;
    }
    if (cur.length + 1 + w.length <= maxChars) {
      cur += ' ' + w;
    } else {
      lines.push(cur);
      if (w.length <= maxChars) {
        cur = w;
      } else {
        cur = '';
        for (let i = 0; i < w.length; i += maxChars) {
          const slice = w.slice(i, i + maxChars);
          if (i + maxChars < w.length) lines.push(slice);
          else cur = slice;
        }
      }
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

export function renderNativeAsciiPdfBuffer(draft) {
  const auditText = collectDraftStringsForCharacterAudit(draft);
  const unsupported = findUnsupportedNativePdfChars(auditText);
  if (unsupported.length > 0) {
    const sample = unsupported.slice(0, 5).map(u => u.codepoint).join(', ');
    throw new Error(`unsupported_characters_for_native_pdf: Draft contains characters not representable in WinAnsi (${sample}); Chrome CDP Page.printToPDF is required.`);
  }

  const pageWidth = 595.28; // A4 pt
  const pageHeight = 841.89;
  const marginX = 42;
  const topY = pageHeight - 44;
  const bottomY = 44;

  // Build logical layout items
  const items = [];
  const displayName = draft.contact?.name || draft.headline || 'Candidate Resume';
  items.push({ kind: 'h1', text: displayName });
  if (draft.contact?.name && draft.headline && draft.contact.name !== draft.headline) {
    items.push({ kind: 'subhead', text: draft.headline });
  }
  const contactBits = [draft.contact?.email, draft.contact?.phone, draft.contact?.location].filter(Boolean);
  if (contactBits.length > 0) {
    items.push({ kind: 'meta', text: contactBits.join(' | ') });
  }
  if (Array.isArray(draft.verified_links) && draft.verified_links.length > 0) {
    const linkTexts = draft.verified_links.map(l => `${l.label}: ${l.url}`);
    items.push({
      kind: 'links',
      text: linkTexts.join(' | '),
      urls: draft.verified_links.map(l => String(l.url || '')).filter(u => /^https?:\/\//i.test(u)),
    });
  }

  if (draft.summary) {
    items.push({ kind: 'h2', text: 'SUMMARY' });
    items.push({ kind: 'p', text: draft.summary });
  }
  if (Array.isArray(draft.skills) && draft.skills.length > 0) {
    items.push({ kind: 'h2', text: 'CORE SKILLS' });
    items.push({ kind: 'p', text: draft.skills.join(', ') });
  }
  if (Array.isArray(draft.experience) && draft.experience.length > 0) {
    items.push({ kind: 'h2', text: 'EXPERIENCE' });
    for (const r of draft.experience) {
      items.push({ kind: 'h3', text: `${r.title} | ${r.company} (${r.date_range})` });
      for (const b of (r.bullets || [])) {
        items.push({ kind: 'li', text: b });
      }
    }
  }
  if (Array.isArray(draft.projects) && draft.projects.length > 0) {
    items.push({ kind: 'h2', text: 'SELECTED PROJECTS' });
    for (const p of draft.projects) {
      const desc = p.description ? `: ${p.description}` : '';
      const tech = p.tech ? ` (${p.tech})` : '';
      items.push({ kind: 'li', text: `${p.title}${tech}${desc}` });
    }
  }
  if (Array.isArray(draft.user_confirmed_additions) && draft.user_confirmed_additions.length > 0) {
    items.push({ kind: 'h2', text: 'ADDITIONAL CONFIRMED HIGHLIGHTS' });
    for (const a of draft.user_confirmed_additions) {
      items.push({ kind: 'li', text: a });
    }
  }
  if (Array.isArray(draft.education) && draft.education.length > 0) {
    items.push({ kind: 'h2', text: 'EDUCATION' });
    for (const ed of draft.education) {
      items.push({ kind: 'li', text: [ed.degree, ed.institution, ed.end_date].filter(Boolean).join(', ') });
    }
  }

  // Paginate cleanly without orphan headers or blank pages
  const pages = [{ commands: [], annots: [] }];
  let curPage = pages[0];
  let y = topY;

  const ensureSpace = (neededPt) => {
    if (y - neededPt < bottomY && curPage.commands.length > 0) {
      curPage = { commands: [], annots: [] };
      pages.push(curPage);
      y = topY;
    }
  };

  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    if (it.kind === 'h1') {
      const lines = wrapLines(it.text, 56);
      ensureSpace(lines.length * 20 + 6);
      for (const ln of lines) {
        curPage.commands.push(`BT /F2 16 Tf ${marginX.toFixed(2)} ${y.toFixed(2)} Td (${pdfEscapeStringLiteral(ln)}) Tj ET`);
        y -= 20;
      }
      y -= 2;
    } else if (it.kind === 'subhead') {
      const lines = wrapLines(it.text, 82);
      ensureSpace(lines.length * 14 + 4);
      for (const ln of lines) {
        curPage.commands.push(`BT /F2 10.5 Tf ${marginX.toFixed(2)} ${y.toFixed(2)} Td (${pdfEscapeStringLiteral(ln)}) Tj ET`);
        y -= 14;
      }
    } else if (it.kind === 'meta' || it.kind === 'links') {
      const lines = wrapLines(it.text, 94);
      ensureSpace(lines.length * 12 + 4);
      const blockTopY = y + 9;
      for (const ln of lines) {
        curPage.commands.push(`BT /F1 9 Tf ${marginX.toFixed(2)} ${y.toFixed(2)} Td (${pdfEscapeStringLiteral(ln)}) Tj ET`);
        y -= 12;
      }
      if (it.kind === 'links' && Array.isArray(it.urls)) {
        for (let uIdx = 0; uIdx < it.urls.length; uIdx++) {
          const rectY1 = Math.max(bottomY, y + 2);
          const rectY2 = blockTopY;
          const x1 = marginX + uIdx * 10;
          const x2 = Math.min(pageWidth - marginX, x1 + 160);
          curPage.annots.push({ url: it.urls[uIdx], rect: [x1, rectY1, x2, rectY2] });
        }
      }
      y -= 2;
    } else if (it.kind === 'h2') {
      // Keep heading with next block so no orphan heading sits at page bottom
      ensureSpace(44);
      y -= 5;
      curPage.commands.push(`BT /F2 10.5 Tf ${marginX.toFixed(2)} ${y.toFixed(2)} Td (${pdfEscapeStringLiteral(it.text)}) Tj ET`);
      y -= 4;
      curPage.commands.push(`0.6 w ${marginX.toFixed(2)} ${y.toFixed(2)} m ${(pageWidth - marginX).toFixed(2)} ${y.toFixed(2)} l S`);
      y -= 12;
    } else if (it.kind === 'h3') {
      const lines = wrapLines(it.text, 86);
      ensureSpace(lines.length * 13 + 16);
      y -= 3;
      for (const ln of lines) {
        curPage.commands.push(`BT /F2 10 Tf ${marginX.toFixed(2)} ${y.toFixed(2)} Td (${pdfEscapeStringLiteral(ln)}) Tj ET`);
        y -= 13;
      }
    } else if (it.kind === 'p') {
      const lines = wrapLines(it.text, 90);
      for (const ln of lines) {
        ensureSpace(13);
        curPage.commands.push(`BT /F1 9.5 Tf ${marginX.toFixed(2)} ${y.toFixed(2)} Td (${pdfEscapeStringLiteral(ln)}) Tj ET`);
        y -= 13;
      }
      y -= 2;
    } else if (it.kind === 'li') {
      const lines = wrapLines(it.text, 85);
      ensureSpace(lines.length * 12.5);
      lines.forEach((ln, lIdx) => {
        ensureSpace(13);
        const prefix = lIdx === 0 ? '- ' : '  ';
        const x = lIdx === 0 ? marginX + 6 : marginX + 12;
        curPage.commands.push(`BT /F1 9.5 Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${pdfEscapeStringLiteral(prefix + ln)}) Tj ET`);
        y -= 12.5;
      });
    }
  }

  // Drop trailing empty page if any
  const nonEmptyPages = pages.filter(p => p.commands.length > 0);
  if (nonEmptyPages.length === 0) {
    throw new Error('resume_generation_failed: Rendered resume had zero printable content.');
  }

  // Assemble valid PDF 1.4 object graph
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = addObj(''); // 1 (placeholder)
  const pagesId = addObj(''); // 2 (placeholder)
  const fontRegularId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const fontBoldId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');

  const pageIds = [];
  for (const p of nonEmptyPages) {
    const streamData = p.commands.join('\n') + '\n';
    const streamBytes = Buffer.from(streamData, 'latin1');
    const contentId = addObj(`<< /Length ${streamBytes.length} >>\nstream\n${streamData}endstream`);
    const annotIds = [];
    for (const a of p.annots) {
      const safeUri = a.url.replace(/[()\\]/g, m => '\\' + m);
      const annotId = addObj(
        `<< /Type /Annot /Subtype /Link /Rect [${a.rect.map(n => n.toFixed(2)).join(' ')}] /Border [0 0 0] /A << /S /URI /URI (${safeUri}) >> >>`,
      );
      annotIds.push(annotId);
    }
    const annotsEntry = annotIds.length > 0 ? ` /Annots [${annotIds.map(id => `${id} 0 R`).join(' ')}]` : '';
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R${annotsEntry} >>`,
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  const chunks = ['%PDF-1.4\n'];
  const offsets = [0];
  let byteOffset = Buffer.byteLength(chunks[0], 'latin1');
  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteOffset);
    const entry = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    chunks.push(entry);
    byteOffset += Buffer.byteLength(entry, 'latin1');
  }
  const xrefOffset = byteOffset;
  chunks.push(`xref\n0 ${objects.length + 1}\n`);
  chunks.push('0000000000 65535 f \n');
  for (let i = 1; i <= objects.length; i++) {
    chunks.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  chunks.push(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.from(chunks.join(''), 'latin1');
}

// ---------------- Chrome CDP Page.printToPDF (In-Memory Page.setDocumentContent) ----------------

async function cdpRpcSession(wsUrl, fn, timeoutMs = 25000) {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('cdp_unavailable: Node.js built-in WebSocket is unavailable.');
  }
  const ws = new globalThis.WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP timeout calling ${method}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });

  ws.addEventListener('message', (ev) => {
    try {
      const msg = JSON.parse(String(ev.data || ''));
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
      }
    } catch { /* ignore */ }
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket connect timeout')), 10000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error(e?.message || 'CDP WebSocket error')); }, { once: true });
  });

  try {
    return await fn(send);
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    try { ws.close(); } catch { /* ignore */ }
  }
}

export async function renderHtmlViaChromeCdpPdf(html, {
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  detectBrowserImpl = findLocalPdfBrowser,
  timeoutMs = 30000,
} = {}) {
  const browser = detectBrowserImpl({ platform, env, home });
  if (!browser) {
    return { ok: false, reason: 'Local Chrome/Chromium/Edge binary not found for CDP Page.printToPDF.' };
  }

  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-cdp-pdf-'));
  let child = null;
  try {
    // When HOME/USERPROFILE is redirected to an empty temp directory (e.g. isolated CI tests),
    // Chrome's OS Keychain (macOS) and DPAPI/COM sandbox (Windows) can stall even though all
    // browser state is isolated inside `--user-data-dir=${tmpProfile}`. Restore real OS home
    // for Chrome's subprocess env only.
    const spawnEnv = { ...env };
    try {
      const realOsHome = platform === 'win32'
        ? ((env?.HOMEDRIVE && env?.HOMEPATH) ? path.join(env.HOMEDRIVE, env.HOMEPATH) : os.userInfo().homedir)
        : os.userInfo().homedir;
      if (realOsHome && fs.existsSync(realOsHome)) {
        spawnEnv.HOME = realOsHome;
        if (platform === 'win32') spawnEnv.USERPROFILE = realOsHome;
      }
    } catch { /* fallback to caller env */ }

    child = spawn(
      browser,
      [
        '--headless=new',
        '--disable-gpu',
        ...(platform === 'linux' && env?.CI === 'true' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
        '--use-mock-keychain',
        '--password-store=basic',
        '--no-proxy-server',
        '--disable-extensions',
        '--disable-component-update',
        '--disable-crash-reporter',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-sync',
        '--metrics-recording-only',
        '--remote-debugging-port=0',
        '--remote-debugging-address=127.0.0.1',
        `--user-data-dir=${tmpProfile}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env: spawnEnv },
    );

    const wsInfo = await new Promise((resolve, reject) => {
      let stderrBuf = '';
      let settled = false;
      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        clearInterval(poller);
        resolve(val);
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        clearInterval(poller);
        reject(err);
      };
      const checkActivePortFile = () => {
        if (settled) return;
        const activeFile = path.join(tmpProfile, 'DevToolsActivePort');
        try {
          if (!fs.existsSync(activeFile)) return;
          const lines = fs.readFileSync(activeFile, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
          if (lines.length >= 2 && /^\d+$/.test(lines[0])) {
            finishResolve({ port: Number(lines[0]) });
          }
        } catch {
          // Transient EBUSY/EACCES/ENOENT while Chrome writes DevToolsActivePort on Windows — retry next tick.
        }
      };
      const poller = setInterval(checkActivePortFile, 100);
      const deadline = setTimeout(() => finishReject(new Error('Timed out waiting for headless Chrome DevTools port.')), 15000);
      child.stderr?.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        const m = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (m) {
          finishResolve({ port: Number(m[1]) });
        }
      });
      child.once('exit', (code) => {
        finishReject(new Error(`Headless Chrome exited prematurely (code=${code}).`));
      });
    });

    const listRes = await fetch(`http://127.0.0.1:${wsInfo.port}/json/list`);
    const targets = await listRes.json();
    const pageTarget = (Array.isArray(targets) ? targets : []).find(t => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!pageTarget) {
      throw new Error('Headless Chrome did not expose a page target for PDF rendering.');
    }

    const pdfOutcome = await cdpRpcSession(pageTarget.webSocketDebuggerUrl, async (send) => {
      await send('Page.enable');
      await send('Runtime.enable');
      const frameTree = await send('Page.getFrameTree');
      const frameId = frameTree?.frameTree?.frame?.id;
      if (!frameId) throw new Error('Could not resolve CDP main frameId.');

      await send('Page.setDocumentContent', { frameId, html });
      const layoutMetrics = await send('Runtime.evaluate', {
        expression: `Promise.resolve(document.fonts ? document.fonts.ready : null).then(() => ({
          scrollWidth: document.documentElement ? document.documentElement.scrollWidth : 0,
          clientWidth: document.documentElement ? document.documentElement.clientWidth : 0,
          scrollHeight: document.documentElement ? document.documentElement.scrollHeight : 0,
          textLen: document.body ? (document.body.innerText || '').trim().length : 0
        }))`,
        awaitPromise: true,
        returnByValue: true,
      });

      const printed = await send('Page.printToPDF', {
        printBackground: true,
        preferCSSPageSize: true,
        paperWidth: 8.27,
        paperHeight: 11.69,
        marginTop: 0.42,
        marginBottom: 0.42,
        marginLeft: 0.45,
        marginRight: 0.45,
        displayHeaderFooter: false,
      });

      if (!printed?.data) {
        throw new Error('Page.printToPDF returned empty PDF data.');
      }

      return {
        buffer: Buffer.from(printed.data, 'base64'),
        layout: layoutMetrics?.result?.value || null,
      };
    }, timeoutMs);

    return {
      ok: true,
      engine: 'chrome_cdp_print_to_pdf',
      buffer: pdfOutcome.buffer,
      layout: pdfOutcome.layout,
    };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (child && child.exitCode === null) {
      if (platform === 'win32' && child.pid) {
        try { spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true, timeout: 3000 }); } catch { /* ignore */ }
      }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ---------------- PDF Structural, Text, Link & Visual Validation ----------------

export function extractPdfPageDimensions(buf) {
  const latin1 = buf.toString('latin1');
  const boxes = [];
  for (const m of latin1.matchAll(/\/MediaBox\s*\[\s*([0-9.-]+)\s+([0-9.-]+)\s+([0-9.-]+)\s+([0-9.-]+)\s*\]/g)) {
    const x1 = Number(m[1]);
    const y1 = Number(m[2]);
    const x2 = Number(m[3]);
    const y2 = Number(m[4]);
    const width = Math.abs(x2 - x1);
    const height = Math.abs(y2 - y1);
    if (Number.isFinite(width) && Number.isFinite(height)) {
      boxes.push({ width: Number(width.toFixed(2)), height: Number(height.toFixed(2)) });
    }
  }
  return boxes;
}

export function extractPdfLinkAnnotations(buf) {
  const latin1 = buf.toString('latin1');
  const uris = new Set();
  const scanTextForUris = (txt) => {
    for (const m of String(txt || '').matchAll(/\/URI\s*\(([^)]+)\)/g)) {
      const raw = m[1].replace(/\\([()\\])/g, '$1').trim();
      if (raw) uris.add(raw);
    }
  };
  scanTextForUris(latin1);
  // Chrome/Skia PDFs often store Link annotation dictionaries inside FlateDecode /ObjStm streams
  let cursor = 0;
  while (cursor < buf.length) {
    const pos = latin1.indexOf('stream', cursor);
    if (pos < 0) break;
    let start = pos + 6;
    if (latin1[start] === '\r' && latin1[start + 1] === '\n') start += 2;
    else if (latin1[start] === '\n' || latin1[start] === '\r') start += 1;
    else { cursor = pos + 6; continue; }
    const end = latin1.indexOf('endstream', start);
    if (end < 0) break;
    cursor = end + 9;
    const dict = latin1.slice(Math.max(0, pos - 400), pos);
    if (/\/Filter\s*(?:\[[^\]]*\/FlateDecode|\/FlateDecode)/.test(dict) && !/\/Subtype\s*\/Image\b/.test(dict)) {
      try {
        const inflated = zlib.inflateSync(buf.subarray(start, end), { maxOutputLength: 1024 * 1024 }).toString('latin1');
        scanTextForUris(inflated);
      } catch { /* ignore non-standard or clipped streams */ }
    }
  }
  return [...uris];
}

function normalizeForPdfSearch(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .trim();
}

export function validateResumePdf(pdfPath, expected = {}, {
  boundary = null,
  home = os.homedir(),
  maxBytes = MAX_ATS_PDF_BYTES,
  layoutMetrics = null,
} = {}) {
  const errors = [];
  const warnings = [];

  if (!pdfPath || typeof pdfPath !== 'string') {
    return { valid: false, errors: ['Missing PDF path.'], warnings };
  }
  const absPath = path.resolve(pdfPath);
  if (boundary && !isWithinDir(absPath, path.resolve(boundary))) {
    return { valid: false, errors: [`PDF path escapes workspace boundary: ${pdfPath}`], warnings };
  }
  if (!fs.existsSync(absPath)) {
    return { valid: false, errors: [`PDF file does not exist: ${pdfPath}`], warnings };
  }
  if (boundary) {
    refuseSymlink(absPath, path.resolve(boundary), home);
  }
  const st = fs.lstatSync(absPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    return { valid: false, errors: [`PDF path must be a regular non-symlink file: ${pdfPath}`], warnings };
  }
  if (st.size < MIN_VALID_PDF_BYTES) {
    return { valid: false, errors: [`PDF file is too small (${st.size} bytes < ${MIN_VALID_PDF_BYTES}).`], warnings };
  }
  if (st.size > maxBytes) {
    return { valid: false, errors: [`PDF size (${st.size} bytes) exceeds ATS upload limit (${maxBytes} bytes).`], warnings };
  }

  const buf = fs.readFileSync(absPath);
  if (buf.subarray(0, 5).toString('utf8') !== '%PDF-') {
    errors.push('Invalid PDF signature: missing %PDF- header.');
  }
  const tail = buf.subarray(Math.max(0, buf.length - 2048)).toString('latin1');
  if (!/%%EOF\b/.test(tail)) {
    errors.push('Corrupted PDF structure: missing %%EOF trailer.');
  }

  const dimensions = extractPdfPageDimensions(buf);
  const linkAnnotations = extractPdfLinkAnnotations(buf);

  let extracted = null;
  try {
    extracted = extractPdfText(buf, { maxInputBytes: maxBytes });
  } catch (err) {
    errors.push(`PDF text extraction failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const extractedText = String(extracted?.text || '');
  const collapsedExtracted = normalizeForPdfSearch(extractedText);

  const extractedChars = Number(extracted?.char_count ?? 0);
  const extractedWords = Number(extracted?.word_count ?? 0);

  if (extracted) {
    if (extracted.pages < 1) {
      errors.push('PDF has zero pages.');
    }
    if (dimensions.length > 0 && dimensions.some(d => d.width < 200 || d.height < 200)) {
      errors.push(`Invalid PDF page dimensions detected: ${JSON.stringify(dimensions)}`);
    }
    if (extractedChars < 40 || extractedWords < 8) {
      errors.push(`Extracted text is unexpectedly sparse (${extractedChars} chars, ${extractedWords} words); possible blank or unextractable PDF.`);
    }
    if (extracted.pages > 1 && (extractedChars / extracted.pages) < 35) {
      errors.push(`Sparse page density (${Math.round(extractedChars / extracted.pages)} chars/page across ${extracted.pages} pages); possible blank trailing page.`);
    }
    if (extractedText.includes('\uFFFD')) {
      errors.push('Missing-glyph replacement character (U+FFFD) detected in extracted PDF text.');
    }
    if (/\{\{[A-Za-z0-9_]+\}\}/.test(extractedText)) {
      errors.push('Unresolved template placeholder {{...}} detected in PDF text.');
    }
    const cliches = findBannedCliches(extractedText);
    if (cliches.length > 0) {
      errors.push(`Banned AI cliché(s) found in PDF text: ${cliches.join(', ')}.`);
    }

    if (expected && isObj(expected)) {
      if (expected.email && !collapsedExtracted.includes(normalizeForPdfSearch(expected.email))) {
        errors.push(`Verified applicant email "${expected.email}" missing from extracted PDF text.`);
      }
      if (expected.phone && !collapsedExtracted.includes(normalizeForPdfSearch(expected.phone).replace(/^\+/, ''))) {
        errors.push(`Verified applicant phone "${expected.phone}" missing from extracted PDF text.`);
      }
      if (expected.name && !collapsedExtracted.includes(normalizeForPdfSearch(expected.name))) {
        errors.push(`Verified applicant name "${expected.name}" missing from extracted PDF text.`);
      }
      for (const role of (Array.isArray(expected.experience) ? expected.experience : [])) {
        if (role?.company && !collapsedExtracted.includes(normalizeForPdfSearch(role.company))) {
          errors.push(`Verified employer "${role.company}" missing from extracted PDF text.`);
        }
        if (role?.date_range && !collapsedExtracted.includes(normalizeForPdfSearch(role.date_range))) {
          errors.push(`Verified date range "${role.date_range}" missing from extracted PDF text.`);
        }
      }
      for (const proj of (Array.isArray(expected.projects) ? expected.projects : [])) {
        if (proj?.title && !collapsedExtracted.includes(normalizeForPdfSearch(proj.title))) {
          errors.push(`Verified project "${proj.title}" missing from extracted PDF text.`);
        }
      }
      for (const lnk of (Array.isArray(expected.links) ? expected.links : [])) {
        const u = String(lnk?.url || lnk || '').trim();
        if (!u) continue;
        const inText = collapsedExtracted.includes(normalizeForPdfSearch(u));
        const inAnnot = linkAnnotations.some(a => normalizeForPdfSearch(a) === normalizeForPdfSearch(u));
        if (!inText && !inAnnot) {
          errors.push(`Verified link "${u}" missing from PDF text and link annotations.`);
        }
      }
      for (const forbidden of (Array.isArray(expected.forbiddenSkills) ? expected.forbiddenSkills : [])) {
        const sk = String(forbidden || '').trim();
        if (!sk) continue;
        const esc = sk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`, 'i').test(extractedText)) {
          errors.push(`Unsupported/forbidden skill "${sk}" detected in PDF text.`);
        }
      }
    }
  }

  if (layoutMetrics && isObj(layoutMetrics)) {
    if (layoutMetrics.clientWidth > 0 && layoutMetrics.scrollWidth > layoutMetrics.clientWidth + 4) {
      errors.push(`Visual layout horizontal clipping detected (scrollWidth=${layoutMetrics.scrollWidth} > clientWidth=${layoutMetrics.clientWidth}).`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    bytes: st.size,
    sha256: sha256Hex(buf),
    page_count: extracted?.pages || dimensions.length || 0,
    page_dimensions: dimensions,
    extracted_chars: extractedChars,
    extracted_words: extractedWords,
    link_annotations: linkAnnotations,
    extracted_text: extractedText,
  };
}

// ---------------- Unified Synchronous/Async PDF Generation Entrypoint ----------------

export async function generateAndValidateResumePdf({
  draft,
  pdfPath,
  boundary = null,
  home = os.homedir(),
  expected = {},
  preferEngine = 'auto',
  platform = process.platform,
  env = process.env,
  detectBrowserImpl = findLocalPdfBrowser,
  renderPdfImpl = null,
} = {}) {
  if (!isObj(draft)) {
    return { ok: false, state: 'resume_generation_failed', error: 'generateAndValidateResumePdf requires a draft object.' };
  }
  const absPdfPath = path.resolve(pdfPath);
  const effectiveBoundary = boundary ? path.resolve(boundary) : path.dirname(absPdfPath);
  if (boundary && !isWithinDir(absPdfPath, effectiveBoundary)) {
    return { ok: false, state: 'resume_generation_failed', error: `Refusing PDF output outside workspace boundary: ${pdfPath}` };
  }
  fs.mkdirSync(path.dirname(absPdfPath), { recursive: true });
  refuseSymlink(path.dirname(absPdfPath), effectiveBoundary, home);

  const auditText = collectDraftStringsForCharacterAudit(draft);
  const unsupportedForNative = findUnsupportedNativePdfChars(auditText);
  const requiresChromeForUnicode = unsupportedForNative.length > 0;
  const html = buildInMemoryResumeHtml(draft);

  let engineUsed = null;
  let layoutMetrics = null;

  try {
    if (typeof renderPdfImpl === 'function') {
      await renderPdfImpl({ html, draft, pdfPath: absPdfPath });
      engineUsed = 'custom_renderer';
    } else if (preferEngine === 'native') {
      const pdfBuf = renderNativeAsciiPdfBuffer(draft);
      writeAtomic(absPdfPath, pdfBuf, { mode: 0o600, boundary: effectiveBoundary, home });
      engineUsed = 'native_pdf_writer';
    } else {
      const browser = detectBrowserImpl({ platform, env, home });
      if (browser) {
        const cdpRes = await renderHtmlViaChromeCdpPdf(html, { platform, env, home, detectBrowserImpl });
        if (cdpRes.ok && cdpRes.buffer) {
          writeAtomic(absPdfPath, cdpRes.buffer, { mode: 0o600, boundary: effectiveBoundary, home });
          engineUsed = cdpRes.engine;
          layoutMetrics = cdpRes.layout || null;
        } else if (requiresChromeForUnicode || preferEngine === 'chrome') {
          return {
            ok: false,
            state: 'resume_generation_failed',
            error: `Chrome CDP Page.printToPDF failed (${cdpRes.reason || 'unknown error'}); refusing to generate a defective fallback for Unicode/Arabic or Chrome-required resume.`,
          };
        } else {
          const pdfBuf = renderNativeAsciiPdfBuffer(draft);
          writeAtomic(absPdfPath, pdfBuf, { mode: 0o600, boundary: effectiveBoundary, home });
          engineUsed = 'native_pdf_writer';
        }
      } else if (requiresChromeForUnicode || preferEngine === 'chrome') {
        const sample = unsupportedForNative.slice(0, 4).map(u => `${u.char} (${u.codepoint})`).join(', ');
        return {
          ok: false,
          state: 'resume_generation_failed',
          error: `Unsupported characters (${sample}) require Chrome CDP Page.printToPDF, but no local Chromium browser was detected.`,
        };
      } else {
        const pdfBuf = renderNativeAsciiPdfBuffer(draft);
        writeAtomic(absPdfPath, pdfBuf, { mode: 0o600, boundary: effectiveBoundary, home });
        engineUsed = 'native_pdf_writer';
      }
    }
  } catch (err) {
    try { if (fs.existsSync(absPdfPath)) fs.unlinkSync(absPdfPath); } catch { /* ignore */ }
    return {
      ok: false,
      state: 'resume_generation_failed',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (!fs.existsSync(absPdfPath)) {
    return {
      ok: false,
      state: 'resume_generation_failed',
      error: `PDF renderer (${engineUsed || 'unknown'}) did not produce output at ${absPdfPath}.`,
    };
  }

  const validation = validateResumePdf(absPdfPath, expected, {
    boundary,
    home,
    layoutMetrics,
  });

  if (!validation.valid) {
    try { fs.unlinkSync(absPdfPath); } catch { /* ignore */ }
    return {
      ok: false,
      state: 'resume_validation_failed',
      engine: engineUsed,
      error: `PDF validation failed: ${validation.errors.join('; ')}`,
      validation,
    };
  }

  return {
    ok: true,
    state: 'resume_ready',
    engine: engineUsed,
    path: absPdfPath,
    bytes: validation.bytes,
    sha256: validation.sha256,
    page_count: validation.page_count,
    page_dimensions: validation.page_dimensions,
    link_annotations: validation.link_annotations,
    extracted_chars: validation.extracted_chars,
    extracted_words: validation.extracted_words,
    validation,
  };
}

export function markdownToBaselineDraft(cvMarkdown) {
  const lines = String(cvMarkdown || '').split(/\r?\n/);
  let headline = 'Candidate Resume';
  let summary = '';
  const skills = [];
  const experience = [];
  const projects = [];
  const education = [];
  const verifiedLinks = [];
  const contact = {};
  let section = 'header';
  let curRole = null;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^#\s+/.test(trimmed)) {
      const h = trimmed.replace(/^#\s+/, '').trim();
      if (headline === 'Candidate Resume' && h) {
        headline = h;
        contact.name = h;
      }
      continue;
    }
    if (/^##\s+/.test(trimmed)) {
      const sName = trimmed.replace(/^##\s+/, '').trim().toLowerCase();
      curRole = null;
      if (/summary|profile|about/.test(sName)) section = 'summary';
      else if (/skill|stack|competenc/.test(sName)) section = 'skills';
      else if (/experience|work|employment|history/.test(sName)) section = 'experience';
      else if (/project/.test(sName)) section = 'projects';
      else if (/education|degree|academic/.test(sName)) section = 'education';
      else section = 'other';
      continue;
    }
    if (/^###\s+/.test(trimmed)) {
      const h3 = trimmed.replace(/^###\s+/, '').trim();
      if (section === 'experience') {
        const parts = h3.split('|').map(x => x.trim());
        const dateMatch = h3.match(/\(([^)]+)\)\s*$/);
        curRole = {
          title: parts[0] || h3,
          company: (parts[1] || '').replace(/\([^)]+\)\s*$/, '').trim() || 'Employer',
          date_range: dateMatch ? dateMatch[1] : 'Verified',
          bullets: [],
        };
        experience.push(curRole);
      }
      continue;
    }
    if (section === 'header') {
      const emailM = trimmed.match(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/);
      if (emailM && !contact.email) contact.email = emailM[0];
      const urlMatches = trimmed.match(/https?:\/\/[^\s|]+/g) || [];
      for (const u of urlMatches) verifiedLinks.push({ label: 'Link', url: u });
      if (!emailM && urlMatches.length === 0 && !trimmed.startsWith('**')) {
        summary = summary ? `${summary} ${trimmed}` : trimmed;
      } else if (trimmed.startsWith('**') && trimmed.endsWith('**')) {
        headline = trimmed.replace(/^\*\*|\*\*$/g, '').trim();
      }
      continue;
    }
    const clean = trimmed.replace(/^[-*•]\s+/, '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').trim();
    if (section === 'summary') {
      summary = summary ? `${summary} ${clean}` : clean;
    } else if (section === 'skills') {
      skills.push(clean);
    } else if (section === 'experience') {
      if (curRole) curRole.bullets.push(clean);
      else experience.push({ title: clean, company: '', date_range: '', bullets: [] });
    } else if (section === 'projects') {
      projects.push({ title: clean.split(':')[0].trim(), tech: '', description: clean });
    } else if (section === 'education') {
      education.push({ degree: clean, institution: '', end_date: '' });
    } else {
      summary = summary ? `${summary} ${clean}` : clean;
    }
  }

  return {
    headline,
    contact,
    verified_links: verifiedLinks,
    summary,
    skills,
    experience,
    projects,
    education,
  };
}

export function generateAndValidateResumePdfSync({
  draft,
  pdfPath,
  boundary = null,
  home = os.homedir(),
  expected = {},
  preferEngine = 'auto',
  platform = process.platform,
  env = process.env,
  detectBrowserImpl = findLocalPdfBrowser,
  renderPdfImpl = null,
} = {}) {
  if (!isObj(draft)) {
    return { ok: false, state: 'resume_generation_failed', error: 'generateAndValidateResumePdfSync requires a draft object.' };
  }
  const absPdfPath = path.resolve(pdfPath);
  const effectiveBoundary = boundary ? path.resolve(boundary) : path.dirname(absPdfPath);
  if (boundary && !isWithinDir(absPdfPath, effectiveBoundary)) {
    return { ok: false, state: 'resume_generation_failed', error: `Refusing PDF output outside workspace boundary: ${pdfPath}` };
  }
  fs.mkdirSync(path.dirname(absPdfPath), { recursive: true });
  refuseSymlink(path.dirname(absPdfPath), effectiveBoundary, home);

  const auditText = collectDraftStringsForCharacterAudit(draft);
  const unsupportedForNative = findUnsupportedNativePdfChars(auditText);
  const requiresChromeForUnicode = unsupportedForNative.length > 0;
  const html = buildInMemoryResumeHtml(draft);

  let engineUsed = null;
  let layoutMetrics = null;

  try {
    if (typeof renderPdfImpl === 'function') {
      const res = renderPdfImpl({ html, draft, pdfPath: absPdfPath });
      if (res && typeof res.then === 'function') {
        throw new Error('Async renderPdfImpl is not supported in synchronous PDF pipeline; use generateAndValidateResumePdf().');
      }
      engineUsed = 'custom_renderer';
    } else if (preferEngine === 'native') {
      const pdfBuf = renderNativeAsciiPdfBuffer(draft);
      writeAtomic(absPdfPath, pdfBuf, { mode: 0o600, boundary: effectiveBoundary, home });
      engineUsed = 'native_pdf_writer';
    } else {
      const browser = detectBrowserImpl({ platform, env, home });
      if (browser) {
        const selfFile = fileURLToPath(import.meta.url);
        const proc = spawnSync(
          process.execPath,
          [selfFile, '--cdp-stdio'],
          {
            input: JSON.stringify({ html, browser }),
            encoding: 'utf8',
            timeout: 35000,
            maxBuffer: 25 * 1024 * 1024,
            windowsHide: true,
          },
        );
        let cdpRes = null;
        try {
          cdpRes = proc.stdout ? JSON.parse(proc.stdout.trim()) : null;
        } catch {
          cdpRes = { ok: false, reason: proc.stderr?.trim() || `Chrome CDP bridge exited with status ${proc.status}` };
        }
        if (cdpRes?.ok && cdpRes.base64) {
          const pdfBuf = Buffer.from(cdpRes.base64, 'base64');
          writeAtomic(absPdfPath, pdfBuf, { mode: 0o600, boundary: effectiveBoundary, home });
          engineUsed = cdpRes.engine || 'chrome_cdp_print_to_pdf';
          layoutMetrics = cdpRes.layout || null;
        } else if (requiresChromeForUnicode || preferEngine === 'chrome') {
          return {
            ok: false,
            state: 'resume_generation_failed',
            error: `Chrome CDP Page.printToPDF failed (${cdpRes?.reason || 'unknown error'}); refusing to generate a defective fallback for Unicode/Arabic or Chrome-required resume.`,
          };
        } else {
          const pdfBuf = renderNativeAsciiPdfBuffer(draft);
          writeAtomic(absPdfPath, pdfBuf, { mode: 0o600, boundary: effectiveBoundary, home });
          engineUsed = 'native_pdf_writer';
        }
      } else if (requiresChromeForUnicode || preferEngine === 'chrome') {
        const sample = unsupportedForNative.slice(0, 4).map(u => `${u.char} (${u.codepoint})`).join(', ');
        return {
          ok: false,
          state: 'resume_generation_failed',
          error: `Unsupported characters (${sample}) require Chrome CDP Page.printToPDF, but no local Chromium browser was detected.`,
        };
      } else {
        const pdfBuf = renderNativeAsciiPdfBuffer(draft);
        writeAtomic(absPdfPath, pdfBuf, { mode: 0o600, boundary: effectiveBoundary, home });
        engineUsed = 'native_pdf_writer';
      }
    }
  } catch (err) {
    try { if (fs.existsSync(absPdfPath)) fs.unlinkSync(absPdfPath); } catch { /* ignore */ }
    return {
      ok: false,
      state: 'resume_generation_failed',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (!fs.existsSync(absPdfPath)) {
    return {
      ok: false,
      state: 'resume_generation_failed',
      error: `PDF renderer (${engineUsed || 'unknown'}) did not produce output at ${absPdfPath}.`,
    };
  }

  const validation = validateResumePdf(absPdfPath, expected, {
    boundary: effectiveBoundary,
    home,
    layoutMetrics,
  });

  if (!validation.valid) {
    try { fs.unlinkSync(absPdfPath); } catch { /* ignore */ }
    return {
      ok: false,
      state: 'resume_validation_failed',
      engine: engineUsed,
      error: `PDF validation failed: ${validation.errors.join('; ')}`,
      validation,
    };
  }

  return {
    ok: true,
    state: 'resume_ready',
    engine: engineUsed,
    path: absPdfPath,
    bytes: validation.bytes,
    sha256: validation.sha256,
    page_count: validation.page_count,
    page_dimensions: validation.page_dimensions,
    link_annotations: validation.link_annotations,
    extracted_chars: validation.extracted_chars,
    extracted_words: validation.extracted_words,
    validation,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) && process.argv.includes('--cdp-stdio')) {
  const payloadRaw = fs.readFileSync(0, 'utf8');
  const payload = JSON.parse(payloadRaw || '{}');
  renderHtmlViaChromeCdpPdf(String(payload.html || ''), {
    detectBrowserImpl: () => payload.browser || findLocalPdfBrowser(),
  }).then((res) => {
    if (res.ok && res.buffer) {
      process.stdout.write(JSON.stringify({
        ok: true,
        engine: res.engine,
        base64: res.buffer.toString('base64'),
        layout: res.layout || null,
      }));
    } else {
      process.stdout.write(JSON.stringify({ ok: false, reason: res.reason || 'Chrome CDP PDF failed.' }));
      process.exitCode = 1;
    }
  }).catch((err) => {
    process.stdout.write(JSON.stringify({ ok: false, reason: err instanceof Error ? err.message : String(err) }));
    process.exitCode = 1;
  });
}
