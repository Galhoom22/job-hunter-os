import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LOCAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_DIR = path.join(LOCAL_ROOT, 'bin');
const CLI_PATH = path.join(BIN_DIR, 'cli.mjs');

const {
  upsertDiscoveredJobs,
  setTriageDecision,
  startApplicationPreparation,
  reviewAndCorrectTriagePreparation,
  listTriageJobs,
} = await import(pathToFileURL(path.join(BIN_DIR, 'job-triage.mjs')).href);

const {
  evaluatePostSubmitReceipt,
  capturePostSubmitReceipt,
  recoverPendingPostSubmitSync,
  readSubmissionReceiptsIndex,
  readApplicationFollowUp,
  updateApplicationFollowUp,
  computePostSubmitOverview,
  getSyncJournalPath,
} = await import(pathToFileURL(path.join(BIN_DIR, 'post-submit.mjs')).href);

const {
  runCdpCli,
  closeCdpBrowser,
} = await import(pathToFileURL(path.join(BIN_DIR, 'cdp-ops.mjs')).href);

const { detectHeadlessBrowser } = await import(pathToFileURL(path.join(BIN_DIR, 'core-ops.mjs')).href);
const { startUiServer } = await import(pathToFileURL(path.join(BIN_DIR, 'ui-server.mjs')).href);

function makeTempWs(prefix = 'veycraft-p16-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, 'context'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.copyFileSync(path.join(LOCAL_ROOT, 'config', 'guardrails.yaml'), path.join(dir, 'config', 'guardrails.yaml'));
  fs.copyFileSync(path.join(LOCAL_ROOT, 'config', 'invariants.txt'), path.join(dir, 'config', 'invariants.txt'));
  return dir;
}

function writeCandidateWorkspace(ws, { followUpDaysRule = null } = {}) {
  fs.writeFileSync(
    path.join(ws, 'context', 'profile.md'),
    '# Candidate\nFull Name: Nadia Mansour\nEmail: secret-owner@private.example\nPhone: +20 100 555 8899\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'cv.md'),
    '# Senior Backend Engineer\nSkills: Node.js, TypeScript, PostgreSQL\n- Built settlement APIs cutting latency by 38%.\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'resume-data.json'),
    JSON.stringify({
      schema_version: '1.0',
      headline: 'Senior Backend Engineer',
      summary: 'Node.js and PostgreSQL engineer.',
      skills_order: ['Node.js', 'TypeScript', 'PostgreSQL'],
      skills_with_years: { 'Node.js': 6, TypeScript: 5, PostgreSQL: 5 },
      experience: [{ title: 'Senior Backend Engineer', company: 'PayFlow', start_date: '2022-01', end_date: 'Present', is_current: true, bullets: ['Built settlement APIs cutting latency by 38%.'] }],
      education: [{ degree: 'B.Sc. Computer Science', institution: 'Cairo University', end_date: '2019' }],
      fact_provenance: { source: 'context/cv.md', owner_verified: true, verified_facts: ['6 years backend'], inferred_facts: [], missing_info: [] },
    }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'preferences.yaml'),
    [
      'min_match_score: 7',
      'work_mode: remote',
      'remote_ok: true',
      'currency: USD',
      'min_salary: 90000',
      ...(followUpDaysRule !== null ? [`follow_up_days: ${followUpDaysRule}`] : []),
    ].join('\n') + '\n',
    'utf8',
  );
}

function setupPreparedJob(ws, {
  company = 'Acme Cloud',
  title = 'Senior Backend Engineer',
  url = 'https://boards.greenhouse.io/acmecloud/jobs/777111',
  nowIso = undefined,
} = {}) {
  const timeOpts = nowIso ? { nowIso } : {};
  const up = upsertDiscoveredJobs(ws, [
    {
      title,
      company,
      url,
      location: 'Remote',
      required_skills: ['Node.js', 'TypeScript', 'PostgreSQL'],
      description: 'Required: Node.js, TypeScript, PostgreSQL.',
    },
  ], timeOpts);
  const triageId = up.touched_ids[0];
  setTriageDecision(ws, { id: triageId, decision: 'shortlisted' }, timeOpts);
  startApplicationPreparation(ws, { id: triageId }, timeOpts);
  const rev = reviewAndCorrectTriagePreparation(ws, { id: triageId, markReviewed: true }, timeOpts);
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

test('1. Receipt classifier enforces anti-false-positive rules: confirmed vs false-positive vs explicit failure vs uncertain', () => {
  // 1a. Trustworthy confirmation message + reference number -> submitted_confirmed
  const ok = evaluatePostSubmitReceipt({
    url: 'https://boards.greenhouse.io/acmecloud/jobs/777111/confirmation',
    title: 'Application Submitted — Acme Cloud',
    text: 'Thank you for applying to Acme Cloud! Confirmation Number: ACME-44912. We sent a copy to secret-owner@private.example.',
    buttons: [],
    validation_errors: [],
  }, { userSubmitted: true });
  assert.equal(ok.outcome, 'submitted_confirmed');
  assert.equal(ok.confirmed, true);
  assert.equal(ok.confirmation_reference, 'ACME-44912');
  assert.equal(ok.confirmation_text.includes('secret-owner@private.example'), false, 'PII must be redacted from receipt quote');

  // 1b. False-positive traps MUST NEVER be confirmed!
  const genericSuccess = evaluatePostSubmitReceipt({
    url: 'https://boards.greenhouse.io/acmecloud/jobs',
    title: 'Jobs',
    text: 'Success! Saved.',
    buttons: [],
    validation_errors: [],
  }, { userSubmitted: true, previousUrl: 'https://boards.greenhouse.io/acmecloud/jobs/777111' });
  assert.equal(genericSuccess.outcome, 'submitted_unconfirmed', 'Generic Success/navigation without app confirmation must remain unconfirmed');
  assert.equal(genericSuccess.confirmed, false);

  const navOnlyNoError = evaluatePostSubmitReceipt({
    url: 'https://boards.greenhouse.io/acmecloud/confirmation',
    title: 'Acme Cloud Careers',
    text: 'Explore more open roles across our engineering teams.',
    buttons: [],
    validation_errors: [],
  }, { userSubmitted: true, previousUrl: 'https://boards.greenhouse.io/acmecloud/jobs/777111' });
  assert.equal(navOnlyNoError.outcome, 'submitted_unconfirmed', 'URL navigation alone without confirmation copy/ref must NOT confirm');
  assert.equal(navOnlyNoError.confirmed, false);

  const buttonDisappearedOnly = evaluatePostSubmitReceipt({
    url: 'https://boards.greenhouse.io/acmecloud/jobs/777111',
    title: 'Acme Cloud',
    text: 'Loading...',
    buttons: [],
    validation_errors: [],
  }, { userSubmitted: false });
  assert.equal(buttonDisappearedOnly.outcome, 'submission_uncertain', 'Submit button disappearing alone must be uncertain');

  // 1c. Explicit failure evidence -> submission_failed
  const failed = evaluatePostSubmitReceipt({
    url: 'https://boards.greenhouse.io/acmecloud/jobs/777111',
    title: 'Acme Cloud',
    text: 'Unable to submit application. Please fix the following errors.',
    validation_errors: ['Resume attachment is required'],
    buttons: [{ tag: 'button', type: 'submit', text: 'Submit Application', disabled: false }],
  }, { userSubmitted: true });
  assert.equal(failed.outcome, 'submission_failed');
  assert.equal(failed.confirmed, false);
  assert.ok(failed.failure_evidence.includes('Resume attachment is required'));

  // 1d. Submit button still visible without explicit error -> submission_uncertain
  const uncertain = evaluatePostSubmitReceipt({
    url: 'https://boards.greenhouse.io/acmecloud/jobs/777111',
    title: 'Acme Cloud',
    text: 'Application Form',
    validation_errors: [],
    buttons: [{ tag: 'button', type: 'submit', text: 'Submit Application', disabled: false }],
  }, { userSubmitted: true });
  assert.equal(uncertain.outcome, 'submission_uncertain');
  assert.equal(uncertain.confirmed, false);
});

test('2. Identity mismatch blocked, duplicate receipts prevented, multiple attempts preserved, stronger evidence monotonic, and partial-write sync recovers idempotently', async () => {
  const ws = makeTempWs();
  try {
    writeCandidateWorkspace(ws, { followUpDaysRule: 7 });
    const { triageId, rev } = setupPreparedJob(ws, { nowIso: '2026-11-29T00:30:00.000Z' });
    const jobUrl = 'https://boards.greenhouse.io/acmecloud/jobs/777111';

    // 2a. Wrong company/URL -> blocked with application_identity_mismatch
    const wrongPage = await capturePostSubmitReceipt(ws, {
      id: triageId,
      userSubmitted: true,
      snapshotOverride: {
        url: 'https://boards.greenhouse.io/wrongcompany/jobs/999/confirmation',
        title: 'Thank you for applying to WrongCompany',
        text: 'Thank you for applying to WrongCompany!',
        buttons: [],
        validation_errors: [],
      },
    });
    assert.equal(wrongPage.ok, false);
    assert.equal(wrongPage.code, 'application_identity_mismatch');

    // 2b. Attempt #1: Explicit failure -> preserved, never auto-retried, ledger marked failed
    const att1 = await capturePostSubmitReceipt(ws, {
      id: triageId,
      userSubmitted: true,
      snapshotOverride: {
        url: jobUrl,
        title: 'Acme Cloud — Senior Backend Engineer',
        text: 'Submission failed due to validation error.',
        validation_errors: ['Phone number format invalid'],
        buttons: [{ tag: 'button', type: 'submit', text: 'Submit Application', disabled: false }],
      },
    }, { nowIso: '2026-11-29T01:00:00.000Z' });
    assert.equal(att1.ok, true);
    assert.equal(att1.outcome, 'submission_failed');
    assert.equal(att1.attempt_number, 1);
    assert.equal(att1.retried, false);
    assert.equal(att1.ledger_status, 'failed');

    // 2c. Attempt #2: Partial write interruption mid-sync -> journal left pending -> recovery completes idempotently!
    await assert.rejects(
      () => capturePostSubmitReceipt(ws, {
        id: triageId,
        userSubmitted: true,
        _failAfterSyncStep: 'ledger',
        snapshotOverride: {
          url: `${jobUrl}/confirmation`,
          title: 'Acme Cloud — Application Confirmed',
          text: 'Thank you for applying to Acme Cloud! Confirmation ID: ACM-77889',
          buttons: [],
          validation_errors: [],
        },
      }, { nowIso: '2026-11-29T02:00:00.000Z' }),
      /simulated_partial_sync_after_ledger/,
    );
    assert.equal(fs.existsSync(getSyncJournalPath(ws, rev.package.folder_rel)), true, 'Pending sync journal must exist after partial write');

    // Recovery finishes remaining files (manifest, triage-store, follow-up) idempotently!
    const recovered = recoverPendingPostSubmitSync(ws, triageId, { nowIso: '2026-11-29T02:01:00.000Z' });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.recovered, true);
    assert.equal(fs.existsSync(getSyncJournalPath(ws, rev.package.folder_rel)), false, 'Journal must clear after recovery');

    // Both Attempt #1 (failed) AND Attempt #2 (confirmed) receipts are preserved on disk!
    const idx = readSubmissionReceiptsIndex(ws, rev.package.folder_rel);
    assert.equal(idx.index.attempts_count, 2);
    assert.equal(idx.index.best_outcome, 'submitted_confirmed');
    assert.ok(fs.existsSync(path.join(ws, rev.package.folder_rel, 'receipt-attempt-1.json')));
    assert.ok(fs.existsSync(path.join(ws, rev.package.folder_rel, 'receipt-attempt-2.json')));

    // Triage store + ledger both reflect confirmed `applied` state
    const triageAfter = listTriageJobs(ws);
    assert.equal(triageAfter.items[0].triage_state, 'applied');

    // 2d. Duplicate receipt prevention: capturing identical confirmation again creates ZERO new attempt/file
    const dup = await capturePostSubmitReceipt(ws, {
      id: triageId,
      userSubmitted: true,
      snapshotOverride: {
        url: `${jobUrl}/confirmation`,
        title: 'Acme Cloud — Application Confirmed',
        text: 'Thank you for applying to Acme Cloud! Confirmation ID: ACM-77889',
        buttons: [],
        validation_errors: [],
      },
    }, { nowIso: '2026-11-29T02:05:00.000Z' });
    assert.equal(dup.duplicate_prevented, true);
    assert.equal(dup.attempts_count, 2);

    // 2e. Monotonicity: a subsequent uncertain page observation MUST NEVER downgrade confirmed `applied` evidence!
    const weaker = await capturePostSubmitReceipt(ws, {
      id: triageId,
      userSubmitted: false,
      snapshotOverride: {
        url: jobUrl,
        title: 'Acme Cloud',
        text: 'Blank reloaded tab',
        buttons: [],
        validation_errors: [],
      },
    }, { nowIso: '2026-11-29T02:10:00.000Z' });
    assert.equal(weaker.outcome, 'submission_uncertain');
    assert.equal(weaker.best_outcome, 'submitted_confirmed', 'Stronger confirmed outcome must be preserved');
    assert.equal(weaker.preserved_stronger_evidence, true);
    assert.equal(weaker.ledger_status, 'applied', 'Confirmed applied ledger status must never be downgraded');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('3. Follow-up rules never invent dates, respect user-configured follow_up_days, support completed/postponed/not_needed, and block third-party updates', async () => {
  const ws = makeTempWs();
  try {
    // 3a. NO follow_up_days rule in preferences -> suggested_follow_up_date MUST stay null (never invented!)
    writeCandidateWorkspace(ws, { followUpDaysRule: null });
    const { triageId, rev } = setupPreparedJob(ws, {
      company: 'NoRuleCo',
      url: 'https://boards.greenhouse.io/noruleco/jobs/111',
      nowIso: '2026-11-20T09:00:00.000Z',
    });

    const cap = await capturePostSubmitReceipt(ws, {
      id: triageId,
      userSubmitted: true,
      snapshotOverride: {
        url: 'https://boards.greenhouse.io/noruleco/jobs/111/confirmation',
        title: 'Application Confirmed',
        text: 'Thank you for applying to NoRuleCo! Application ID: NR-1001',
        buttons: [],
        validation_errors: [],
      },
    }, { nowIso: '2026-11-20T10:00:00.000Z' });
    assert.equal(cap.follow_up.suggested_follow_up_date, null, 'Must never invent follow-up date without user rule or explicit date');
    assert.equal(cap.follow_up.follow_up_date_source, 'none');
    assert.equal(cap.follow_up.auto_send_enabled, false);
    assert.equal(cap.follow_up.employer_contact_claimed_by_system, false);

    // Postponing without explicit date/days must reject rather than inventing a date
    assert.throws(
      () => updateApplicationFollowUp(ws, { id: triageId, status: 'postponed' }),
      /postpone_requires_date/,
    );

    // Explicit postpone with date -> updates cleanly & syncs to ledger
    const post = updateApplicationFollowUp(ws, {
      id: triageId,
      status: 'postponed',
      followUpDate: '2026-11-28',
      note: 'Will check in after holiday week.',
    }, { nowIso: '2026-11-21T10:00:00.000Z' });
    assert.equal(post.follow_up.follow_up_status, 'postponed');
    assert.equal(post.follow_up.follow_up_date_source, 'user_explicit');
    assert.equal(post.follow_up.user_notes_fact_type, 'user_entered');
    assert.equal(post.auto_send_enabled, false);

    // Due detection when nowIso >= suggested_follow_up_date
    const dueCheck = readApplicationFollowUp(ws, rev.package.folder_rel, { nowIso: '2026-11-29T12:00:00.000Z' });
    assert.equal(dueCheck.follow_up.follow_up_status, 'due');
    assert.equal(dueCheck.follow_up.is_due, true);

    // Mark completed -> increments follow_up_count locally, never sends external messages
    const comp = updateApplicationFollowUp(ws, {
      id: triageId,
      status: 'completed',
      note: 'Sent brief LinkedIn check-in manually.',
    }, { nowIso: '2026-11-29T13:00:00.000Z' });
    assert.equal(comp.follow_up.follow_up_status, 'completed');
    assert.equal(comp.follow_up.follow_up_count, 1);

    // Mark not_needed -> clears due date
    const notNeeded = updateApplicationFollowUp(ws, {
      id: triageId,
      status: 'not_needed',
    }, { nowIso: '2026-11-29T14:00:00.000Z' });
    assert.equal(notNeeded.follow_up.follow_up_status, 'not_needed');
    assert.equal(notNeeded.follow_up.suggested_follow_up_date, null);

    // 3b. Third-party record in applications-log.json is blocked from owner status updates
    const logPath = path.join(ws, 'logs', 'applications-log.json');
    const ledger = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    ledger[0].provenance.third_party_subject = true;
    fs.writeFileSync(logPath, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
    assert.throws(
      () => updateApplicationFollowUp(ws, { id: triageId, status: 'completed' }),
      /third_party_blocked/,
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('4. Real local mock browser E2E: captures confirmed receipt via headless Chrome CDP, syncs lifecycle, never submits, and keeps P0 approval gate mandatory', async (t) => {
  const browserBin = detectHeadlessBrowser();
  if (!browserBin) {
    t.skip('No local Chrome/Chromium/Edge binary available for live CDP E2E');
    return;
  }

  const ws = makeTempWs('veycraft-p16-e2e-');
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p16-home-'));
  writeCandidateWorkspace(ws, { followUpDaysRule: 5 });

  let postHits = 0;
  const mockServer = http.createServer((req, res) => {
    if (req.method === 'POST') {
      postHits++;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('POSTED');
      return;
    }
    if (req.url.includes('/confirmation')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html><head><title>Application Confirmed — Acme Cloud</title></head>
<body>
  <h1>Thank you for applying to Acme Cloud!</h1>
  <p>Your application has been received for Senior Backend Engineer.</p>
  <p>Confirmation Number: ACME-98421</p>
  <p>Confirmation copy sent to secret-owner@private.example (Bearer sk_live_1234567890abcdef123456).</p>
</body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html><head><title>Acme Cloud — Senior Backend Engineer</title></head>
<body>
  <form method="POST" action="/submit"><button id="submit_app" type="submit">Submit Application</button></form>
</body></html>`);
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockPort = mockServer.address().port;
  const jobUrl = `http://127.0.0.1:${mockPort}/jobs/acmecloud/senior-backend`;
  const confirmUrl = `http://127.0.0.1:${mockPort}/jobs/acmecloud/senior-backend/confirmation`;
  const cdpPort = await getFreePort();
  const headlessProfile = path.join(ws, 'workspace', '.chrome-profile');
  fs.mkdirSync(headlessProfile, { recursive: true });

  const chromeProc = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${headlessProfile}`,
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true },
  );

  const deadline = Date.now() + 10000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const probe = await rawHttpRequest(cdpPort, '/json/version');
      if (probe.status === 200) { ready = true; break; }
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(ready, true, 'Headless Chrome CDP failed to start');

  t.after(async () => {
    await closeCdpBrowser({ root: ws, port: cdpPort, portExplicit: true, home: fakeHome }).catch(() => {});
    try { if (chromeProc.exitCode === null) chromeProc.kill(); } catch { /* ignore */ }
    await new Promise((resolve) => mockServer.close(() => resolve()));
    try { fs.rmSync(ws, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
    try { fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
  });

  const { triageId } = setupPreparedJob(ws, { company: 'Acme Cloud', url: jobUrl });

  // Verify P0 approval gate STILL blocks clicking Submit on the form page before user submits
  await runCdpCli(ws, ['open', jobUrl, '--port', String(cdpPort), '--no-launch', '--json'], { home: fakeHome, allowLoopbackNav: true });
  const blockedSubmit = await runCdpCli(ws, ['click', '#submit_app', '--port', String(cdpPort), '--no-launch', '--json'], { home: fakeHome });
  assert.notEqual(blockedSubmit.exitCode, 0);
  assert.equal(postHits, 0);

  // Simulate user completing explicit submission -> browser lands on confirmation page -> capture receipt via live CDP!
  await runCdpCli(ws, ['open', confirmUrl, '--port', String(cdpPort), '--no-launch', '--json'], { home: fakeHome, allowLoopbackNav: true });
  const captured = await capturePostSubmitReceipt(ws, {
    id: triageId,
    port: cdpPort,
    allowLoopback: true,
    userSubmitted: true,
  }, { home: fakeHome });

  assert.equal(captured.ok, true, captured.reason || JSON.stringify(captured));
  assert.equal(captured.outcome, 'submitted_confirmed');
  assert.equal(captured.confirmed, true);
  assert.equal(captured.receipt.confirmation_reference, 'ACME-98421');
  assert.equal(captured.ledger_status, 'applied');
  assert.equal(captured.submission_authorized, false);
  assert.equal(captured.auto_submit, false);
  assert.equal(postHits, 0, 'Receipt capture must NEVER submit any form');

  // Verify stored receipt redacted both private email and bearer token!
  const storedRaw = fs.readFileSync(path.join(ws, captured.receipt_path), 'utf8');
  assert.equal(storedRaw.includes('secret-owner@private.example'), false);
  assert.equal(storedRaw.includes('sk_live_1234567890abcdef123456'), false);
  assert.equal(captured.follow_up.follow_up_date_source, 'user_rule_preferences');
});

test('5. Mission Control lifecycle analytics & CLI `veycraft receipt` / `veycraft followup` report accurate PII-free metrics and enforce security guards', async (t) => {
  const ws = makeTempWs();
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p16-empty-'));
  writeCandidateWorkspace(ws, { followUpDaysRule: 7 });

  const job1 = setupPreparedJob(ws, { company: 'ConfirmedCo', url: 'https://boards.greenhouse.io/confirmedco/jobs/1', nowIso: '2026-11-15T09:00:00.000Z' });
  const job2 = setupPreparedJob(ws, { company: 'UnconfirmedCo', url: 'https://boards.greenhouse.io/unconfirmedco/jobs/2', nowIso: '2026-11-28T09:00:00.000Z' });
  const job3 = setupPreparedJob(ws, { company: 'PreparedOnlyCo', url: 'https://boards.greenhouse.io/preparedco/jobs/3', nowIso: '2026-11-28T09:00:00.000Z' });

  await capturePostSubmitReceipt(ws, {
    id: job1.triageId,
    userSubmitted: true,
    snapshotOverride: {
      url: 'https://boards.greenhouse.io/confirmedco/jobs/1/confirmation',
      title: 'Confirmed',
      text: 'Thank you for applying to ConfirmedCo! Reference ID: CONF-111',
      buttons: [],
      validation_errors: [],
    },
  }, { nowIso: '2026-11-15T10:00:00.000Z' });

  await capturePostSubmitReceipt(ws, {
    id: job2.triageId,
    userSubmitted: true,
    snapshotOverride: {
      url: 'https://boards.greenhouse.io/unconfirmedco/jobs',
      title: 'Jobs',
      text: 'Success!',
      buttons: [],
      validation_errors: [],
    },
  }, { nowIso: '2026-11-28T10:00:00.000Z' });

  const handleEmpty = await startUiServer({ root: emptyDir, source: LOCAL_ROOT, port: 0, openBrowser: false });
  const handleWs = await startUiServer({ root: ws, source: LOCAL_ROOT, port: 0, openBrowser: false });
  t.after(async () => {
    await handleEmpty.close();
    await handleWs.close();
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
  });

  // 1. Read-only GET /api/lifecycle on empty workspace writes ZERO files
  const emptyRes = await rawHttpRequest(handleEmpty.port, '/api/lifecycle');
  assert.equal(emptyRes.status, 200);
  assert.deepEqual(fs.readdirSync(emptyDir), []);

  // 2. GET /api/lifecycle on populated workspace returns accurate counts & zero PII
  const lifeRes = await rawHttpRequest(handleWs.port, '/api/lifecycle');
  assert.equal(lifeRes.status, 200);
  const life = JSON.parse(lifeRes.body);
  assert.equal(life.counts.applications_prepared, 1, 'PreparedOnlyCo should count as prepared');
  assert.equal(life.counts.confirmed_submissions, 1, 'ConfirmedCo should count as confirmed');
  assert.equal(life.counts.unconfirmed_submissions, 1, 'UnconfirmedCo should count as unconfirmed');
  assert.equal(life.counts.follow_ups_due, 1, 'ConfirmedCo 7d follow-up from Nov 15 should be due');
  assert.equal(life.privacy_safe, true);
  assert.equal(lifeRes.body.includes('secret-owner@private.example'), false);
  assert.equal(lifeRes.body.includes('+20 100 555 8899'), false);

  // 3. Cross-origin POST /api/followup/update blocked with 403
  const badOrigin = await rawHttpRequest(handleWs.port, '/api/followup/update', {
    method: 'POST',
    headers: { Origin: 'http://evil.attacker.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: job1.triageId, status: 'completed' }),
  });
  assert.equal(badOrigin.status, 403);

  // 4. Same-origin POST /api/followup/update updates follow-up cleanly
  const okFu = await rawHttpRequest(handleWs.port, '/api/followup/update', {
    method: 'POST',
    headers: { Origin: `http://127.0.0.1:${handleWs.port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: job1.triageId, status: 'completed', note: 'Checked portal status manually' }),
  });
  assert.equal(okFu.status, 200);
  const okFuBody = JSON.parse(okFu.body);
  assert.equal(okFuBody.follow_up.follow_up_status, 'completed');
  assert.equal(okFuBody.auto_send_enabled, false);

  // 5. CLI subprocesses `veycraft receipt status` & `veycraft followup list`
  const cliRec = spawnSync(process.execPath, [CLI_PATH, 'receipt', 'status', job1.triageId, '--json'], { cwd: ws, encoding: 'utf8' });
  assert.equal(cliRec.status, 0, cliRec.stderr);
  assert.equal(JSON.parse(cliRec.stdout).receipts.best_outcome, 'submitted_confirmed');

  const cliFu = spawnSync(process.execPath, [CLI_PATH, 'followup', 'list', '--json'], { cwd: ws, encoding: 'utf8' });
  assert.equal(cliFu.status, 0, cliFu.stderr);
  assert.equal(JSON.parse(cliFu.stdout).follow_ups.length, 1);
  assert.equal(JSON.parse(cliFu.stdout).auto_send_enabled, false);

  // Confirm unused job3 variable is also accounted for
  assert.ok(job3.triageId);
});
