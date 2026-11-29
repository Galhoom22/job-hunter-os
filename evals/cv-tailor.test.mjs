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
  upsertDiscoveredJobs,
  setTriageDecision,
  startApplicationPreparation,
  inspectTriagePreparationPackage,
  reviewAndCorrectTriagePreparation,
} = await import(pathToFileURL(path.join(BIN_DIR, 'job-triage.mjs')).href);

const {
  readPreparationPackage,
} = await import(pathToFileURL(path.join(BIN_DIR, 'cv-tailor.mjs')).href);

const { startUiServer } = await import(pathToFileURL(path.join(BIN_DIR, 'ui-server.mjs')).href);

function makeTempWs(prefix = 'veycraft-p14-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, 'context'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.copyFileSync(path.join(PACKAGE_ROOT, 'config', 'guardrails.yaml'), path.join(dir, 'config', 'guardrails.yaml'));
  fs.copyFileSync(path.join(PACKAGE_ROOT, 'config', 'invariants.txt'), path.join(dir, 'config', 'invariants.txt'));
  return dir;
}

function writeCandidateWorkspace(ws, { ownerVerified = true, inferredFacts = [], missingInfo = [] } = {}) {
  const cvMd = [
    '# Senior Backend Node.js & TypeScript Engineer',
    'Email: secret-cv-owner@private.example',
    'Phone: +20 100 555 4321',
    'Home Address: 99 Private Street, Cairo',
    'GitHub: https://github.com/grounded-dev',
    '',
    'Skills: Docker, Redis, Node.js, TypeScript, PostgreSQL',
    '',
    '## Experience',
    '### Senior Backend Engineer — PayFlow (2022-01 – Present)',
    '- Maintained internal admin dashboards for billing operators.',
    '- Engineered PostgreSQL and Node.js settlement APIs cutting p95 latency by 38% across 120k daily requests.',
    '### Backend Engineer — CloudCore (2019-06 – 2021-12)',
    '- Built TypeScript webhook workers and Redis queues serving 99.95% uptime.',
    '',
    '## Education',
    '- B.Sc. Computer Science, Cairo University (2019)',
    '',
  ].join('\n');

  const resumeData = {
    schema_version: '1.0',
    headline: 'Senior Backend Node.js & TypeScript Engineer',
    summary: 'Backend engineer building reliable Node.js and PostgreSQL services.',
    github_url: 'https://github.com/grounded-dev',
    skills_order: ['Docker', 'Redis', 'Node.js', 'TypeScript', 'PostgreSQL'],
    skills_with_years: {
      Docker: 4,
      Redis: 4,
      'Node.js': 6,
      TypeScript: 5,
      PostgreSQL: 5,
    },
    experience: [
      {
        title: 'Senior Backend Engineer',
        company: 'PayFlow',
        start_date: '2022-01',
        end_date: 'Present',
        is_current: true,
        bullets: [
          'Maintained internal admin dashboards for billing operators.',
          'Engineered PostgreSQL and Node.js settlement APIs cutting p95 latency by 38% across 120k daily requests.',
        ],
      },
      {
        title: 'Backend Engineer',
        company: 'CloudCore',
        start_date: '2019-06',
        end_date: '2021-12',
        is_current: false,
        bullets: [
          'Built TypeScript webhook workers and Redis queues serving 99.95% uptime.',
        ],
      },
    ],
    education: [
      { degree: 'B.Sc. Computer Science', institution: 'Cairo University', end_date: '2019' },
    ],
    fact_provenance: {
      source: 'context/cv.md',
      owner_verified: ownerVerified,
      verified_facts: ['6 years backend engineering', '38% p95 latency reduction at PayFlow'],
      inferred_facts: inferredFacts,
      missing_info: missingInfo,
    },
  };

  fs.writeFileSync(path.join(ws, 'context', 'cv.md'), cvMd, 'utf8');
  fs.writeFileSync(path.join(ws, 'context', 'resume-data.json'), JSON.stringify(resumeData, null, 2) + '\n', 'utf8');
  fs.writeFileSync(
    path.join(ws, 'context', 'resume-facts.json'),
    JSON.stringify({
      verified_skills: ['Node.js', 'TypeScript', 'PostgreSQL', 'Redis', 'Docker'],
      forbidden_skills: ['Kubernetes', 'Rust', 'Solidity'],
      ground_truth_metrics: ['38%', '120k', '99.95%'],
    }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'preferences.yaml'),
    'min_match_score: 7\nwork_mode: remote\nremote_ok: true\ncurrency: USD\nmin_salary: 90000\nlanguages:\n  - English\n',
    'utf8',
  );
  return { cvMd, resumeDataRaw: JSON.stringify(resumeData, null, 2) + '\n' };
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

test('1. Tailors CV from verified facts only, prioritizes relevant skills/bullets, prevents fabricated skills, and preserves original CV untouched', () => {
  const ws = makeTempWs();
  try {
    const { cvMd, resumeDataRaw } = writeCandidateWorkspace(ws, { ownerVerified: true });

    const up = upsertDiscoveredJobs(ws, [
      {
        title: 'Senior Backend API Engineer',
        company: 'ScalePay Systems',
        url: 'https://boards.greenhouse.io/scalepay/jobs/9001',
        location: 'Remote',
        salary: '$125,000 - $145,000 USD',
        source_name: 'Greenhouse Direct',
        required_skills: ['Node.js', 'TypeScript', 'PostgreSQL', 'Kubernetes'],
        preferred_skills: ['Kafka'],
        description: 'Required: 5+ years Node.js, TypeScript, PostgreSQL, and Kubernetes experience. Preferred: Kafka.',
      },
    ]);
    const triageId = up.touched_ids[0];
    setTriageDecision(ws, { id: triageId, decision: 'shortlisted' });

    const prep = startApplicationPreparation(ws, { id: triageId });
    assert.equal(prep.ok, true);
    assert.equal(prep.submission_authorized, false);
    assert.equal(prep.auto_submit, false);
    assert.equal(prep.package.preparation_state, 'needs_user_review');
    assert.equal(prep.package.cv_review_status, 'pending_user_review');

    const folderAbs = path.join(ws, prep.package.folder_rel);
    // All expected package deliverables exist in isolated folder
    for (const file of [
      'resume.md',
      'resume.html',
      'tailoring-notes.md',
      'job-description.md',
      'match-report.json',
      'change-report.json',
      'change-report.md',
      'missing-info-checklist.json',
      'missing-info-checklist.md',
      'preparation-manifest.json',
    ]) {
      assert.ok(fs.existsSync(path.join(folderAbs, file)), `Missing package artifact: ${file}`);
    }

    const tailoredMd = fs.readFileSync(path.join(folderAbs, 'resume.md'), 'utf8');
    const tailoredHtml = fs.readFileSync(path.join(folderAbs, 'resume.html'), 'utf8');
    const changeReport = JSON.parse(fs.readFileSync(path.join(folderAbs, 'change-report.json'), 'utf8'));
    const checklist = JSON.parse(fs.readFileSync(path.join(folderAbs, 'missing-info-checklist.json'), 'utf8'));
    const matchReportRaw = fs.readFileSync(path.join(folderAbs, 'match-report.json'), 'utf8');

    // Prioritized verified skills: Node.js/TypeScript/PostgreSQL moved ahead of Docker/Redis
    const skillsLine = tailoredMd.split('\n').find(l => l.includes('Node.js') && l.includes('Docker')) || '';
    assert.ok(skillsLine.indexOf('Node.js') < skillsLine.indexOf('Docker'), 'Matched required skills must be prioritized first');

    // Relevant verified PayFlow bullet reordered above generic admin dashboard bullet (facts preserved verbatim)
    assert.ok(
      tailoredMd.indexOf('38% across 120k daily requests') < tailoredMd.indexOf('Maintained internal admin dashboards'),
      'JD-relevant verified bullet must be prioritized first',
    );
    assert.ok(tailoredMd.includes('PayFlow (2022-01 - Present)'));
    assert.ok(tailoredMd.includes('CloudCore (2019-06 - 2021-12)'));
    assert.ok(tailoredMd.includes('B.Sc. Computer Science, Cairo University, 2019'));

    // Forbidden & missing required/preferred skills MUST NEVER be fabricated into the tailored CV
    assert.equal(/\bKubernetes\b/i.test(tailoredMd), false, 'Forbidden/missing skill Kubernetes must never appear in resume.md');
    assert.equal(/\bKafka\b/i.test(tailoredMd), false, 'Missing preferred skill Kafka must never appear in resume.md');
    assert.equal(/\bKubernetes\b/i.test(tailoredHtml), false, 'Forbidden/missing skill Kubernetes must never appear in resume.html');
    assert.ok(tailoredHtml.includes('Content-Security-Policy'));
    assert.equal(tailoredHtml.includes('—'), false, 'Tailored HTML must contain zero prose em-dashes');

    // Change report explains every change with supporting facts & motivating JD requirements, and keeps unmet requirements visible
    assert.ok(changeReport.changes.length >= 2);
    assert.ok(changeReport.unmet_requirements.required_skills.includes('Kubernetes'));
    assert.ok(changeReport.unmet_requirements.preferred_skills.includes('Kafka'));
    assert.equal(changeReport.factual_integrity_guarantees.fabricated_skills_added, 0);
    assert.equal(changeReport.factual_integrity_guarantees.original_cv_modified, false);
    assert.equal(changeReport.factual_integrity_guarantees.submission_authorized, false);
    assert.ok(checklist.items.some(i => i.category === 'unmet_required_skill' && i.item.includes('Kubernetes')));

    // Zero private PII leaked into tailored CV or public reports
    for (const content of [tailoredMd, tailoredHtml, matchReportRaw, JSON.stringify(changeReport), JSON.stringify(checklist)]) {
      assert.equal(content.includes('secret-cv-owner@private.example'), false);
      assert.equal(content.includes('+20 100 555 4321'), false);
      assert.equal(content.includes('99 Private Street'), false);
    }

    // Original CV and resume-data.json remain byte-for-byte untouched
    assert.equal(fs.readFileSync(path.join(ws, 'context', 'cv.md'), 'utf8'), cvMd);
    assert.equal(fs.readFileSync(path.join(ws, 'context', 'resume-data.json'), 'utf8'), resumeDataRaw);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('2. Keeps inferred/unverified info clearly separated, never upgrades owner_verified=false, and handles optional local PDF cleanly', () => {
  const ws = makeTempWs();
  try {
    writeCandidateWorkspace(ws, {
      ownerVerified: false,
      inferredFacts: ['Inferred seniority: senior (from 6 years overlapping roles)'],
      missingInfo: ['Missing exact month for graduation date'],
    });

    const up = upsertDiscoveredJobs(ws, [
      {
        title: 'Backend TypeScript Engineer',
        company: 'VeriTrust Labs',
        url: 'https://jobs.lever.co/veritrust/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        location: 'Remote',
        required_skills: ['Node.js', 'TypeScript'],
        description: 'Required: Node.js and TypeScript.',
      },
    ]);
    const triageId = up.touched_ids[0];
    setTriageDecision(ws, { id: triageId, decision: 'shortlisted' });

    // Without local PDF browser available, HTML/Markdown succeed cleanly without throwing
    const prepNoPdf = startApplicationPreparation(
      ws,
      { id: triageId, generatePdf: true },
      { detectBrowserImpl: () => null },
    );
    assert.equal(prepNoPdf.ok, true);
    assert.equal(prepNoPdf.package.pdf.generated, false);
    assert.match(prepNoPdf.package.pdf.reason, /HTML and Markdown/i);
    assert.equal(prepNoPdf.package.change_report.source_owner_verified, false);
    assert.equal(prepNoPdf.package.change_report.draft_owner_verified, false);
    assert.equal(prepNoPdf.package.change_report.factual_integrity_guarantees.inferred_upgraded_to_verified, false);
    assert.ok(prepNoPdf.package.change_report.inferred_information.some(s => s.includes('Inferred seniority')));
    assert.ok(prepNoPdf.package.missing_info_checklist.items.some(i => i.category === 'source_verification'));
    assert.ok(prepNoPdf.package.missing_info_checklist.items.some(i => i.category === 'resume_gap'));

    // With reliable local PDF renderer injected, resume.pdf is generated in the exact same folder
    const prepWithPdf = startApplicationPreparation(
      ws,
      { id: triageId, generatePdf: true },
      {
        renderPdfImpl: ({ pdfPath }) => {
          fs.writeFileSync(pdfPath, '%PDF-1.4\n' + '0'.repeat(250) + '\n%%EOF\n', 'utf8');
        },
      },
    );
    assert.equal(prepWithPdf.package.pdf.generated, true);
    assert.equal(prepWithPdf.package.folder_rel, prepNoPdf.package.folder_rel, 'Repeated preparation must reuse exact same folder');
    assert.ok(fs.existsSync(path.join(ws, prepWithPdf.package.artifacts.resume_pdf)));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('3. Prevents duplicate folders/ledger entries on repeated preparation and safely resumes/retries after interruption', () => {
  const ws = makeTempWs();
  try {
    writeCandidateWorkspace(ws, { ownerVerified: true });

    const up = upsertDiscoveredJobs(ws, [
      {
        title: 'Senior Backend Engineer',
        company: 'ResilientCo',
        url: 'https://boards.greenhouse.io/resilientco/jobs/445566',
        location: 'Remote',
        required_skills: ['Node.js', 'PostgreSQL'],
        description: 'Required: Node.js and PostgreSQL.',
      },
    ]);
    const triageId = up.touched_ids[0];
    setTriageDecision(ws, { id: triageId, decision: 'shortlisted' });

    // Simulate interruption mid-package after writing resume.md
    assert.throws(
      () => startApplicationPreparation(ws, { id: triageId, _failAfterArtifact: 'resume.md' }),
      /simulated_interruption_after_resume\.md/,
    );

    const afterFail = inspectTriagePreparationPackage(ws, triageId);
    assert.equal(afterFail.job.preparation_state, 'failed');
    assert.match(afterFail.job.preparation_error, /simulated_interruption/);
    assert.equal(afterFail.package.manifest.preparation_state, 'failed');

    // Safe retry resumes cleanly into the exact same folder & ledger entry
    const retried = startApplicationPreparation(ws, { id: triageId });
    assert.equal(retried.ok, true);
    assert.equal(retried.package.resumed_from_interruption, true);
    assert.equal(retried.package.attempt_count, 2);
    assert.equal(retried.package.preparation_state, 'needs_user_review');
    assert.equal(retried.job.preparation_error, null);

    // Repeating preparation a third time creates ZERO duplicate folders or ledger records
    const third = startApplicationPreparation(ws, { id: triageId });
    assert.equal(third.package.folder_rel, retried.package.folder_rel);
    const resumeDirs = fs.readdirSync(path.join(ws, 'logs', 'resumes'));
    assert.equal(resumeDirs.length, 1, 'Must never create duplicate preparation folders');
    const ledger = JSON.parse(fs.readFileSync(path.join(ws, 'logs', 'applications-log.json'), 'utf8'));
    assert.equal(ledger.length, 1, 'Must never create duplicate ledger records');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('4. User corrections & CV review update only the job-specific draft, sync with career prepare, and NEVER authorize final submission', () => {
  const ws = makeTempWs();
  try {
    const { cvMd, resumeDataRaw } = writeCandidateWorkspace(ws, { ownerVerified: false });

    const up = upsertDiscoveredJobs(ws, [
      {
        title: 'Senior Backend Engineer',
        company: 'ReviewGate Tech',
        url: 'https://jobs.ashbyhq.com/reviewgate/12345678-1234-1234-1234-1234567890ab',
        location: 'Remote',
        required_skills: ['Node.js', 'TypeScript', 'PostgreSQL'],
        description: 'Required: Node.js, TypeScript, PostgreSQL.',
      },
    ]);
    const triageId = up.touched_ids[0];
    setTriageDecision(ws, { id: triageId, decision: 'shortlisted' });
    const prep = startApplicationPreparation(ws, { id: triageId });

    // Before review: ledger stays `discovered`, draft is pending_user_review
    assert.equal(prep.application.status, 'discovered');
    assert.equal(prep.package.cv_review_status, 'pending_user_review');

    // User applies correction + explicitly marks CV draft reviewed
    const rev = reviewAndCorrectTriagePreparation(ws, {
      id: triageId,
      summaryOverride: 'Backend Node.js and PostgreSQL engineer focused on low-latency settlement APIs.',
      confirmedFacts: ['Maintained open-source Node.js CLI with 175 automated unit tests.'],
      removedSkills: ['Docker'],
      reviewNote: 'Verified wording and removed Docker emphasis for API focus.',
      markReviewed: true,
    });
    assert.equal(rev.ok, true);
    assert.equal(rev.submission_authorized, false, 'CV review/approval must NEVER authorize final submission');
    assert.equal(rev.auto_submit, false);
    assert.equal(rev.cv_review_does_not_authorize_submit, true);
    assert.equal(rev.package.manifest.preparation_state, 'reviewed_ready_for_apply');
    assert.equal(rev.package.manifest.cv_review_status, 'reviewed_by_user');
    // Source owner_verified semantics stay intact (false in resume-data.json!)
    assert.equal(rev.package.manifest.source_owner_verified, false);
    assert.equal(rev.ledger_prepared, true);
    assert.equal(rev.ledger_status, 'prepared');

    // Corrections appear in tailored draft, while original CV & resume-data.json stay byte-for-byte untouched
    assert.ok(rev.package.resume_md.includes('low-latency settlement APIs'));
    assert.ok(rev.package.resume_md.includes('175 automated unit tests'));
    assert.equal(rev.package.resume_md.includes('Docker'), false);
    assert.equal(fs.readFileSync(path.join(ws, 'context', 'cv.md'), 'utf8'), cvMd);
    assert.equal(fs.readFileSync(path.join(ws, 'context', 'resume-data.json'), 'utf8'), resumeDataRaw);

    const inspected = readPreparationPackage(ws, rev.package.folder_rel);
    assert.equal(inspected.original_cv_intact, true);
    assert.equal(inspected.submission_authorized, false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('5. Mission Control UI endpoints & CLI triage prepare/package/review work end-to-end with strict security and privacy guards', async (t) => {
  const ws = makeTempWs();
  writeCandidateWorkspace(ws, { ownerVerified: true });

  const up = upsertDiscoveredJobs(ws, [
    {
      title: 'Senior Node.js Backend Engineer',
      company: 'ControlPlane IO',
      url: 'https://boards.greenhouse.io/controlplane/jobs/314159',
      location: 'Remote',
      required_skills: ['Node.js', 'TypeScript', 'PostgreSQL', 'GraphQL'],
      description: 'Required: Node.js, TypeScript, PostgreSQL, GraphQL.',
    },
  ]);
  const triageId = up.touched_ids[0];
  setTriageDecision(ws, { id: triageId, decision: 'shortlisted' });

  const handle = await startUiServer({ root: ws, source: PACKAGE_ROOT, port: 0, openBrowser: false });
  t.after(async () => {
    await handle.close();
    fs.rmSync(ws, { recursive: true, force: true });
  });

  // 1. POST /api/triage/prepare generates the full tailored package
  const prepRes = await rawHttpRequest(handle.port, '/api/triage/prepare', {
    method: 'POST',
    headers: { Origin: `http://127.0.0.1:${handle.port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: triageId }),
  });
  assert.equal(prepRes.status, 200);
  const prepBody = JSON.parse(prepRes.body);
  assert.equal(prepBody.ok, true);
  assert.equal(prepBody.submission_authorized, false);
  assert.equal(prepBody.package.preparation_state, 'needs_user_review');
  assert.equal(prepRes.body.includes('secret-cv-owner@private.example'), false);

  // 2. GET /api/triage/package returns full package, change report, checklist, and original CV integrity
  const pkgRes = await rawHttpRequest(handle.port, `/api/triage/package?id=${encodeURIComponent(triageId)}`);
  assert.equal(pkgRes.status, 200);
  const pkgBody = JSON.parse(pkgRes.body);
  assert.equal(pkgBody.exists, true);
  assert.equal(pkgBody.package.original_cv_intact, true);
  assert.ok(pkgBody.package.change_report.unmet_requirements.required_skills.includes('GraphQL'));
  assert.equal(pkgBody.submission_authorized, false);
  assert.equal(pkgRes.body.includes('secret-cv-owner@private.example'), false);

  // 3. Cross-origin POST /api/triage/review blocked with 403
  const badOrigin = await rawHttpRequest(handle.port, '/api/triage/review', {
    method: 'POST',
    headers: { Origin: 'http://evil.attacker.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: triageId, mark_reviewed: true }),
  });
  assert.equal(badOrigin.status, 403);

  // 4. Same-origin POST /api/triage/review saves correction & marks reviewed without authorizing submit
  const revRes = await rawHttpRequest(handle.port, '/api/triage/review', {
    method: 'POST',
    headers: { Origin: `http://127.0.0.1:${handle.port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: triageId,
      review_note: 'Reviewed in Mission Control UI',
      mark_reviewed: true,
    }),
  });
  assert.equal(revRes.status, 200);
  const revBody = JSON.parse(revRes.body);
  assert.equal(revBody.package.manifest.cv_review_status, 'reviewed_by_user');
  assert.equal(revBody.submission_authorized, false);

  // 5. CLI subprocess `veycraft triage package <id> --json`
  const cliPkg = spawnSync(process.execPath, [CLI_PATH, 'triage', 'package', triageId, '--json'], { cwd: ws, encoding: 'utf8' });
  assert.equal(cliPkg.status, 0, cliPkg.stderr);
  const cliData = JSON.parse(cliPkg.stdout);
  assert.equal(cliData.exists, true);
  assert.equal(cliData.package.manifest.preparation_state, 'reviewed_ready_for_apply');
  assert.equal(cliData.submission_authorized, false);
});
