import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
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
  computeJobIdentity,
  areJobsDuplicates,
  upsertDiscoveredJobs,
  listTriageJobs,
  setTriageDecision,
  startApplicationPreparation,
  TRIAGE_STATES,
} = await import(pathToFileURL(path.join(BIN_DIR, 'job-triage.mjs')).href);

const {
  scanAllConfiguredFeeds,
  compileCandidateBrief,
} = await import(pathToFileURL(path.join(BIN_DIR, 'fast-ops.mjs')).href);

const {
  computeApplicationId,
  recordApplication,
} = await import(pathToFileURL(path.join(BIN_DIR, 'career-intelligence.mjs')).href);

const { startUiServer } = await import(pathToFileURL(path.join(BIN_DIR, 'ui-server.mjs')).href);

function makeTempWs(prefix = 'veycraft-p13-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, 'context'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.copyFileSync(path.join(PACKAGE_ROOT, 'config', 'guardrails.yaml'), path.join(dir, 'config', 'guardrails.yaml'));
  fs.copyFileSync(path.join(PACKAGE_ROOT, 'config', 'invariants.txt'), path.join(dir, 'config', 'invariants.txt'));
  return dir;
}

function writeRichCandidateContext(ws) {
  fs.writeFileSync(
    path.join(ws, 'context', 'profile.md'),
    [
      '# Candidate Profile',
      'Headline: Senior Backend Node.js & TypeScript Engineer',
      'Email: secret-owner-email@private.example',
      'Phone: +20 100 999 8877',
      'Home Address: 42 Private Lane, Cairo',
      'GitHub: https://github.com/triage-dev',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'cv.md'),
    [
      '# Senior Backend Engineer',
      'Skills: Node.js, TypeScript, PostgreSQL, Redis, Docker, REST APIs',
      '## Experience',
      '### Senior Backend Engineer — PayFlow (2022-01 – Present)',
      '- Built Node.js and PostgreSQL settlement APIs reducing p95 latency by 38%.',
      '### Backend Engineer — CloudCore (2019-06 – 2021-12)',
      '- Shipped TypeScript microservices and Redis caches for 150k daily requests.',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'preferences.yaml'),
    [
      'min_match_score: 7',
      'work_mode: remote',
      'remote_ok: true',
      'remote_only: false',
      'locations:',
      '  - Cairo',
      '  - Remote',
      'currency: USD',
      'min_salary: 80000',
      'languages:',
      '  - English',
      '  - Arabic',
      'blacklisted_companies:',
      '  - SpamCorp',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'resume-data.json'),
    JSON.stringify({
      schema_version: '1.0',
      headline: 'Senior Backend Node.js & TypeScript Engineer',
      summary: 'Backend systems engineer focused on Node.js, TypeScript, and PostgreSQL.',
      skills_order: ['Node.js', 'TypeScript', 'PostgreSQL', 'Redis', 'Docker'],
      skills_with_years: {
        'Node.js': 6,
        TypeScript: 5,
        PostgreSQL: 5,
        Redis: 4,
        Docker: 4,
      },
      experience: [
        {
          title: 'Senior Backend Engineer',
          company: 'PayFlow',
          start_date: '2022-01',
          end_date: 'Present',
          is_current: true,
          bullets: ['Built Node.js and PostgreSQL settlement APIs reducing p95 latency by 38%.'],
        },
        {
          title: 'Backend Engineer',
          company: 'CloudCore',
          start_date: '2019-06',
          end_date: '2021-12',
          is_current: false,
          bullets: ['Shipped TypeScript microservices and Redis caches.'],
        },
      ],
      education: [{ degree: 'B.Sc. Computer Science', institution: 'Cairo University', end_date: '2019' }],
      fact_provenance: {
        source: 'context/cv.md',
        owner_verified: true,
        verified_facts: ['6 years backend experience', 'Node.js, TypeScript, PostgreSQL'],
        inferred_facts: [],
        missing_info: [],
      },
    }, null, 2),
    'utf8',
  );
  compileCandidateBrief(ws, { refresh: true, write: true });
}

function rawHttpRequest(port, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        Host: `127.0.0.1:${port}`,
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('1. Cross-feed deduplication merges duplicates via stable ATS ID, canonical URL, and composite fallback while preserving provenance', async () => {
  const ws = makeTempWs();
  try {
    writeRichCandidateContext(ws);

    // Feed 1: Greenhouse alias URL with UTM params + syndicated company/title job
    fs.writeFileSync(
      path.join(ws, 'feed-a.json'),
      JSON.stringify({
        jobs: [
          {
            title: 'Senior Backend Engineer',
            company: 'Acme Payments Inc.',
            url: 'https://boards.greenhouse.io/acmepayments/jobs/4123456?utm_source=remotive',
            location: 'Remote',
            salary: '$115,000 - $135,000 USD',
            required_skills: ['Node.js', 'TypeScript', 'PostgreSQL'],
            preferred_skills: ['Kafka'],
            description: 'Required: 5+ years of backend Node.js, TypeScript, PostgreSQL experience. Nice to have: Kafka.',
          },
          {
            title: 'Senior Platform API Engineer',
            company: 'NorthStar Labs LLC',
            url: 'https://aggregator-one.example/jobs/northstar-api',
            location: 'Remote',
            salary: '$100,000 - $120,000 USD',
            required_skills: ['Node.js', 'PostgreSQL'],
            description: 'Required: Node.js and PostgreSQL experience.',
          },
        ],
      }),
      'utf8',
    );

    // Feed 2: Same Greenhouse job via job-boards.greenhouse.io + different UTM; same NorthStar job on second board
    fs.writeFileSync(
      path.join(ws, 'feed-b.json'),
      JSON.stringify({
        jobs: [
          {
            title: 'Sr. Backend Engineer',
            company: 'Acme Payments',
            url: 'https://job-boards.greenhouse.io/acmepayments/jobs/4123456?gh_src=linkedin&utm_medium=social',
            location: 'Remote (Worldwide)',
            salary: '$115,000 - $135,000 USD',
            required_skills: ['Node.js', 'TypeScript', 'PostgreSQL'],
            description: 'Same requisition on Greenhouse EU/new domain.',
          },
          {
            title: 'Sr. Platform API Engineer',
            company: 'NorthStar Labs',
            url: 'https://aggregator-two.example/openings/9876',
            location: 'Remote',
            salary: '$100,000 - $120,000 USD',
            required_skills: ['Node.js', 'PostgreSQL'],
            description: 'Syndicated listing for NorthStar Labs.',
          },
        ],
      }),
      'utf8',
    );

    fs.writeFileSync(
      path.join(ws, 'context', 'feeds.yaml'),
      [
        'feeds:',
        '  - name: Board Alpha',
        '    enabled: true',
        '    file: feed-a.json',
        '  - name: Board Beta',
        '    enabled: true',
        '    file: feed-b.json',
      ].join('\n'),
      'utf8',
    );

    const scanRes = await scanAllConfiguredFeeds(ws, { top: 10 });
    assert.equal(scanRes.ok, true);
    assert.equal(scanRes.total_scanned, 4);
    assert.equal(scanRes.filtered_duplicates, 2, 'Both cross-feed duplicates must be detected');
    assert.equal(scanRes.returned_count, 2, 'Only 2 unique openings should remain');

    const triage = listTriageJobs(ws);
    assert.equal(triage.summary.total, 2);
    assert.equal(triage.summary.multi_source_deduped_count, 2);

    const acme = triage.items.find(j => /Acme Payments/i.test(j.company));
    assert.ok(acme);
    assert.equal(acme.sources.length, 2, 'Must preserve both feed sources on merged Greenhouse job');
    assert.equal(acme.source_urls.length, 2, 'Must preserve both source URLs');
    assert.ok(acme.sources.some(s => s.feed_name === 'Board Alpha'));
    assert.ok(acme.sources.some(s => s.feed_name === 'Board Beta'));

    const northstar = triage.items.find(j => /NorthStar/i.test(j.company));
    assert.ok(northstar);
    assert.equal(northstar.sources.length, 2, 'Composite company+title+location dedup must merge syndicated listings');
    assert.equal(northstar.source_urls.length, 2);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('2. Distinct openings with similar titles, different locations, or different explicit requisition IDs are NEVER merged', () => {
  const idBase = computeJobIdentity({
    title: 'Senior Backend Engineer',
    company: 'Acme Corp',
    location: 'Remote',
    url: 'https://acme.example/jobs/backend-core',
  });
  const idPayments = computeJobIdentity({
    title: 'Senior Backend Engineer (Payments)',
    company: 'Acme Corp',
    location: 'Remote',
    url: 'https://acme.example/jobs/backend-payments',
  });
  const idStaff = computeJobIdentity({
    title: 'Staff Backend Engineer',
    company: 'Acme Corp',
    location: 'Remote',
    url: 'https://acme.example/jobs/staff-backend',
  });
  const idBerlinOnsite = computeJobIdentity({
    title: 'Senior Backend Engineer',
    company: 'Acme Corp',
    location: 'Berlin, Germany (Onsite)',
    work_mode: 'onsite',
    url: 'https://acme.example/jobs/berlin-be',
  });
  const idAustinOnsite = computeJobIdentity({
    title: 'Senior Backend Engineer',
    company: 'Acme Corp',
    location: 'Austin, TX (Onsite)',
    work_mode: 'onsite',
    url: 'https://acme.example/jobs/austin-be',
  });
  const idReq1 = computeJobIdentity({
    title: 'Senior Backend Engineer',
    company: 'Acme Corp',
    location: 'Remote',
    url: 'https://boards.greenhouse.io/acmecorp/jobs/10001',
  });
  const idReq2 = computeJobIdentity({
    title: 'Senior Backend Engineer',
    company: 'Acme Corp',
    location: 'Remote',
    url: 'https://boards.greenhouse.io/acmecorp/jobs/10002',
  });

  assert.equal(areJobsDuplicates(idBase, idPayments).duplicate, false, 'Similar titles with different team qualifier must stay distinct');
  assert.equal(areJobsDuplicates(idBase, idStaff).duplicate, false, 'Senior vs Staff must stay distinct');
  assert.equal(areJobsDuplicates(idBerlinOnsite, idAustinOnsite).duplicate, false, 'Berlin onsite vs Austin onsite must stay distinct');
  assert.equal(areJobsDuplicates(idBase, idBerlinOnsite).duplicate, false, 'Remote vs Berlin onsite must stay distinct');
  assert.equal(areJobsDuplicates(idReq1, idReq2).duplicate, false, 'Different Greenhouse requisition IDs at same company must stay distinct');
});

test('3. Persistent triage decisions survive restarts and rescans, high scores never auto-shortlist, and mandatory failures stay visible', async () => {
  const ws = makeTempWs();
  try {
    writeRichCandidateContext(ws);

    fs.writeFileSync(
      path.join(ws, 'feed-main.json'),
      JSON.stringify({
        jobs: [
          {
            title: 'Senior Backend Engineer',
            company: 'StrongFit Cloud',
            url: 'https://strongfit.example/jobs/be-1',
            location: 'Remote',
            salary: '$120,000 - $145,000 USD',
            required_skills: ['Node.js', 'TypeScript', 'PostgreSQL', 'Redis'],
            preferred_skills: ['Docker'],
            description: 'Required: 5+ years of backend Node.js, TypeScript, PostgreSQL, Redis experience. Remote worldwide.',
          },
          {
            title: 'Senior Node.js Engineer',
            company: 'GeoLocked FinTech',
            url: 'https://geolocked.example/jobs/be-2',
            location: 'US-only (must reside in United States)',
            salary: '$130,000 USD',
            required_skills: ['Node.js', 'TypeScript', 'PostgreSQL'],
            required_languages: ['German'],
            description: 'Must be authorized to work in the United States. US-only remote. Fluent German required. Stack: Node.js, TypeScript, PostgreSQL.',
          },
          {
            title: 'Backend Node.js Developer',
            company: 'PassableCo',
            url: 'https://passable.example/jobs/be-3',
            location: 'Remote',
            required_skills: ['Node.js', 'TypeScript'],
            description: 'Work on Node.js and TypeScript backend services.',
          },
        ],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(ws, 'context', 'feeds.yaml'),
      'feeds:\n  - name: Main Radar\n    enabled: true\n    file: feed-main.json\n',
      'utf8',
    );

    // Scan 1
    await scanAllConfiguredFeeds(ws, { todayOverride: '2026-11-28', top: 10 });
    const afterScan1 = listTriageJobs(ws);
    assert.equal(afterScan1.summary.total, 3);

    // High score job must NEVER be auto-shortlisted!
    const strong = afterScan1.items.find(j => j.company === 'StrongFit Cloud');
    assert.ok(strong);
    assert.ok(strong.match.score >= 80, `Expected high score, got ${strong.match.score}`);
    assert.equal(strong.triage_state, 'matched', 'High match score must enter as matched, NOT auto-shortlisted');
    assert.equal(strong.user_decision, null);
    assert.equal(strong.submission_authorized, false);

    // Mandatory failure job must remain VISIBLE in triage with review_needed state!
    const geoLocked = afterScan1.items.find(j => j.company === 'GeoLocked FinTech');
    assert.ok(geoLocked, 'Mandatory-failure job must NOT be silently hidden or discarded');
    assert.equal(geoLocked.match.has_mandatory_failure, true);
    assert.ok(geoLocked.match.mandatory_failures.length >= 1);
    assert.equal(geoLocked.triage_state, 'review_needed');
    assert.equal(afterScan1.summary.mandatory_failures_count, 1);

    // Zero private PII leaked into triage store or list output
    const serialized = JSON.stringify(afterScan1);
    assert.equal(serialized.includes('secret-owner-email@private.example'), false);
    assert.equal(serialized.includes('+20 100 999 8877'), false);
    assert.equal(serialized.includes('42 Private Lane'), false);

    // Explicit user decisions: Shortlist StrongFit, Reject PassableCo
    const passable = afterScan1.items.find(j => j.company === 'PassableCo');
    assert.ok(passable);
    const shortRes = setTriageDecision(ws, { id: strong.id, decision: 'shortlisted', note: 'Great backend fit' });
    assert.equal(shortRes.job.triage_state, 'shortlisted');
    assert.equal(shortRes.submission_authorized, false);

    const rejRes = setTriageDecision(ws, { id: passable.id, decision: 'rejected', note: 'No salary transparency' });
    assert.equal(rejRes.job.triage_state, 'rejected');

    // Rescan on next day with includeSeen=true -> MUST NOT reset user decisions!
    await scanAllConfiguredFeeds(ws, { todayOverride: '2026-11-29', includeSeen: true, top: 10 });
    const afterRescan = listTriageJobs(ws);
    const strongAfter = afterRescan.items.find(j => j.id === strong.id);
    const passableAfter = afterRescan.items.find(j => j.id === passable.id);
    const geoAfter = afterRescan.items.find(j => j.id === geoLocked.id);

    assert.equal(strongAfter.triage_state, 'shortlisted', 'Rescan must preserve shortlisted decision');
    assert.equal(strongAfter.user_decision, 'shortlisted');
    assert.equal(strongAfter.decision_note, 'Great backend fit');
    assert.equal(passableAfter.triage_state, 'rejected', 'Rescan must preserve rejected decision');
    assert.equal(passableAfter.user_decision, 'rejected');
    assert.equal(geoAfter.match.has_mandatory_failure, true, 'Mandatory failure remains visible after rescan');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('4. Shortlisted jobs connect to application preparation without auto-submit and reconcile automatically when applied in ledger', () => {
  const ws = makeTempWs();
  try {
    writeRichCandidateContext(ws);

    const upsert = upsertDiscoveredJobs(ws, [
      {
        title: 'Senior Backend Engineer',
        company: 'LedgerLink Systems',
        url: 'https://boards.greenhouse.io/ledgerlink/jobs/777888',
        location: 'Remote',
        salary: '$125,000 USD',
        source_name: 'Greenhouse Direct',
        required_skills: ['Node.js', 'TypeScript', 'PostgreSQL'],
        description: 'Required: 5+ years Node.js, TypeScript, PostgreSQL.',
      },
    ]);
    assert.equal(upsert.added, 1);
    const jobId = upsert.touched_ids[0];

    // Preparation MUST be blocked until user explicitly shortlists the job
    assert.throws(
      () => startApplicationPreparation(ws, { id: jobId }),
      /must_shortlist_before_prepare/,
    );

    // User explicitly shortlists -> then starts preparation
    setTriageDecision(ws, { id: jobId, decision: 'shortlisted' });
    const prep = startApplicationPreparation(ws, { id: jobId, note: 'Tailor for Node.js + Postgres' });
    assert.equal(prep.ok, true);
    assert.equal(prep.submission_authorized, false, 'Preparation handoff must NEVER authorize final submission');
    assert.equal(prep.auto_submit, false);
    assert.equal(prep.job.triage_state, 'preparing_application');
    assert.equal(prep.application.status, 'discovered');
    assert.ok(prep.next_steps.tailor_command.includes('/tailor-cv'));
    assert.ok(prep.next_steps.prepare_command.includes('veycraft career prepare'));

    // Verify canonical ledger logs/applications-log.json now tracks this job (non-submitted)
    const ledger = JSON.parse(fs.readFileSync(path.join(ws, 'logs', 'applications-log.json'), 'utf8'));
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].job_id, prep.application.job_id);
    assert.equal(ledger[0].status, 'discovered');

    // Simulate user completing approved manual/token-gated submission -> ledger records applied
    ledger[0].status = 'applied';
    ledger[0].applied_at = '2026-11-29T01:00:00Z';
    ledger[0].updated_at = '2026-11-29T01:00:00Z';
    ledger[0].notes = 'receipt: "Thank you for applying to LedgerLink Systems"';
    ledger[0].provenance.receipt_verified = true;
    fs.writeFileSync(path.join(ws, 'logs', 'applications-log.json'), JSON.stringify(ledger, null, 2), 'utf8');

    // Unified triage view automatically reconciles to `applied`
    const afterApply = listTriageJobs(ws);
    assert.equal(afterApply.items[0].triage_state, 'applied');
    assert.equal(afterApply.items[0].ledger_status, 'applied');
    assert.equal(afterApply.items[0].can_shortlist, false);
    assert.equal(afterApply.items[0].can_reject, false);
    assert.equal(afterApply.items[0].can_prepare, false);

    // Trying to change decision on an already-applied job fails closed
    assert.throws(
      () => setTriageDecision(ws, { id: jobId, decision: 'rejected' }),
      /cannot_change_applied_job/,
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('5. Mission Control UI server & CLI triage commands expose full structured matching, persist decisions, and enforce security boundaries', async (t) => {
  const ws = makeTempWs();
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p13-empty-'));

  writeRichCandidateContext(ws);
  const upsert = upsertDiscoveredJobs(ws, [
    {
      title: 'Senior Backend TypeScript Engineer',
      company: 'MissionCo',
      url: 'https://jobs.ashbyhq.com/missionco/11112222-3333-4444-5555-666677778888',
      location: 'Remote',
      salary: '$110,000 - $130,000 USD',
      source_name: 'Ashby Radar',
      required_skills: ['Node.js', 'TypeScript', 'PostgreSQL', 'GraphQL'],
      preferred_skills: ['Kubernetes'],
      description: 'Required: 5+ years Node.js, TypeScript, PostgreSQL, GraphQL. Preferred: Kubernetes.',
    },
  ]);
  const jobId = upsert.touched_ids[0];

  const handleEmpty = await startUiServer({ root: emptyDir, source: PACKAGE_ROOT, port: 0, openBrowser: false });
  const handleWs = await startUiServer({ root: ws, source: PACKAGE_ROOT, port: 0, openBrowser: false });
  t.after(async () => {
    await handleEmpty.close();
    await handleWs.close();
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
  });

  // 1. Read-only GET /api/triage on empty workspace writes ZERO files on disk
  const emptyRes = await rawHttpRequest(handleEmpty.port, '/api/triage');
  assert.equal(emptyRes.status, 200);
  const emptyBody = JSON.parse(emptyRes.body);
  assert.equal(emptyBody.ok, true);
  assert.equal(emptyBody.summary.total, 0);
  assert.deepEqual(fs.readdirSync(emptyDir), [], 'GET /api/triage must never create files on disk');

  // 2. GET /api/triage on populated workspace returns full structured matching explanation & states
  const listRes = await rawHttpRequest(handleWs.port, '/api/triage');
  assert.equal(listRes.status, 200);
  const listBody = JSON.parse(listRes.body);
  assert.equal(listBody.ok, true);
  assert.equal(listBody.summary.total, 1);
  assert.equal(listBody.states.length, TRIAGE_STATES.length);
  const item = listBody.items[0];
  assert.ok(item.match.matched_required_skills.includes('Node.js'));
  assert.ok(item.match.missing_required_skills.includes('GraphQL'));
  assert.ok(item.match.missing_preferred_skills.includes('Kubernetes'));
  assert.ok(item.match.experience);
  assert.ok(item.match.location);
  assert.ok(item.match.salary);
  assert.equal(item.privacy_safe, true);
  assert.equal(listRes.body.includes('secret-owner-email@private.example'), false);

  // 3. Cross-origin POST /api/triage/decision is blocked with 403
  const badOrigin = await rawHttpRequest(handleWs.port, '/api/triage/decision', {
    method: 'POST',
    headers: { Origin: 'http://evil.attacker.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: jobId, decision: 'shortlisted' }),
  });
  assert.equal(badOrigin.status, 403);

  // 4. Same-origin POST /api/triage/decision persists shortlist -> POST /api/triage/prepare starts preparation without submitting
  const decRes = await rawHttpRequest(handleWs.port, '/api/triage/decision', {
    method: 'POST',
    headers: { Origin: `http://127.0.0.1:${handleWs.port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: jobId, decision: 'shortlisted', note: 'Approved for tailoring' }),
  });
  assert.equal(decRes.status, 200);
  const decBody = JSON.parse(decRes.body);
  assert.equal(decBody.job.triage_state, 'shortlisted');
  assert.equal(decBody.submission_authorized, false);

  const prepRes = await rawHttpRequest(handleWs.port, '/api/triage/prepare', {
    method: 'POST',
    headers: { Origin: `http://127.0.0.1:${handleWs.port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: jobId }),
  });
  assert.equal(prepRes.status, 200);
  const prepBody = JSON.parse(prepRes.body);
  assert.equal(prepBody.job.triage_state, 'preparing_application');
  assert.equal(prepBody.submission_authorized, false);
  assert.equal(prepBody.auto_submit, false);

  // 5. CLI subprocess `veycraft triage list --json` & `veycraft triage show <id> --json`
  const cliList = spawnSync(process.execPath, [CLI_PATH, 'triage', 'list', '--json'], { cwd: ws, encoding: 'utf8' });
  assert.equal(cliList.status, 0, cliList.stderr);
  const cliListData = JSON.parse(cliList.stdout);
  assert.equal(cliListData.items[0].triage_state, 'preparing_application');

  const cliShow = spawnSync(process.execPath, [CLI_PATH, 'triage', 'show', jobId, '--json'], { cwd: ws, encoding: 'utf8' });
  assert.equal(cliShow.status, 0, cliShow.stderr);
  const cliShowData = JSON.parse(cliShow.stdout);
  assert.equal(cliShowData.job.id, jobId);
  assert.equal(cliShowData.job.company, 'MissionCo');
});
