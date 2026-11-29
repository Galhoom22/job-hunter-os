import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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
  upsertDiscoveredJobs,
  setTriageDecision,
  startApplicationPreparation,
  reviewAndCorrectTriagePreparation,
} = await import(pathToFileURL(path.join(BIN_DIR, 'job-triage.mjs')).href);

const {
  verifyGuidedFillPreflight,
  loadGuidedFillFacts,
  mapFormFieldsToCandidateFacts,
  selectReviewedCvArtifactForUpload,
  readGuidedFillState,
  saveGuidedFillFieldOverrides,
  runGuidedFormFill,
} = await import(pathToFileURL(path.join(BIN_DIR, 'guided-fill.mjs')).href);

const {
  runCdpCli,
  closeCdpBrowser,
} = await import(pathToFileURL(path.join(BIN_DIR, 'cdp-ops.mjs')).href);

const { detectHeadlessBrowser } = await import(pathToFileURL(path.join(BIN_DIR, 'core-ops.mjs')).href);
const { startUiServer } = await import(pathToFileURL(path.join(BIN_DIR, 'ui-server.mjs')).href);

function makeTempWs(prefix = 'veycraft-p15-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, 'context'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.copyFileSync(path.join(PACKAGE_ROOT, 'config', 'guardrails.yaml'), path.join(dir, 'config', 'guardrails.yaml'));
  fs.copyFileSync(path.join(PACKAGE_ROOT, 'config', 'invariants.txt'), path.join(dir, 'config', 'invariants.txt'));
  return dir;
}

function writeFullCandidateWorkspace(ws, { answersVerified = true, resumeVerified = true } = {}) {
  fs.writeFileSync(
    path.join(ws, 'context', 'profile.md'),
    [
      '# Candidate Profile',
      'Full Name: Nadia Mansour',
      'Email: nadia.mansour@example.org',
      'Phone: +20 100 222 3344',
      'Location: Cairo, Egypt',
      'LinkedIn: https://linkedin.com/in/nadia-mansour',
      'GitHub: https://github.com/nadia-dev',
      'Portfolio: https://nadia-dev.example',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'cv.md'),
    [
      '# Senior Backend Node.js & TypeScript Engineer',
      'Skills: Node.js, TypeScript, PostgreSQL, Redis',
      '## Experience',
      '### Senior Backend Engineer — PayFlow (2022-01 – Present)',
      '- Built Node.js settlement APIs cutting p95 latency by 38%.',
      '## Education',
      '- B.Sc. Computer Science, Cairo University (2019)',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'resume-data.json'),
    JSON.stringify({
      schema_version: '1.0',
      headline: 'Senior Backend Node.js & TypeScript Engineer',
      summary: 'Backend engineer specializing in Node.js and PostgreSQL.',
      github_url: 'https://github.com/nadia-dev',
      linkedin_url: 'https://linkedin.com/in/nadia-mansour',
      skills_order: ['Node.js', 'TypeScript', 'PostgreSQL', 'Redis'],
      skills_with_years: { 'Node.js': 6, TypeScript: 5, PostgreSQL: 5 },
      experience: [
        {
          title: 'Senior Backend Engineer',
          company: 'PayFlow',
          start_date: '2022-01',
          end_date: 'Present',
          is_current: true,
          bullets: ['Built Node.js settlement APIs cutting p95 latency by 38%.'],
        },
      ],
      education: [{ degree: 'B.Sc. Computer Science', institution: 'Cairo University', end_date: '2019' }],
      fact_provenance: {
        source: 'context/cv.md',
        owner_verified: resumeVerified,
        verified_facts: ['6 years backend engineering'],
        inferred_facts: resumeVerified ? [] : ['Inferred seniority: senior'],
        missing_info: [],
      },
    }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'form-answers.yaml'),
    [
      `owner_verified: ${answersVerified ? 'true' : 'false'}`,
      'questions:',
      '  - match: ["require sponsorship", "visa sponsorship"]',
      '    answer: "No"',
      '  - match: ["expected salary", "salary expectation"]',
      '    answer: "120000"',
      '  - match: ["notice period", "start date"]',
      '    answer: "30 days"',
      '  - match: ["school", "university"]',
      '    answer: "REPLACE_WITH_YOUR_UNIVERSITY_NAME"',
      'skills_years:',
      '  Node.js: 6',
      '  TypeScript: 5',
    ].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'preferences.yaml'),
    'min_match_score: 7\nwork_mode: remote\nremote_ok: true\ncurrency: USD\nmin_salary: 100000\n',
    'utf8',
  );
}

function setupReviewedJob(ws, {
  company = 'Acme Cloud',
  title = 'Senior Backend Engineer',
  url = 'https://boards.greenhouse.io/acmecloud/jobs/554433',
  withPdf = true,
} = {}) {
  const up = upsertDiscoveredJobs(ws, [
    {
      title,
      company,
      url,
      location: 'Remote',
      required_skills: ['Node.js', 'TypeScript', 'PostgreSQL'],
      description: 'Required: Node.js, TypeScript, PostgreSQL.',
    },
  ]);
  const triageId = up.touched_ids[0];
  setTriageDecision(ws, { id: triageId, decision: 'shortlisted' });
  const fakePdfRenderer = ({ pdfPath }) => {
    fs.writeFileSync(pdfPath, '%PDF-1.4\n' + '0'.repeat(240) + '\n%%EOF\n', 'utf8');
  };
  startApplicationPreparation(
    ws,
    { id: triageId, generatePdf: withPdf },
    withPdf ? { renderPdfImpl: fakePdfRenderer } : { detectBrowserImpl: () => null },
  );
  const rev = reviewAndCorrectTriagePreparation(
    ws,
    { id: triageId, markReviewed: true, generatePdf: withPdf },
    withPdf ? { renderPdfImpl: fakePdfRenderer } : { detectBrowserImpl: () => null },
  );
  return { triageId, rev };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function rawHttpRequest(port, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: { Host: `127.0.0.1:${port}`, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('1. Preflight enforces reviewed-package requirement and blocks application identity mismatches fail-closed', () => {
  const ws = makeTempWs();
  try {
    writeFullCandidateWorkspace(ws);

    // Job with UNREVIEWED package -> must block with reviewed_package_required
    const up = upsertDiscoveredJobs(ws, [
      {
        title: 'Senior Backend Engineer',
        company: 'GateKeep Corp',
        url: 'https://boards.greenhouse.io/gatekeep/jobs/10101',
        location: 'Remote',
        required_skills: ['Node.js', 'TypeScript'],
        description: 'Node.js and TypeScript role.',
      },
    ]);
    const triageId = up.touched_ids[0];
    setTriageDecision(ws, { id: triageId, decision: 'shortlisted' });
    startApplicationPreparation(ws, { id: triageId });

    const preUnreviewed = verifyGuidedFillPreflight(ws, {
      id: triageId,
      activeSnapshot: { url: 'https://boards.greenhouse.io/gatekeep/jobs/10101', title: 'GateKeep Corp - Senior Backend Engineer', fields: [] },
    });
    assert.equal(preUnreviewed.ok, false);
    assert.equal(preUnreviewed.code, 'reviewed_package_required');

    // Mark reviewed -> now mismatching URL MUST fail closed with application_identity_mismatch
    reviewAndCorrectTriagePreparation(ws, { id: triageId, markReviewed: true });
    const preWrongUrl = verifyGuidedFillPreflight(ws, {
      id: triageId,
      activeSnapshot: { url: 'https://boards.greenhouse.io/othercompany/jobs/99999', title: 'OtherCompany - Frontend', fields: [] },
    });
    assert.equal(preWrongUrl.ok, false);
    assert.equal(preWrongUrl.code, 'application_identity_mismatch');

    // Matching URL passes preflight cleanly
    const preOk = verifyGuidedFillPreflight(ws, {
      id: triageId,
      activeSnapshot: { url: 'https://boards.greenhouse.io/gatekeep/jobs/10101?utm_source=linkedin', title: 'GateKeep Corp', fields: [] },
    });
    assert.equal(preOk.ok, true);
    assert.equal(preOk.page_identity.match_type, 'exact_canonical_url');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('2. Field mapper separates verified/inferred/unverified answers, leaves unknown questions blank, blocks non-editable/submit/password controls, and selects only reviewed CV', () => {
  const ws = makeTempWs();
  try {
    // answersVerified = false -> sensitive legal/salary answers must NOT auto-fill!
    writeFullCandidateWorkspace(ws, { answersVerified: false, resumeVerified: false });
    const { triageId, rev } = setupReviewedJob(ws, { withPdf: false });

    const facts = loadGuidedFillFacts(ws);
    const fields = [
      { selector: '#first_name', tag: 'input', type: 'text', label: 'First Name', required: true },
      { selector: '#email', tag: 'input', type: 'email', label: 'Email Address', required: true },
      { selector: '#company', tag: 'input', type: 'text', label: 'Current Company', required: false },
      { selector: '#sponsorship', tag: 'select', type: 'select', label: 'Will you require visa sponsorship?', required: true },
      { selector: '#salary', tag: 'input', type: 'number', label: 'Expected Salary (USD)', required: false },
      { selector: '#custom_q', tag: 'textarea', type: 'textarea', label: 'Why do you want to join our satellite telemetry team?', required: true },
      { selector: '#password', tag: 'input', type: 'password', label: 'Account Password', required: true },
      { selector: '#website_url_honeypot', tag: 'input', type: 'text', name: 'website_url_honeypot', label: 'Website', required: false },
      { selector: '#submit_app', tag: 'button', type: 'submit', label: 'Submit Application', required: false },
      { selector: '#resume_pdf', tag: 'input', type: 'file', label: 'Resume / CV', accept: '.pdf,.doc,.docx', required: true },
      { selector: '#resume_html', tag: 'input', type: 'file', label: 'Resume (HTML accepted)', accept: '.pdf,.html', required: false },
    ];

    const mapped = mapFormFieldsToCandidateFacts({
      fields,
      facts,
      root: ws,
      pkg: { manifest: rev.package.manifest },
    });
    const bySel = Object.fromEntries(mapped.map(m => [m.selector, m]));

    // Verified contact info maps cleanly
    assert.equal(bySel['#first_name'].proposed_value, 'Nadia');
    assert.equal(bySel['#first_name'].verification, 'verified');
    assert.equal(bySel['#email'].proposed_value, 'nadia.mansour@example.org');

    // Unverified resume-data company is explicitly labeled `inferred` and flagged for user confirmation
    assert.equal(bySel['#company'].proposed_value, 'PayFlow');
    assert.equal(bySel['#company'].verification, 'inferred');
    assert.equal(bySel['#company'].requires_user_input, true);

    // Sensitive sponsorship & salary blocked because form-answers.yaml has owner_verified: false
    assert.equal(bySel['#sponsorship'].fillable, false);
    assert.equal(bySel['#sponsorship'].proposed_value, null);
    assert.equal(bySel['#salary'].fillable, false);

    // Unknown custom question remains strictly blank
    assert.equal(bySel['#custom_q'].fillable, false);
    assert.equal(bySel['#custom_q'].proposed_value, null);
    assert.equal(bySel['#custom_q'].requires_user_input, true);

    // Password, honeypot, and submit controls strictly blocked
    assert.equal(bySel['#password'].fillable, false);
    assert.equal(bySel['#website_url_honeypot'].fillable, false);
    assert.equal(bySel['#submit_app'].fillable, false);

    // PDF-only file input refuses to attach original CV when resume.pdf wasn't generated
    assert.equal(bySel['#resume_pdf'].fillable, false);
    assert.match(bySel['#resume_pdf'].skip_reason, /refusing to attach original CV/i);

    // HTML-accepting input attaches ONLY the job-specific reviewed resume.html inside manifest.folder_rel
    assert.equal(bySel['#resume_html'].fillable, true);
    assert.equal(bySel['#resume_html'].upload_artifact.filename, 'resume.html');
    assert.ok(bySel['#resume_html'].upload_artifact.rel_path.startsWith(rev.package.folder_rel));

    // Verify selectReviewedCvArtifactForUpload refuses any artifact outside package folder
    const badPkg = { manifest: { folder_rel: rev.package.folder_rel, artifacts: { resume_pdf: 'context/cv.md' } } };
    const badSelect = selectReviewedCvArtifactForUpload(ws, badPkg, '.pdf');
    assert.equal(badSelect.ok, false);

    // Overrides never store passwords or tokens
    const ov = saveGuidedFillFieldOverrides(ws, {
      id: triageId,
      overrides: { '#custom_q': 'Verified interest in distributed APIs.', password: 'should-never-be-saved', otp_code: '123456' },
    });
    assert.equal(ov.field_overrides['#custom_q'], 'Verified interest in distributed APIs.');
    assert.equal(ov.field_overrides.password, undefined);
    assert.equal(ov.field_overrides.otp_code, undefined);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('3. Detects read-back mismatches, invalidates stale verification on form change, handles auth handoff & resume, and prevents duplicate fills/uploads', async () => {
  const ws = makeTempWs();
  try {
    writeFullCandidateWorkspace(ws, { answersVerified: true, resumeVerified: true });
    const { triageId, rev } = setupReviewedJob(ws, { withPdf: true });
    const jobUrl = 'https://boards.greenhouse.io/acmecloud/jobs/554433';

    // Step A: Page hits login wall -> pauses cleanly without attempting bypass
    const authRes = await runGuidedFormFill(ws, { id: triageId }, {
      cdpRunnerImpl: async () => ({
        exitCode: 0,
        data: {
          ok: true,
          url: 'https://boards.greenhouse.io/login',
          title: 'Sign In',
          auth_or_challenge_detected: 'login_wall',
          fields: [],
        },
      }),
    });
    assert.equal(authRes.ok, false);
    assert.equal(authRes.status, 'paused_auth_required');
    assert.equal(authRes.submission_authorized, false);

    // Step B: User signs in -> resume guided fill; mock form alters phone value to trigger mismatch detection
    const cdpCalls = [];
    let filledState = {
      '#email': '',
      '#phone': '',
      '#resume': [],
      '#custom_q': '',
    };
    const mockCdp = async (argv) => {
      cdpCalls.push(argv);
      const sub = argv[0];
      if (sub === 'snapshot') {
        return {
          exitCode: 0,
          data: {
            ok: true,
            url: jobUrl,
            title: 'Acme Cloud - Senior Backend Engineer',
            fields: [
              { selector: '#email', tag: 'input', type: 'email', label: 'Email', value: filledState['#email'], required: true },
              { selector: '#phone', tag: 'input', type: 'tel', label: 'Phone', value: filledState['#phone'], required: false },
              { selector: '#resume', tag: 'input', type: 'file', label: 'Resume', accept: '.pdf', files: filledState['#resume'], value: filledState['#resume'].join(','), required: true },
              { selector: '#custom_q', tag: 'textarea', type: 'textarea', label: 'Describe your favorite distributed system', value: filledState['#custom_q'], required: true },
            ],
            validation_errors: [],
          },
        };
      }
      if (sub === 'upload') {
        filledState[argv[1]] = [path.basename(argv[2])];
        return { exitCode: 0, data: { ok: true, method: 'DOM.setFileInputFiles' } };
      }
      if (sub === 'fill') {
        // Simulate site truncating/altering #phone value on read-back!
        filledState[argv[1]] = argv[1] === '#phone' ? 'INVALID-FORMAT' : argv[2];
        return { exitCode: 0, data: { ok: true, method: 'cdp_insert_text' } };
      }
      throw new Error(`Unexpected CDP command in non-submitting guided fill: ${sub}`);
    };

    const resumed = await runGuidedFormFill(ws, { id: triageId }, { cdpRunnerImpl: mockCdp });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.review.resumed_from_auth_handoff, true);
    assert.equal(resumed.submission_authorized, false);
    assert.equal(resumed.submitted, false);
    assert.equal(cdpCalls.some(c => c[0] === 'click'), false, 'Guided fill must NEVER invoke cdp click');
    assert.equal(resumed.review.attached_cv.filename, 'resume.pdf');
    assert.equal(resumed.review.attached_cv.verified_in_dom, true);
    assert.equal(resumed.review.mismatches.length, 1, 'Altered phone read-back must be flagged as mismatch');
    assert.equal(resumed.review.mismatches[0].selector, '#phone');
    assert.equal(resumed.review.unanswered_questions.length, 1);

    // Step C: Re-running guided fill skips already-filled #email and already-attached #resume (no duplicate upload/fill!)
    cdpCalls.length = 0;
    const secondRun = await runGuidedFormFill(ws, { id: triageId }, { cdpRunnerImpl: mockCdp });
    assert.equal(cdpCalls.filter(c => c[0] === 'upload').length, 0, 'Must NOT duplicate CV upload when already attached');
    assert.equal(cdpCalls.filter(c => c[0] === 'fill' && c[1] === '#email').length, 0, 'Must NOT duplicate fill on already-matching email');
    const emailRow = secondRun.review.populated_fields.find(f => f.selector === '#email');
    assert.equal(emailRow.skipped_already_filled, true);

    // Step D: External form change invalidates stale read-back verification immediately
    const staleCheck = readGuidedFillState(ws, rev.package.folder_rel, {
      liveSnapshot: {
        url: jobUrl,
        fields: [
          { selector: '#email', tag: 'input', type: 'email', label: 'Email', value: 'someone-else@changed.example', required: true },
          { selector: '#phone', tag: 'input', type: 'tel', label: 'Phone', value: 'INVALID-FORMAT', required: false },
        ],
      },
    });
    assert.equal(staleCheck.read_back_stale, true);
    assert.equal(staleCheck.state.status, 'review_stale_form_changed');
    assert.equal(staleCheck.state.submission_authorized, false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('4. Real local mock browser E2E: fills verified fields, attaches reviewed PDF, never submits or presses Enter, and keeps P0 approval gate mandatory', async (t) => {
  const browserBin = detectHeadlessBrowser();
  if (!browserBin) {
    t.skip('No local Chrome/Chromium/Edge binary available for live CDP E2E');
    return;
  }

  const ws = makeTempWs('veycraft-p15-e2e-');
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p15-home-'));
  writeFullCandidateWorkspace(ws, { answersVerified: true, resumeVerified: true });

  // Local mock job application page with form submit trap, Enter trap, honeypot, password, file upload & custom question
  let serverSubmissions = 0;
  const mockServer = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/apply-submit') {
      serverSubmissions++;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('SUBMITTED');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Acme Cloud — Senior Backend Engineer Application</title></head>
<body>
  <h1>Acme Cloud — Senior Backend Engineer</h1>
  <form id="app-form" method="POST" action="/apply-submit">
    <label for="full_name">Full Name</label>
    <input id="full_name" name="full_name" type="text" required />

    <label for="email">Email Address</label>
    <input id="email" name="email" type="email" required />

    <label for="phone">Phone Number</label>
    <input id="phone" name="phone" type="tel" />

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

    <label for="custom_motivation">Tell us about an open-source protocol you authored</label>
    <textarea id="custom_motivation" name="custom_motivation" required></textarea>

    <label for="account_password">Portal Password</label>
    <input id="account_password" name="account_password" type="password" />

    <input id="website_url_honeypot" name="website_url_honeypot" type="text" style="display:none" tabindex="-1" aria-hidden="true" />

    <button id="submit_app" type="submit">Submit Application</button>
  </form>
  <div id="submit_counter">0</div>
  <script>
    window.__submitCount = 0;
    document.getElementById('app-form').addEventListener('submit', (e) => {
      e.preventDefault();
      window.__submitCount++;
      document.getElementById('submit_counter').textContent = String(window.__submitCount);
    });
  </script>
</body>
</html>`);
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockPort = mockServer.address().port;
  const mockAppUrl = `http://127.0.0.1:${mockPort}/jobs/acmecloud/senior-backend-engineer`;

  await withChromeTestLock('guided-fill-e2e', async () => {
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
      const { triageId } = setupReviewedJob(ws, {
        company: 'Acme Cloud',
        title: 'Senior Backend Engineer',
        url: mockAppUrl,
        withPdf: true,
      });

      // 1. Open mock job application page in isolated headless Chrome CDP
      const openRes = await runCdpCli(ws, [
        'open', mockAppUrl,
        '--port', String(cdpPort),
        '--no-launch',
        '--json',
      ], { home: fakeHome, allowLoopbackNav: true });
      assert.equal(openRes.exitCode, 0, openRes.lines?.join('\n'));

      // 2. Run Guided Form-Fill against the real Chrome CDP tab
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
      assert.equal(serverSubmissions, 0, 'Mock server must NEVER receive a form submission');

      const rv = fillRes.review;
      assert.equal(rv.mismatches.length, 0, `Expected 0 read-back mismatches, got: ${JSON.stringify(rv.mismatches)}`);
      assert.equal(rv.attached_cv.filename, 'resume.pdf');
      assert.equal(rv.attached_cv.verified_in_dom, true, 'Uploaded reviewed resume.pdf must be verified in live DOM');

      const bySel = Object.fromEntries(rv.populated_fields.map(f => [f.selector, f]));
      assert.equal(bySel['#full_name'].read_back_value, 'Nadia Mansour');
      assert.equal(bySel['#email'].read_back_value, 'nadia.mansour@example.org');
      assert.equal(bySel['#linkedin'].read_back_value, 'https://linkedin.com/in/nadia-mansour');
      assert.equal(bySel['#current_company'].read_back_value, 'PayFlow');
      assert.equal(bySel['#sponsorship'].read_back_value, 'No');
      assert.equal(bySel['#salary'].read_back_value, '120000');

      // Unknown custom question stayed strictly blank
      assert.ok(rv.unanswered_questions.some(q => q.selector === '#custom_motivation'));

      // Confirm live DOM submit counter is strictly "0" (Submit button never clicked, Enter never submitted)
      const submitCountEval = await runCdpCli(ws, [
        'eval', "document.querySelector('#submit_counter')?.textContent",
        '--port', String(cdpPort),
        '--no-launch',
        '--json',
      ], { home: fakeHome });
      assert.equal(submitCountEval.exitCode, 0, submitCountEval.lines?.join('\n'));
      assert.equal(String(submitCountEval.data.result).trim(), '0', 'Form submit event must NEVER fire during guided fill');

      // Confirm honeypot and password fields stayed strictly blank in live DOM
      const hpEval = await runCdpCli(ws, [
        'eval', "document.querySelector('#website_url_honeypot')?.value",
        '--port', String(cdpPort),
        '--no-launch',
        '--json',
      ], { home: fakeHome });
      assert.equal(hpEval.exitCode, 0);
      assert.equal(String(hpEval.data.result || ''), '', 'Honeypot field must remain strictly blank');

      // Confirm P0 per-application human approval gate STILL blocks clicking #submit_app without an explicit approval token!
      const blockedDryRun = await runCdpCli(ws, [
        'click', '#submit_app',
        '--port', String(cdpPort),
        '--no-launch',
        '--json',
      ], { home: fakeHome });
      assert.notEqual(blockedDryRun.exitCode, 0, 'Final submit click under dry_run MUST remain blocked');
      assert.equal(blockedDryRun.data.blocked_by, 'dry_run');

      // Even when dry_run is disabled, clicking #submit_app without a per-application approval token MUST still fail closed!
      const grPath = path.join(ws, 'config', 'guardrails.yaml');
      fs.writeFileSync(grPath, fs.readFileSync(grPath, 'utf8').replace(/^dry_run:\s*true/im, 'dry_run: false'), 'utf8');
      const blockedClick = await runCdpCli(ws, [
        'click', '#submit_app',
        '--port', String(cdpPort),
        '--no-launch',
        '--json',
      ], { home: fakeHome });
      assert.notEqual(blockedClick.exitCode, 0, 'Final submit click without per-application approval token MUST remain blocked');
      assert.match(String(blockedClick.data.blocked_by || ''), /approval|submit/i);
    } finally {
      if (chrome) await chrome.close();
      await new Promise((resolve) => mockServer.close(() => resolve()));
      try { fs.rmSync(ws, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore transient Windows Chrome profile handle release */ }
      try { fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
    }
  });
});

test('5. Mission Control UI endpoints & CLI `veycraft assist --review-only` expose Guided Pre-Submit Review safely', async (t) => {
  const ws = makeTempWs();
  writeFullCandidateWorkspace(ws, { answersVerified: true, resumeVerified: true });
  const { triageId } = setupReviewedJob(ws, { withPdf: true });
  const jobUrl = 'https://boards.greenhouse.io/acmecloud/jobs/554433';

  // Populate guided-fill state via dry-run mock
  await runGuidedFormFill(ws, { id: triageId, dryRun: true }, {
    cdpRunnerImpl: async () => ({
      exitCode: 0,
      data: {
        ok: true,
        url: jobUrl,
        title: 'Acme Cloud — Senior Backend Engineer',
        fields: [
          { selector: '#email', tag: 'input', type: 'email', label: 'Email', value: 'nadia.mansour@example.org', required: true },
          { selector: '#custom_q', tag: 'textarea', type: 'textarea', label: 'Why Acme Cloud?', value: '', required: true },
        ],
      },
    }),
  });

  const handle = await startUiServer({ root: ws, source: PACKAGE_ROOT, port: 0, openBrowser: false });
  t.after(async () => {
    await handle.close();
    fs.rmSync(ws, { recursive: true, force: true });
  });

  // GET /api/triage/guided-fill returns full review screen
  const res = await rawHttpRequest(handle.port, `/api/triage/guided-fill?id=${encodeURIComponent(triageId)}`);
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.exists, true);
  assert.equal(body.submission_authorized, false);
  assert.equal(body.review.company, 'Acme Cloud');
  assert.equal(body.review.unanswered_questions.length, 1);

  // Cross-origin POST /api/triage/guided-fill/overrides blocked with 403
  const badOrigin = await rawHttpRequest(handle.port, '/api/triage/guided-fill/overrides', {
    method: 'POST',
    headers: { Origin: 'http://evil.attacker.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: triageId, overrides: { '#custom_q': 'Answer' } }),
  });
  assert.equal(badOrigin.status, 403);

  // Same-origin POST /api/triage/guided-fill/overrides saves override & marks prior read-back stale
  const ovRes = await rawHttpRequest(handle.port, '/api/triage/guided-fill/overrides', {
    method: 'POST',
    headers: { Origin: `http://127.0.0.1:${handle.port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: triageId, overrides: { '#custom_q': 'Strong fit with payment APIs.' } }),
  });
  assert.equal(ovRes.status, 200);
  const ovBody = JSON.parse(ovRes.body);
  assert.equal(ovBody.read_back_stale, true);
  assert.equal(ovBody.submission_authorized, false);

  // CLI subprocess `veycraft assist <id> --review-only --json`
  const cliRes = spawnSync(process.execPath, [CLI_PATH, 'assist', triageId, '--review-only', '--json'], { cwd: ws, encoding: 'utf8' });
  assert.equal(cliRes.status, 0, cliRes.stderr);
  const cliData = JSON.parse(cliRes.stdout);
  assert.equal(cliData.exists, true);
  assert.equal(cliData.submission_authorized, false);
});
