import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withChromeTestLock, launchIsolatedHeadlessChrome } from './chrome-test-lock.mjs';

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
  runResumeDataCli,
  validateResumeData,
} = await import(pathToFileURL(path.join(BIN_DIR, 'resume-data.mjs')).href);

const {
  compileCandidateBrief,
} = await import(pathToFileURL(path.join(BIN_DIR, 'fast-ops.mjs')).href);

const {
  loadCandidateMatchContext,
  matchCandidateToJob,
} = await import(pathToFileURL(path.join(BIN_DIR, 'job-matching.mjs')).href);

const {
  upsertDiscoveredJobs,
  setTriageDecision,
  startApplicationPreparation,
  reviewAndCorrectTriagePreparation,
  getTriageJob,
  listTriageJobs,
} = await import(pathToFileURL(path.join(BIN_DIR, 'job-triage.mjs')).href);

const {
  readPreparationPackage,
} = await import(pathToFileURL(path.join(BIN_DIR, 'cv-tailor.mjs')).href);

const {
  runGuidedFormFill,
  readGuidedFillState,
} = await import(pathToFileURL(path.join(BIN_DIR, 'guided-fill.mjs')).href);

const {
  runCdpCli,
  closeCdpBrowser,
  verifyAndConsumeSubmitApproval,
} = await import(pathToFileURL(path.join(BIN_DIR, 'cdp-ops.mjs')).href);

const {
  evaluatePostSubmitReceipt,
  capturePostSubmitReceipt,
  recoverPendingPostSubmitSync,
  readApplicationFollowUp,
  updateApplicationFollowUp,
  computePostSubmitOverview,
  getSyncJournalPath,
} = await import(pathToFileURL(path.join(BIN_DIR, 'post-submit.mjs')).href);

const { detectHeadlessBrowser } = await import(pathToFileURL(path.join(BIN_DIR, 'core-ops.mjs')).href);

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function buildMinimalTextPdf(lines = []) {
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const streamLines = ['BT', '/F1 11 Tf', '50 760 Td', '14 TL'];
  for (const line of lines) {
    streamLines.push(`(${esc(line)}) Tj T*`);
  }
  streamLines.push('ET');
  const stream = streamLines.join('\n');
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, 'utf8');
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, 'utf8');
}

function makeIsolatedWorkspace() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p17-e2e-'));
  fs.mkdirSync(path.join(ws, 'context'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'config'), { recursive: true });
  fs.copyFileSync(path.join(PACKAGE_ROOT, 'config', 'guardrails.yaml'), path.join(ws, 'config', 'guardrails.yaml'));
  fs.writeFileSync(path.join(ws, 'logs', 'applications-log.json'), '[]\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'logs', 'skipped-jobs.json'), '[]\n', 'utf8');
  return ws;
}

test('1. Cohesive P1.1-P1.6 E2E workflow: CV ingestion -> matching -> deduplication & triage -> tailoring & review -> guided fill -> P0 approval -> submit -> receipt -> lifecycle sync -> follow-up', async (t) => {
  const browserBin = detectHeadlessBrowser();
  if (!browserBin) {
    t.skip('No local Chrome/Chromium/Edge binary available for headless CDP E2E test.');
    return;
  }

  const ws = makeIsolatedWorkspace();
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p17-home-'));
  const t0 = '2026-11-20T09:00:00.000Z';
  const t1 = '2026-11-20T09:10:00.000Z';
  const t2 = '2026-11-20T09:20:00.000Z';
  const t3 = '2026-11-20T09:30:00.000Z';
  const t4 = '2026-11-20T09:40:00.000Z';

  // --- Step 1: Original CV Ingestion & Structured Resume Extraction (P1.1) ---
  const origPdfPath = path.join(ws, 'context', 'original-cv.pdf');
  fs.writeFileSync(origPdfPath, buildMinimalTextPdf([
    'Nadia Mansour',
    'Senior Backend Engineer',
    'Cairo, Egypt | +20 100 555 0199 | nadia.mansour@example.org | https://linkedin.com/in/nadia-mansour',
    'SUMMARY',
    'Backend engineer with 6 years building Node.js, TypeScript, and PostgreSQL payment systems.',
    'EXPERIENCE',
    'Senior Backend Engineer | PayFlow | Jan 2022 - Present',
    '- Built idempotent Node.js and TypeScript webhook processors backed by PostgreSQL and Redis.',
    '- Reduced payment API p95 latency by 38% across daily settlement pipelines.',
    'Backend Engineer | CloudCart | Jan 2020 - Dec 2021',
    '- Designed REST APIs and Docker deployment workflows with Google Cloud Monitoring.',
    'EDUCATION',
    'B.Sc. Computer Science | Cairo University | 2015 - 2019',
    'SKILLS',
    'Node.js, TypeScript, PostgreSQL, Redis, Docker, REST APIs',
  ]));
  const originalPdfSha = sha256File(origPdfPath);

  const extractRes = runResumeDataCli(ws, ['extract', 'context/original-cv.pdf', '--write', '--json'], { home: fakeHome, cwd: ws });
  assert.equal(extractRes.exitCode, 0, JSON.stringify(extractRes.data));
  assert.equal(extractRes.data.ok, true);
  assert.equal(extractRes.data.resume_data.owner_verified, false, 'Freshly extracted resume-data.json must NEVER be silently marked owner_verified: true');

  const resumeDataPath = path.join(ws, 'context', 'resume-data.json');
  assert.equal(fs.existsSync(resumeDataPath), true);
  const extractedData = JSON.parse(fs.readFileSync(resumeDataPath, 'utf8'));
  const schemaCheck = validateResumeData(extractedData);
  assert.equal(schemaCheck.valid, true, JSON.stringify(schemaCheck.errors));
  assert.equal(extractedData.owner_verified, false);
  assert.equal(sha256File(origPdfPath), originalPdfSha, 'Original CV must remain untouched after ingestion');

  // Seed verified candidate context files (preferences + profile + form answers)
  fs.writeFileSync(path.join(ws, 'context', 'cv.md'), [
    '# Nadia Mansour',
    'Senior Backend Engineer',
    '- Built idempotent Node.js and TypeScript webhook processors backed by PostgreSQL and Redis at PayFlow (2022-Present).',
    '- Reduced payment API p95 latency by 38% across daily settlement pipelines.',
    '- Designed REST APIs and Docker workflows at CloudCart (2020-2021).',
  ].join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'context', 'profile.md'), [
    '# Nadia Mansour',
    '- Full Name: Nadia Mansour',
    '- Email: nadia.mansour@example.org',
    '- LinkedIn: https://linkedin.com/in/nadia-mansour',
    '- Location: Cairo, Egypt',
  ].join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'context', 'preferences.yaml'), [
    'target_roles:',
    '  - Senior Backend Engineer',
    'work_modes:',
    '  - remote',
    'min_salary: 120000',
    'currency: USD',
    'follow_up_days: 7',
  ].join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'context', 'form-answers.yaml'), [
    'owner_verified: true',
    'questions:',
    '  - match: ["require sponsorship", "visa sponsorship"]',
    '    answer: "No"',
    '  - match: ["expected salary", "salary expectation"]',
    '    answer: "120000"',
    'skills_years:',
    '  Node.js: 6',
    '  TypeScript: 5',
    '  PostgreSQL: 5',
  ].join('\n') + '\n', 'utf8');

  const briefRes = compileCandidateBrief(ws, { refresh: true, write: true, home: fakeHome });
  assert.ok(briefRes?.brief, 'brief.json should compile from structured resume data');
  assert.equal(JSON.stringify(briefRes.brief).includes('nadia.mansour@example.org'), false, 'brief.json must stay zero-PII');

  // --- Step 2: Candidate-to-Job Matching (P1.2) ---
  // Note: candidate CV mentions "Google Cloud Monitoring" (NOT Go language) and does NOT include Kubernetes.
  const matchCtx = loadCandidateMatchContext(ws, { home: fakeHome });
  let mockServer;
  let postHits = 0;
  let lastPostBody = '';

  mockServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && reqUrl.pathname === '/jobs/acmecloud/senior-backend-engineer/submit') {
      postHits += 1;
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        lastPostBody = body;
        res.writeHead(303, { Location: '/jobs/acmecloud/senior-backend-engineer/confirmation' });
        res.end();
      });
      return;
    }
    if (reqUrl.pathname === '/jobs/acmecloud/senior-backend-engineer/confirmation') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html><head><title>Application Confirmed — Acme Cloud</title></head>
<body>
  <h1>Thank you for applying to Acme Cloud!</h1>
  <p>Your application has been received for Senior Backend Engineer.</p>
  <p>Confirmation Number: ACME-E2E-7714</p>
  <p>Private receipt sent to nadia.mansour@example.org (Bearer sk_live_e2e_secret_token_99887766).</p>
</body></html>`);
      return;
    }
    if (reqUrl.pathname === '/jobs/othercorp/staff-role') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>OtherCorp — Staff Role</title></head><body><h1>OtherCorp</h1></body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html><head><title>Acme Cloud — Senior Backend Engineer</title></head>
<body>
  <h1>Acme Cloud — Senior Backend Engineer</h1>
  <form id="app-form" method="POST" action="/jobs/acmecloud/senior-backend-engineer/submit">
    <label for="full_name">Full Name</label>
    <input id="full_name" name="full_name" type="text" required />
    <label for="email">Email</label>
    <input id="email" name="email" type="email" required />
    <label for="linkedin">LinkedIn URL</label>
    <input id="linkedin" name="linkedin" type="url" />
    <label for="current_company">Current Company</label>
    <input id="current_company" name="current_company" type="text" />
    <label for="sponsorship">Do you require visa sponsorship?</label>
    <select id="sponsorship" name="sponsorship" required>
      <option value="">Select...</option>
      <option value="No">No</option>
      <option value="Yes">Yes</option>
    </select>
    <label for="salary">Expected Salary (USD)</label>
    <input id="salary" name="salary" type="number" />
    <label for="resume_file">Resume / CV (PDF)</label>
    <input id="resume_file" name="resume_file" type="file" accept=".pdf" required />
    <label for="custom_motivation">Describe an open-source consensus protocol you authored</label>
    <textarea id="custom_motivation" name="custom_motivation" required></textarea>
    <label for="account_password">Portal Password</label>
    <input id="account_password" name="account_password" type="password" />
    <input id="website_url_honeypot" name="website_url_honeypot" type="text" style="display:none" tabindex="-1" aria-hidden="true" />
    <button id="submit_app" type="submit">Submit Application</button>
  </form>
</body></html>`);
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockPort = mockServer.address().port;
  const jobUrl = `http://127.0.0.1:${mockPort}/jobs/acmecloud/senior-backend-engineer`;
  const wrongJobUrl = `http://127.0.0.1:${mockPort}/jobs/othercorp/staff-role`;

  await withChromeTestLock('p17-cohesive-e2e', async () => {
    let chrome = null;
    try {
      chrome = await launchIsolatedHeadlessChrome({
        browserBin,
        profileDir: path.join(ws, 'workspace', '.chrome-profile'),
        closeCdpBrowserImpl: closeCdpBrowser,
        root: ws,
        home: fakeHome,
      });
      const cdpPort = chrome.port;
      const targetJobInput = {
        id: 'acme-be-7714',
        company: 'Acme Cloud',
        title: 'Senior Backend Engineer',
        platform: 'greenhouse',
        url: jobUrl,
        location: 'Remote',
        work_mode: 'remote',
        salary: '$120,000 - $150,000 USD',
        description: [
          'Requirements: 5+ years of backend engineering experience with Node.js, TypeScript, and PostgreSQL.',
          'Nice to have: Redis, Docker, Go, and Kubernetes.',
        ].join(' '),
      };
      const matchReport = matchCandidateToJob(matchCtx, targetJobInput, { nowIso: t0 });
      assert.ok(matchReport.score_10 >= 7.0, `Expected strong match score >= 7.0, got ${matchReport.score_10}`);
      assert.equal(matchReport.missing_requirements.preferred_skills.some(s => /kubernetes/i.test(String(s?.skill || s))), true, 'Unverified Kubernetes must be listed in missing preferred skills');
      assert.equal(matchReport.dimensions.skills.matched_preferred.some(s => /^go$/i.test(String(s?.skill || s))), false, 'Go must NOT falsely match "Google Cloud Monitoring"');
      assert.equal(matchReport.dimensions.experience.experience_verified, false, 'Unverified resume experience must NOT be presented as verified');

      // --- Step 3: Job Discovery, Deduplication & Triage (P1.3) ---
      const upsertRes = upsertDiscoveredJobs(ws, [
        { ...targetJobInput, source: 'feed-a' },
        // Duplicate of same Acme Cloud opening from second feed with tracking query param
        { ...targetJobInput, url: `${jobUrl}?utm_source=partner_board`, source: 'feed-b' },
        // Distinct opening at different company
        {
          id: 'beta-mobile-99',
          company: 'Beta Mobile',
          title: 'Senior iOS Engineer',
          platform: 'lever',
          url: `http://127.0.0.1:${mockPort}/jobs/betamobile/ios`,
          location: 'Remote',
          work_mode: 'remote',
          description: 'Required: 5+ years Swift, Objective-C, iOS UIKit.',
          source: 'feed-a',
        },
      ], { home: fakeHome, nowIso: t0 });

      assert.equal(upsertRes.merged_duplicates >= 1, true, 'Duplicate listing from feed-b must merge into one canonical job');
      const allTriaged = listTriageJobs(ws, { home: fakeHome });
      assert.equal(allTriaged.items.length, 2, 'Expected 2 distinct canonical jobs after deduplicating 3 discovered entries');
      const acmeJob = allTriaged.items.find(j => j.company === 'Acme Cloud');
      assert.ok(acmeJob, 'Acme Cloud canonical job must exist');
      const triageId = acmeJob.id;

      // --- Step 4: Explicit User Shortlisting (P1.3) ---
      const shortlistRes = setTriageDecision(ws, {
        id: triageId,
        decision: 'shortlisted',
        notes: 'Verified backend stack match',
      }, { home: fakeHome, nowIso: t0 });
      assert.equal(shortlistRes.job.triage_state, 'shortlisted');

      // Confirm guided fill refuses before preparation exists & before explicit user review
      // --- Step 5: Job-Specific CV Tailoring & PDF Generation (P1.4) ---
      const prepRes = startApplicationPreparation(ws, {
        id: triageId,
        generatePdf: true,
      }, { home: fakeHome, nowIso: t1 });
      assert.equal(prepRes.ok, true);
      assert.ok(prepRes.application?.application_id, 'Preparation must establish canonical application_id');
      const canonicalAppId = prepRes.application.application_id;
      const canonicalJobId = prepRes.application.job_id;
      const folderRel = prepRes.package.folder_rel;
      assert.equal(prepRes.package.preparation_state, 'needs_user_review');
      assert.equal(prepRes.package.cv_review_status, 'pending_user_review', 'Tailored draft must require explicit user review');
      assert.ok(prepRes.package.artifacts.resume_pdf, 'Job-specific tailored resume.pdf must be generated');
      const tailoredPdfAbs = path.join(ws, prepRes.package.artifacts.resume_pdf);
      assert.equal(fs.existsSync(tailoredPdfAbs), true, 'Tailored resume.pdf must exist on disk');
      assert.equal(sha256File(origPdfPath), originalPdfSha, 'Original CV must remain untouched after tailoring');

      // Before user review, guided fill MUST block fail-closed!
      await runCdpCli(ws, ['open', jobUrl, '--port', String(cdpPort), '--no-launch', '--json'], { home: fakeHome, allowLoopbackNav: true });
      const blockedBeforeReview = await runGuidedFormFill(ws, {
        id: triageId,
        port: cdpPort,
        allowLoopback: true,
      }, { home: fakeHome });
      assert.equal(blockedBeforeReview.ok, false);
      assert.equal(blockedBeforeReview.code, 'reviewed_package_required');

      // --- Step 6: Explicit User Review of Tailored CV (P1.4) ---
      // User explicitly confirms their extracted resume-data facts AND reviews the tailored package
      extractedData.owner_verified = true;
      fs.writeFileSync(resumeDataPath, JSON.stringify(extractedData, null, 2) + '\n', 'utf8');

      const reviewRes = reviewAndCorrectTriagePreparation(ws, {
        id: triageId,
        markReviewed: true,
        reviewNote: 'Verified all metrics and dates against original CV.',
        generatePdf: true,
      }, { home: fakeHome, nowIso: t1 });
      assert.equal(reviewRes.ok, true);
      assert.equal(reviewRes.package.manifest.preparation_state, 'reviewed_ready_for_apply');
      assert.equal(reviewRes.package.manifest.cv_review_status, 'reviewed_by_user');
      assert.equal(reviewRes.package.manifest.source_owner_verified, true, 'Cross-phase fix: cv-tailor must honor top-level owner_verified: true');
      assert.equal(sha256File(origPdfPath), originalPdfSha, 'Original CV must remain untouched after review');

      // --- Step 7: Browser Opening & Application Identity Verification (P1.5) ---
      await runCdpCli(ws, ['open', wrongJobUrl, '--port', String(cdpPort), '--no-launch', '--json'], { home: fakeHome, allowLoopbackNav: true });
      const mismatchRes = await runGuidedFormFill(ws, {
        id: triageId,
        port: cdpPort,
        allowLoopback: true,
      }, { home: fakeHome });
      assert.equal(mismatchRes.ok, false);
      assert.match(String(mismatchRes.code || ''), /identity_mismatch|url_mismatch/i, 'Guided fill must reject wrong company/URL page');

      const openTargetRes = await runCdpCli(ws, ['open', jobUrl, '--port', String(cdpPort), '--no-launch', '--json'], { home: fakeHome, allowLoopbackNav: true });
      assert.equal(openTargetRes.exitCode, 0, openTargetRes.lines?.join('\n'));
      const formTargetId = openTargetRes.data.target_id;

      // --- Step 8 & 9: Guided Form Filling + Live DOM Read-Back & Pre-Submit Review (P1.5) ---
      const fillRes = await runGuidedFormFill(ws, {
        id: triageId,
        port: cdpPort,
        allowLoopback: true,
      }, { home: fakeHome });
      assert.equal(fillRes.ok, true, fillRes.reason || JSON.stringify(fillRes));
      assert.equal(fillRes.status, 'filled_pending_review');
      assert.equal(fillRes.submission_authorized, false);
      assert.equal(fillRes.auto_submit, false);
      assert.equal(fillRes.submitted, false);
      assert.equal(postHits, 0, 'Guided fill must NEVER submit the application');

      assert.equal(fillRes.review.mismatches.length, 0, `Expected 0 read-back mismatches: ${JSON.stringify(fillRes.review.mismatches)}`);
      assert.equal(fillRes.review.attached_cv.filename, 'resume.pdf');
      assert.equal(fillRes.review.attached_cv.verified_in_dom, true, 'Correct job-specific tailored resume.pdf must be verified in live DOM');
      assert.ok(fillRes.review.unanswered_questions.some(q => q.selector === '#custom_motivation'), 'Unknown required question must remain unanswered');

      const bySel = Object.fromEntries(fillRes.review.populated_fields.map(f => [f.selector, f]));
      assert.equal(bySel['#full_name'].read_back_value, 'Nadia Mansour');
      assert.equal(bySel['#email'].read_back_value, 'nadia.mansour@example.org');
      assert.equal(bySel['#linkedin'].read_back_value, 'https://linkedin.com/in/nadia-mansour');
      assert.equal(bySel['#current_company'].read_back_value, 'PayFlow');
      assert.equal(bySel['#sponsorship'].read_back_value, 'No');
      assert.equal(bySel['#salary'].read_back_value, '120000');

      // Verify stale form verification detection when DOM mutates after guided fill
      await runCdpCli(ws, ['fill', '#full_name', 'Stale Edit Check', '--port', String(cdpPort), '--target', formTargetId, '--no-launch', '--json'], { home: fakeHome });
      const mutatedSnap = await runCdpCli(ws, ['snapshot', '--fields-only', '--port', String(cdpPort), '--target', formTargetId, '--no-launch', '--json'], { home: fakeHome });
      assert.equal(mutatedSnap.exitCode, 0);
      const staleCheck = readGuidedFillState(ws, folderRel, { liveSnapshot: mutatedSnap.data, home: fakeHome });
      assert.equal(staleCheck.read_back_stale, true, 'Mutating a filled field must invalidate prior verification state');
      assert.equal(staleCheck.state.status, 'review_stale_form_changed');

      // Restore verified name and also enter user's manual answer to the required custom textarea so HTML5 form submit succeeds cleanly
      await runCdpCli(ws, ['fill', '#full_name', 'Nadia Mansour', '--port', String(cdpPort), '--target', formTargetId, '--no-launch', '--json'], { home: fakeHome });
      await runCdpCli(ws, ['fill', '#custom_motivation', 'Manual candidate answer provided during review.', '--port', String(cdpPort), '--target', formTargetId, '--no-launch', '--json'], { home: fakeHome });

      // --- Step 10: Explicit Application-Specific Submission Approval (P0) ---
      // 10a. Blocked under default dry_run: true
      const blockedDryRun = await runCdpCli(ws, ['click', '#submit_app', '--port', String(cdpPort), '--target', formTargetId, '--no-launch', '--json'], { home: fakeHome });
      assert.notEqual(blockedDryRun.exitCode, 0);
      assert.equal(blockedDryRun.data.blocked_by, 'dry_run');
      assert.equal(postHits, 0);

      // Switch workspace guardrails to live mode (dry_run: false) for explicit user-approved submit
      const grPath = path.join(ws, 'config', 'guardrails.yaml');
      fs.writeFileSync(grPath, fs.readFileSync(grPath, 'utf8').replace(/^dry_run:\s*true/im, 'dry_run: false'), 'utf8');

      // 10b. Still blocked without explicit application-specific approval token!
      const blockedNoToken = await runCdpCli(ws, ['click', '#submit_app', '--port', String(cdpPort), '--target', formTargetId, '--no-launch', '--json'], { home: fakeHome });
      assert.notEqual(blockedNoToken.exitCode, 0);
      assert.match(String(blockedNoToken.data.blocked_by || ''), /approval|submit/i);
      assert.equal(postHits, 0);

      // 10c. Issue one-time application-bound approval via production `approve-submit` with test-only interactivePromptImpl
      const liveOpts = {
        home: fakeHome,
        allowLoopbackNav: true,
        sleepImpl: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 250))),
      };
      let approvalPrompt = '';
      const apprRes = await runCdpCli(ws, [
        'approve-submit',
        '--job-id', canonicalJobId,
        '--company', 'Acme Cloud',
        '--cv-file', tailoredPdfAbs,
        '--url', jobUrl,
        '--selector', '#submit_app',
        '--port', String(cdpPort),
        '--target', formTargetId,
        '--no-launch',
        '--json',
      ], {
        ...liveOpts,
        interactivePromptImpl: async ({ expectedPhrase, promptText }) => {
          approvalPrompt = promptText;
          return expectedPhrase;
        },
      });
      assert.equal(apprRes.exitCode, 0, JSON.stringify(apprRes.data));
      assert.match(approvalPrompt, /WARNING: FINAL JOB APPLICATION SUBMISSION/i);
      assert.match(approvalPrompt, /Acme Cloud/);
      assert.match(apprRes.data.form_state_sha256 || '', /^[0-9a-f]{64}$/);

      // 10d. Tampering with live DOM after approval invalidates approval token!
      await runCdpCli(ws, ['fill', '#full_name', 'Post-Approval Tamper', '--port', String(cdpPort), '--target', formTargetId, '--no-launch', '--json'], liveOpts);
      const tamperedClick = await runCdpCli(ws, [
        'click', '#submit_app',
        '--approval-token', apprRes.data.approval_token,
        '--port', String(cdpPort),
        '--target', formTargetId,
        '--no-launch',
        '--json',
      ], liveOpts);
      assert.equal(tamperedClick.exitCode, 1);
      assert.equal(tamperedClick.data.blocked_by, 'approval_form_state_changed');
      assert.equal(postHits, 0);

      // Restore approved value -> --- Step 11: User-Initiated Final Submission ---
      await runCdpCli(ws, ['fill', '#full_name', 'Nadia Mansour', '--port', String(cdpPort), '--target', formTargetId, '--no-launch', '--json'], liveOpts);
      const submitClick = await runCdpCli(ws, [
        'click', '#submit_app',
        '--approval-token', apprRes.data.approval_token,
        '--port', String(cdpPort),
        '--target', formTargetId,
        '--no-launch',
        '--json',
      ], liveOpts);
      assert.equal(submitClick.exitCode, 0, JSON.stringify(submitClick.data));
      assert.equal(submitClick.data.submitted, true);
      assert.equal(submitClick.data.receipt_verified, true);
      assert.equal(postHits, 1, 'Mock ATS must receive exactly 1 final submission');
      assert.ok(lastPostBody.includes('Nadia+Mansour') || lastPostBody.includes('Nadia%20Mansour'));

      // 11b. Reusing the exact same approval token MUST fail closed!
      const reuseCheck = verifyAndConsumeSubmitApproval(ws, {
        approvalToken: apprRes.data.approval_token,
        url: jobUrl,
        selector: '#submit_app',
        formStateSha256: apprRes.data.form_state_sha256,
      });
      assert.equal(reuseCheck.ok, false);
      assert.equal(reuseCheck.blocked_by, 'approval_already_used');

      // --- Step 12: Post-Submit Receipt Capture & Uncertain Non-Promotion (P1.6) ---
      // Verify uncertain / generic page NEVER becomes confirmed success
      const uncertainEval = evaluatePostSubmitReceipt({
        url: jobUrl,
        title: 'Acme Cloud',
        text: 'Done',
        buttons: [],
        validation_errors: [],
      }, { expectedUrl: jobUrl, userSubmitted: true });
      assert.notEqual(uncertainEval.outcome, 'submitted_confirmed');
      assert.equal(uncertainEval.confirmed, false);

      // Capture the REAL confirmation page from headless Chrome CDP!
      const receiptRes = await capturePostSubmitReceipt(ws, {
        id: triageId,
        port: cdpPort,
        allowLoopback: true,
        userSubmitted: true,
      }, { home: fakeHome, nowIso: t2 });

      assert.equal(receiptRes.ok, true, receiptRes.reason || JSON.stringify(receiptRes));
      assert.equal(receiptRes.outcome, 'submitted_confirmed');
      assert.equal(receiptRes.confirmed, true);
      assert.equal(receiptRes.application_id, canonicalAppId, 'Same canonical application_id must be preserved through receipt capture');
      assert.equal(receiptRes.receipt.confirmation_reference, 'ACME-E2E-7714');
      assert.equal(receiptRes.submission_authorized, false);
      assert.equal(receiptRes.auto_submit, false);
      assert.equal(postHits, 1, 'Receipt capture must NEVER resubmit');

      // Redaction check on stored receipt file
      const storedReceiptRaw = fs.readFileSync(path.join(ws, receiptRes.receipt_path), 'utf8');
      assert.equal(storedReceiptRaw.includes('nadia.mansour@example.org'), false, 'Private email must be redacted in stored receipt');
      assert.equal(storedReceiptRaw.includes('sk_live_e2e_secret_token_99887766'), false, 'Bearer token must be redacted in stored receipt');

      // Duplicate receipt capture prevention
      const dupReceiptRes = await capturePostSubmitReceipt(ws, {
        id: triageId,
        port: cdpPort,
        allowLoopback: true,
        userSubmitted: true,
      }, { home: fakeHome, nowIso: t3 });
      assert.equal(dupReceiptRes.ok, true);
      assert.equal(dupReceiptRes.duplicate_prevented, true, 'Identical post-submit capture must not create duplicate receipts');

      // --- Step 13: Application Ledger & Triage Lifecycle Synchronization + Interruption Recovery (P1.6) ---
      const ledgerRecords = JSON.parse(fs.readFileSync(path.join(ws, 'logs', 'applications-log.json'), 'utf8'));
      const acmeLedgerRows = ledgerRecords.filter(r => r.application_id === canonicalAppId);
      assert.equal(acmeLedgerRows.length, 1, 'Exactly one canonical ledger record must exist for the application');
      assert.equal(acmeLedgerRows[0].status, 'applied');
      assert.equal(acmeLedgerRows[0].provenance?.receipt_verified, true);
      assert.ok(acmeLedgerRows[0].applied_at);

      const syncedTriage = getTriageJob(ws, triageId, { home: fakeHome });
      assert.equal(syncedTriage.triage_state, 'applied');
      assert.equal(syncedTriage.best_submission_outcome, 'submitted_confirmed');
      assert.equal(syncedTriage.linked_application_id, canonicalAppId);

      const syncedPkg = readPreparationPackage(ws, folderRel, { home: fakeHome });
      assert.equal(syncedPkg.manifest.application_id, canonicalAppId);
      assert.equal(syncedPkg.manifest.best_submission_outcome, 'submitted_confirmed');

      // Simulate interrupted partial sync & verify idempotent recovery
      const journalPath = getSyncJournalPath(ws, folderRel);
      fs.writeFileSync(journalPath, JSON.stringify({
        schema_version: '1.0',
        status: 'in_progress',
        triage_id: triageId,
        application_id: canonicalAppId,
        job_id: canonicalJobId,
        folder_rel: folderRel,
        receipt_record: receiptRes.receipt,
        receipt_rel_path: receiptRes.receipt_path,
        attempts_count: 1,
        best_outcome: 'submitted_confirmed',
        updated_at: t3,
      }, null, 2) + '\n', 'utf8');
      const recoverRes = recoverPendingPostSubmitSync(ws, triageId, { home: fakeHome, nowIso: t3 });
      assert.equal(recoverRes.ok, true);
      assert.equal(recoverRes.recovered, true);
      assert.equal(fs.existsSync(journalPath), false, 'Recovery must clear pending sync journal');
      const postRecoverLedger = JSON.parse(fs.readFileSync(path.join(ws, 'logs', 'applications-log.json'), 'utf8'));
      assert.equal(postRecoverLedger.filter(r => r.application_id === canonicalAppId).length, 1, 'Recovery must not duplicate ledger rows');

      // --- Step 14: Local Follow-Up Tracking & Mission Control Consistency (P1.6) ---
      const initialFollowUp = readApplicationFollowUp(ws, folderRel, { home: fakeHome, nowIso: t3 });
      assert.equal(initialFollowUp.exists, true);
      assert.equal(initialFollowUp.follow_up.follow_up_date_source, 'user_rule_preferences');
      assert.equal(initialFollowUp.follow_up.suggested_follow_up_date.startsWith('2026-11-27'), true);

      const postponed = updateApplicationFollowUp(ws, {
        id: triageId,
        status: 'postponed',
        postponeDays: 5,
        userNotes: 'Recruiter replied, waiting on technical screen scheduling.',
        nextPlannedAction: 'Check back if no invite by Dec 2',
      }, { home: fakeHome, nowIso: t3 });
      assert.equal(postponed.ok, true);
      assert.equal(postponed.follow_up.follow_up_status, 'postponed');

      const completedFu = updateApplicationFollowUp(ws, {
        id: triageId,
        status: 'completed',
        userNotes: 'Interview scheduled for next week.',
      }, { home: fakeHome, nowIso: t4 });
      assert.equal(completedFu.ok, true);
      assert.equal(completedFu.follow_up.follow_up_status, 'completed');

      const overview = computePostSubmitOverview(ws, { home: fakeHome, nowIso: t4 });
      assert.equal(overview.counts.confirmed_submissions, 1);
      assert.equal(overview.counts.unconfirmed_submissions, 0);
      assert.equal(overview.counts.failed_or_uncertain_attempts, 0);
      assert.equal(overview.counts.follow_ups_total, 1);
      assert.equal(overview.counts.follow_ups_due, 0);
      assert.equal(overview.auto_submit, false);
      assert.equal(overview.auto_follow_up_send, false);
      assert.equal(JSON.stringify(overview).includes('nadia.mansour@example.org'), false, 'Mission Control overview must stay PII-free');

      // Final original CV immutability verification
      assert.equal(sha256File(origPdfPath), originalPdfSha, 'Original CV must remain byte-for-byte identical across the entire E2E workflow');
    } finally {
      if (chrome) await chrome.close();
      await new Promise((resolve) => mockServer.close(() => resolve()));
      try { fs.rmSync(ws, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
      try { fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
    }
  });
});

test('2. Cross-process Chrome test lock recovers stale dead-PID locks and always releases after failure', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p17-lock-'));
  const customLock = path.join(tmpDir, 'test-chrome.lock');
  try {
    // Seed a stale lock referencing an impossible dead PID
    fs.writeFileSync(customLock, JSON.stringify({
      pid: 999999999,
      nonce: 'dead-pid-nonce',
      label: 'crashed-worker',
      acquired_at: '2020-01-01T00:00:00.000Z',
      acquired_ms: 1,
    }), 'utf8');

    // Lock must recover the dead-PID lock, run, throw, and still release the lock cleanly
    await assert.rejects(
      () => withChromeTestLock('failing-test', async () => {
        assert.equal(fs.existsSync(customLock), true);
        throw new Error('simulated_e2e_failure');
      }, { lockPath: customLock, cooldownMs: 0 }),
      /simulated_e2e_failure/,
    );
    assert.equal(fs.existsSync(customLock), false, 'Lock must be released even when the test body throws');

    // Subsequent acquisition succeeds immediately
    let ran = false;
    await withChromeTestLock('followup-test', async () => { ran = true; }, { lockPath: customLock, cooldownMs: 0 });
    assert.equal(ran, true);
    assert.equal(fs.existsSync(customLock), false);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
