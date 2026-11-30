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
].find(p => p && fs.existsSync(p));
assert.ok(CLI_PATH, 'Could not locate bin/cli.mjs');
const BIN_DIR = path.dirname(CLI_PATH);
const REPO_ROOT = path.resolve(BIN_DIR, '..');

const {
  UNIFIED_APPLICATION_STATES,
  validateUnifiedStateTransition,
  readApplicationState,
  transitionApplicationState,
  mapLegacyToUnifiedState,
  computeApplicationPayloadSha256,
  parseExplicitSubmitAuthorization,
} = await import(pathToFileURL(path.join(BIN_DIR, 'application-state.mjs')).href);

const {
  upsertDiscoveredJobs,
  setTriageDecision,
  startApplicationPreparation,
  reviewAndCorrectTriagePreparation,
  getTriageJob,
} = await import(pathToFileURL(path.join(BIN_DIR, 'job-triage.mjs')).href);

const {
  prepareApplicationForApproval,
  applyApplicationCorrections,
  authorizePreparedApplication,
  persistConfirmedApplicationAnswers,
  runGuidedFormFill,
  runGuidedFillCli,
} = await import(pathToFileURL(path.join(BIN_DIR, 'guided-fill.mjs')).href);

const {
  computeFormStateSha256,
  createSubmitApprovalGrant,
  verifyAndConsumeSubmitApproval,
  closeCdpBrowser,
  runCdpCli,
} = await import(pathToFileURL(path.join(BIN_DIR, 'cdp-ops.mjs')).href);

const { detectHeadlessBrowser } = await import(pathToFileURL(path.join(BIN_DIR, 'core-ops.mjs')).href);

function makeTempWs(prefix = 'veycraft-p3-') {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(ws, 'context'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'config'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'config', 'guardrails.yaml'), path.join(ws, 'config', 'guardrails.yaml'));
  fs.copyFileSync(path.join(REPO_ROOT, 'config', 'invariants.txt'), path.join(ws, 'config', 'invariants.txt'));
  fs.writeFileSync(path.join(ws, 'logs', 'applications-log.json'), '[]\n', 'utf8');
  return ws;
}

function seedSyntheticWorkspace(ws) {
  fs.writeFileSync(
    path.join(ws, 'context', 'profile.md'),
    [
      '# Profile',
      '- full_name: Samir Haddad',
      '- email: samir.haddad@synthetic.example',
      '- phone: +20 100 555 0199',
      '- location: Alexandria, Egypt',
      '- linkedin: https://linkedin.com/in/samir-haddad-synth',
      '- github: https://github.com/samir-haddad-synth',
      '- portfolio: https://samir-synth.example.dev',
      '- notice_period: 14 days',
      '- work_authorization: Authorized in Egypt; remote contractor ready',
    ].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'cv.md'),
    [
      '# Samir Haddad — Staff Platform Engineer',
      'Skills: Node.js, TypeScript, PostgreSQL, Kubernetes',
      '## Experience',
      '### Staff Platform Engineer — DeltaPay (2021-01 – Present)',
      '- Built payment orchestration pipelines in Node.js and TypeScript handling 1,200 req/s.',
      '## Education',
      '- B.Sc. Computer Engineering, Alexandria University (2018)',
    ].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'resume-data.json'),
    JSON.stringify({
      schema_version: '1.0',
      owner_verified: true,
      first_name: 'Samir',
      last_name: 'Haddad',
      email: 'samir.haddad@synthetic.example',
      phone_country_code: '+20',
      phone_national: '100 555 0199',
      city_autocomplete: 'Alexandria, Egypt',
      headline: 'Staff Platform Engineer (Node.js & TypeScript)',
      summary: 'Platform engineer specializing in Node.js, TypeScript, and PostgreSQL.',
      linkedin_url: 'https://linkedin.com/in/samir-haddad-synth',
      github_url: 'https://github.com/samir-haddad-synth',
      portfolio_url: 'https://samir-synth.example.dev',
      skills_order: ['Node.js', 'TypeScript', 'PostgreSQL', 'Kubernetes'],
      skills_with_years: { 'Node.js': 7, TypeScript: 6, PostgreSQL: 5, Kubernetes: 3 },
      work_history: [
        {
          employer: 'DeltaPay',
          title: 'Staff Platform Engineer',
          start_date: '2021-01',
          end_date: null,
          current: true,
          bullets: ['Built payment orchestration pipelines in Node.js and TypeScript handling 1,200 req/s.'],
        },
      ],
      education: [{ institution: 'Alexandria University', degree: 'B.Sc. Computer Engineering', end_date: '2018' }],
      fact_provenance: {
        source: 'context/cv.md',
        owner_verified: true,
        verified_facts: ['7 years Node.js'],
        inferred_facts: [],
        missing_info: [],
      },
    }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'form-answers.yaml'),
    [
      'owner_verified: true',
      'questions:',
      '  - match: ["require sponsorship", "visa sponsorship"]',
      '    answer: "No"',
      '  - match: ["expected salary", "salary expectation"]',
      '    answer: "95000"',
      'skills_years:',
      '  Node.js: 7',
      '  TypeScript: 6',
    ].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws, 'context', 'preferences.yaml'),
    'min_match_score: 7\nwork_mode: remote\ncurrency: USD\nmin_salary: 90000\n',
    'utf8',
  );
}

function makeStatefulMockCdp(jobUrl, fieldsDef, { pdfConfirmedBadge = true } = {}) {
  const liveState = {
    url: jobUrl,
    title: 'Mock Employer — Role',
    fields: fieldsDef.map(f => ({ ...f, value: f.value || '', files: f.files || [] })),
  };
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    const sub = args[0];
    if (sub === 'snapshot') {
      return {
        exitCode: 0,
        data: {
          ok: true,
          target_id: 'TAB-MOCK-1',
          url: liveState.url,
          title: liveState.title,
          fields: liveState.fields.map(f => ({ ...f })),
        },
      };
    }
    if (sub === 'upload') {
      const sel = args[1];
      const filePath = args[2];
      const f = liveState.fields.find(x => x.selector === sel);
      if (!f) return { exitCode: 1, data: { ok: false, upload_state: 'upload_failed', error: 'Field missing' } };
      f.value = path.basename(filePath);
      f.files = [path.basename(filePath)];
      return {
        exitCode: 0,
        data: {
          ok: true,
          uploaded: true,
          upload_state: 'upload_verified',
          input_file_selected: true,
          visible_attachment_confirmed: pdfConfirmedBadge,
          server_receipt_verified: false,
          verification_scope: pdfConfirmedBadge ? 'visible_attachment_confirmed' : 'browser_input_selected_pending_submit',
          dom_confirmed: pdfConfirmedBadge,
        },
      };
    }
    if (sub === 'fill') {
      const sel = args[1];
      const val = args[2];
      const f = liveState.fields.find(x => x.selector === sel);
      if (!f) return { exitCode: 1, data: { ok: false, error: `Missing selector ${sel}` } };
      if (f.tag === 'select' && Array.isArray(f.options)) {
        const match = f.options.find(o => o.value === val || o.text === val);
        if (!match) {
          return {
            exitCode: 1,
            data: {
              ok: false,
              blocked_by: 'unsupported_control',
              error: `No matching option "${val}"`,
              available_options: f.options,
            },
          };
        }
        f.value = match.value;
      } else {
        f.value = String(val);
      }
      return { exitCode: 0, data: { ok: true, filled: true } };
    }
    throw new Error(`Unexpected CDP command in mock: ${args.join(' ')}`);
  };
  return { runner, liveState, calls };
}

test('1. Unified Application State Machine enforces all 17 states and blocks unsafe transitions', () => {
  assert.deepEqual(UNIFIED_APPLICATION_STATES, [
    'discovered',
    'matched',
    'resume_preparing',
    'resume_ready',
    'application_opened',
    'upload_pending',
    'upload_verified',
    'fields_filling',
    'fields_verified',
    'ready_for_approval',
    'approved_for_submission',
    'submitting',
    'submitted_confirmed',
    'submitted_unconfirmed',
    'submission_failed',
    'submission_uncertain',
    'manual_handoff',
  ]);

  const fakeHash = 'a'.repeat(64);

  // Prevent review/resume_ready before PDF validation
  const beforePdf = validateUnifiedStateTransition('resume_preparing', 'resume_ready', { pdf_validated: false, pdf_sha256: null });
  assert.equal(beforePdf.ok, false);
  assert.equal(beforePdf.code, 'pdf_validation_required');

  // Prevent approval before form validation
  const apprBeforeVal = validateUnifiedStateTransition('resume_ready', 'approved_for_submission', { approval_id: 'appr_1' });
  assert.equal(apprBeforeVal.ok, false);

  // Prevent ready_for_approval while required fields remain incomplete
  const missingReq = validateUnifiedStateTransition('fields_verified', 'ready_for_approval', {
    pdf_validated: true,
    pdf_sha256: fakeHash,
    upload_verified: true,
    form_read_back_verified: true,
    mismatches_count: 0,
    missing_required_count: 2,
    unsupported_controls_count: 0,
    blocking_issues_count: 0,
    form_state_sha256: fakeHash,
    payload_sha256: fakeHash,
  });
  assert.equal(missingReq.ok, false);
  assert.equal(missingReq.code, 'incomplete_required_fields');

  // Prevent treating manual_handoff as successful preparation
  const handoffToReady = validateUnifiedStateTransition('manual_handoff', 'ready_for_approval', {
    pdf_validated: true,
    pdf_sha256: fakeHash,
    upload_verified: true,
    form_read_back_verified: true,
    form_state_sha256: fakeHash,
    payload_sha256: fakeHash,
  });
  assert.equal(handoffToReady.ok, false);

  // Prevent actual submission execution in Phase 3
  const phase3Submit = validateUnifiedStateTransition('approved_for_submission', 'submitting', {});
  assert.equal(phase3Submit.ok, false);
  assert.equal(phase3Submit.code, 'phase3_submission_disabled');

  // Prevent approval with changed payload hash
  const changedPayload = validateUnifiedStateTransition('ready_for_approval', 'approved_for_submission', {
    approval_id: 'appr_1',
    payload_sha256: 'b'.repeat(64),
    bound_payload_sha256: fakeHash,
    missing_required_count: 0,
  });
  assert.equal(changedPayload.ok, false);
  assert.equal(changedPayload.code, 'approval_payload_changed');

  // Upload verification is distinct from submission confirmation
  const upOk = validateUnifiedStateTransition('upload_pending', 'upload_verified', {
    upload_verified: true,
    input_file_selected: true,
  });
  assert.equal(upOk.ok, true);
  assert.equal(validateUnifiedStateTransition('upload_verified', 'submitted_confirmed', {}).ok, false);
});

test('2. Zero-friction preparation reaches ready_for_approval without intermediate prompts and emits complete Consolidated Review', async (t) => {
  const ws = makeTempWs('veycraft-p3-ready-');
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  seedSyntheticWorkspace(ws);

  const jobUrl = 'https://boards.greenhouse.io/orbital/jobs/7001';
  const mock = makeStatefulMockCdp(jobUrl, [
    { selector: '#full_name', tag: 'input', type: 'text', label: 'Full Name', required: true },
    { selector: '#email', tag: 'input', type: 'email', label: 'Email', required: true },
    { selector: '#phone', tag: 'input', type: 'tel', label: 'Phone', required: true },
    { selector: '#location', tag: 'input', type: 'text', label: 'Location', required: true },
    { selector: '#sponsorship', tag: 'input', type: 'text', label: 'Do you require visa sponsorship?', required: true },
    { selector: '#salary', tag: 'input', type: 'number', label: 'Expected Salary (USD)', required: true },
    { selector: '#resume', tag: 'input', type: 'file', label: 'Resume PDF', accept: '.pdf', required: true },
  ], { pdfConfirmedBadge: true });

  const prep = await prepareApplicationForApproval(ws, {
    jobInput: {
      title: 'Staff Platform Engineer',
      company: 'Orbital Cloud',
      url: jobUrl,
      location: 'Alexandria, Egypt',
      work_mode: 'remote',
      required_skills: ['Node.js', 'TypeScript', 'PostgreSQL'],
      description: 'Remote Staff Platform Engineer with Node.js & TypeScript.',
    },
    targetId: 'TAB-MOCK-1',
    preferPdfEngine: 'native',
  }, { cdpRunnerImpl: mock.runner });

  assert.equal(prep.ok, true);
  assert.equal(prep.unified_state, 'ready_for_approval');
  assert.equal(prep.ready_for_approval, true);
  assert.equal(prep.needs_user_input, false);
  assert.equal(prep.submission_authorized, false);
  assert.equal(prep.submitted, false);

  // Inspect all 6 required sections of Consolidated Pre-Submit Review
  const cr = prep.consolidated_review;
  assert.equal(cr.unified_state, 'ready_for_approval');
  assert.equal(cr.job_details.job_title, 'Staff Platform Engineer');
  assert.equal(cr.job_details.company, 'Orbital Cloud');
  assert.equal(cr.job_details.country, 'Egypt');
  assert.equal(cr.job_details.work_arrangement, 'remote');
  assert.equal(cr.job_details.original_application_url, jobUrl);
  assert.ok(cr.job_details.job_id);

  assert.equal(cr.resume.filename, 'resume.pdf');
  assert.ok(cr.resume.size_bytes > 0);
  assert.match(cr.resume.sha256, /^[0-9a-f]{64}$/);
  assert.equal(cr.resume.validation_result.valid, true);
  assert.ok(cr.resume.resume_version);

  assert.equal(cr.applicant_information.name, 'Samir Haddad');
  assert.equal(cr.applicant_information.email, 'samir.haddad@synthetic.example');
  assert.equal(cr.applicant_information.phone, '+20 100 555 0199');
  assert.equal(cr.applicant_information.location, 'Alexandria, Egypt');
  assert.equal(cr.applicant_information.availability, '14 days');
  assert.equal(cr.applicant_information.work_authorization, 'Authorized in Egypt; remote contractor ready');

  assert.ok(cr.application_answers.some(a => a.selector === '#salary' && a.proposed_answer === '95000'));
  assert.equal(cr.upload_verification.browser_input_file_selected, true);
  assert.equal(cr.upload_verification.visible_attachment_confirmed, true);
  assert.equal(cr.upload_verification.server_receipt_verified, false);
  assert.equal(cr.upload_verification.verification_scope, 'visible_attachment_confirmed');

  assert.equal(cr.form_verification.required_fields_completed, true);
  assert.equal(cr.form_verification.read_back_comparison_successful, true);
  assert.equal(cr.form_verification.missing_answers.required.length, 0);
  assert.equal(cr.form_verification.unsupported_controls.length, 0);
  assert.match(cr.payload_sha256, /^[0-9a-f]{64}$/);

  // Verify persisted unified state history passed cleanly through intermediate stages
  const appSt = readApplicationState(ws, prep.review.pdf_path.replace(/\/resume\.pdf$/, ''));
  assert.equal(appSt.exists, true);
  assert.equal(appSt.state.current_state, 'ready_for_approval');
  const visited = appSt.state.state_history.map(h => h.to);
  for (const s of ['resume_preparing', 'resume_ready', 'application_opened', 'upload_pending', 'upload_verified', 'fields_filling', 'fields_verified', 'ready_for_approval']) {
    assert.ok(visited.includes(s), `Expected state history to visit "${s}", saw: ${visited.join(' -> ')}`);
  }
});

test('3. Consolidated Missing-Info Request gathers multiple missing questions once, distinguishes optional, and blocks premature approval', async (t) => {
  const ws = makeTempWs('veycraft-p3-missing-');
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  seedSyntheticWorkspace(ws);

  const jobUrl = 'https://boards.greenhouse.io/helios/jobs/8002';
  const mock = makeStatefulMockCdp(jobUrl, [
    { selector: '#full_name', tag: 'input', type: 'text', label: 'Full Name', required: true },
    { selector: '#email', tag: 'input', type: 'email', label: 'Email', required: true },
    { selector: '#work_weekend', tag: 'select', type: 'select', label: 'Weekend on-call availability?', required: true, options: [{ value: '', text: 'Select' }, { value: 'Yes', text: 'Yes' }, { value: 'No', text: 'No' }] },
    { selector: '#clearance_id', tag: 'input', type: 'text', label: 'EU Blue Card Eligibility?', required: true },
    { selector: '#referral', tag: 'input', type: 'text', label: 'How did you hear about us?', required: false },
    { selector: '#resume', tag: 'input', type: 'file', label: 'Resume PDF', accept: '.pdf', required: true },
  ]);

  const prep = await prepareApplicationForApproval(ws, {
    jobInput: {
      title: 'Backend Reliability Engineer',
      company: 'Helios Systems',
      url: jobUrl,
      location: 'Remote',
      required_skills: ['Node.js', 'PostgreSQL'],
      description: 'Backend SRE with Node.js.',
    },
    targetId: 'TAB-MOCK-1',
    preferPdfEngine: 'native',
  }, { cdpRunnerImpl: mock.runner });

  assert.equal(prep.ok, true);
  assert.equal(prep.unified_state, 'fields_filling');
  assert.equal(prep.ready_for_approval, false);
  assert.equal(prep.needs_user_input, true);

  // Must ask BOTH required unknowns at once, distinguish optional, explain why required, and NOT re-ask profile fields
  const req = prep.consolidated_missing_info;
  assert.equal(req.consolidated, true);
  assert.equal(req.missing_required_count, 2);
  assert.equal(req.optional_missing_count, 1);
  assert.deepEqual(req.missing_required.map(m => m.selector).sort(), ['#clearance_id', '#work_weekend']);
  assert.equal(req.optional_missing[0].selector, '#referral');
  assert.ok(req.missing_required.every(m => typeof m.why_required === 'string' && m.why_required.length > 10));
  assert.equal(req.missing_required.some(m => m.selector === '#full_name' || m.selector === '#email'), false, 'Must NEVER re-ask already verified profile data');

  // Issuing approval while required questions remain missing MUST fail closed
  const premAppr = authorizePreparedApplication(ws, {
    id: prep.triage_id,
    authorizationStatement: 'FINAL APPROVAL TO SUBMIT',
  });
  assert.equal(premAppr.ok, false);
  assert.equal(premAppr.approved, false);
  assert.equal(premAppr.blocked_by, 'not_ready_for_approval');
  assert.equal(premAppr.submission_authorized, false);
});

test('4. Corrections Case A vs Case B, no unnecessary PDF rebuild, approval invalidation, and explicit authorization validation', async (t) => {
  const ws = makeTempWs('veycraft-p3-corr-');
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  seedSyntheticWorkspace(ws);

  const jobUrl = 'https://jobs.lever.co/aurora/9003';
  const mock = makeStatefulMockCdp(jobUrl, [
    { selector: '#full_name', tag: 'input', type: 'text', label: 'Full Name', required: true },
    { selector: '#email', tag: 'input', type: 'email', label: 'Email', required: true },
    { selector: '#salary', tag: 'input', type: 'number', label: 'Expected Salary (USD)', required: true },
    { selector: '#oncall', tag: 'input', type: 'text', label: 'On-call rotation ok?', required: true },
    { selector: '#resume', tag: 'input', type: 'file', label: 'Resume PDF', accept: '.pdf', required: true },
  ]);

  // Initial prep pauses for #oncall
  const prep1 = await prepareApplicationForApproval(ws, {
    jobInput: {
      title: 'Principal API Engineer',
      company: 'Aurora Labs',
      url: jobUrl,
      location: 'Remote',
      required_skills: ['Node.js', 'TypeScript'],
      description: 'API engineering in TypeScript.',
    },
    targetId: 'TAB-MOCK-1',
    preferPdfEngine: 'native',
  }, { cdpRunnerImpl: mock.runner });
  assert.equal(prep1.unified_state, 'fields_filling');
  const jobMeta = getTriageJob(ws, prep1.triage_id);
  const initialPdfSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(ws, jobMeta.resume_folder, 'resume.pdf'))).digest('hex');

  // Case A: Provide missing answer + salary correction WITHOUT submit authorization -> ready_for_approval, NO approval!
  const caseA = await applyApplicationCorrections(ws, {
    id: prep1.triage_id,
    corrections: { '#oncall': 'Yes', '#salary': '105000' },
    persistToFormAnswers: true,
    authorizeContextSave: true,
    explicitSubmitAuthorization: false,
    targetId: 'TAB-MOCK-1',
  }, { cdpRunnerImpl: mock.runner });

  assert.equal(caseA.ok, true);
  assert.equal(caseA.case, 'corrections_only');
  assert.equal(caseA.regenerated_pdf, false, 'Field correction must NOT regenerate PDF unnecessarily');
  assert.equal(caseA.persisted_to_form_answers, true);
  assert.equal(caseA.unified_state, 'ready_for_approval');
  assert.equal(caseA.approval_created, false);
  assert.equal(caseA.submission_authorized, false);
  assert.equal(caseA.submitted, false);
  const afterCaseAPdfSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(ws, jobMeta.resume_folder, 'resume.pdf'))).digest('hex');
  assert.equal(afterCaseAPdfSha, initialPdfSha);

  // Grant single-use approval on Case A state
  const grantA = authorizePreparedApplication(ws, {
    id: prep1.triage_id,
    selector: '#submit_app',
    authorizationStatement: 'FINAL APPROVAL TO SUBMIT',
  });
  assert.equal(grantA.ok, true);
  assert.equal(grantA.unified_state, 'approved_for_submission');
  assert.equal(grantA.pdf_sha256, initialPdfSha);
  assert.equal(grantA.payload_sha256, caseA.payload_sha256);

  // Ambiguous / blanket / negated statement in Case B MUST fail closed AND still invalidate grantA!
  const badAuth = await applyApplicationCorrections(ws, {
    id: prep1.triage_id,
    corrections: { '#salary': '110000' },
    explicitSubmitAuthorization: true,
    authorizationStatement: 'approve all jobs automatically',
    targetId: 'TAB-MOCK-1',
  }, { cdpRunnerImpl: mock.runner });
  assert.equal(badAuth.ok, false);
  assert.equal(badAuth.blocked_by, 'blanket_approval_rejected');
  assert.equal(badAuth.approval_created, false);
  assert.equal(badAuth.submission_authorized, false);
  assert.ok(badAuth.invalidated_approvals.includes(grantA.approval_id));

  // Verify invalidated grantA cannot be consumed!
  const consumeInvalidated = verifyAndConsumeSubmitApproval(ws, {
    approvalToken: grantA.approval_token,
    url: jobUrl,
    selector: '#submit_app',
    formStateSha256: grantA.form_state_sha256,
  });
  assert.equal(consumeInvalidated.ok, false);
  assert.equal(consumeInvalidated.blocked_by, 'approval_invalidated_payload_changed');

  // Case B: Correction + unambiguous explicit authorization for this corrected application -> binds NEW payload hash
  const caseB = await applyApplicationCorrections(ws, {
    id: prep1.triage_id,
    corrections: { '#salary': '115000' },
    explicitSubmitAuthorization: true,
    authorizationStatement: `Approve and submit corrected application for Aurora Labs (${prep1.job_id})`,
    targetSelector: '#submit_app',
    targetId: 'TAB-MOCK-1',
  }, { cdpRunnerImpl: mock.runner });

  assert.equal(caseB.ok, true);
  assert.equal(caseB.case, 'corrections_with_explicit_authorization');
  assert.equal(caseB.unified_state, 'approved_for_submission');
  assert.equal(caseB.approval_created, true);
  assert.equal(caseB.submission_authorized, true);
  assert.equal(caseB.submitted, false, 'Phase 3 must NEVER submit');
  assert.notEqual(caseB.payload_sha256, grantA.payload_sha256);
  assert.equal(caseB.approval.payload_sha256, caseB.consolidated_review.payload_sha256);

  // Tampering with PDF hash or payload hash must reject grantB; single-use consumption succeeds once then fails!
  const badPdfHashCheck = verifyAndConsumeSubmitApproval(ws, {
    approvalToken: caseB.approval_token,
    url: jobUrl,
    selector: '#submit_app',
    formStateSha256: caseB.approval.form_state_sha256,
    pdfSha256: 'f'.repeat(64),
  });
  assert.equal(badPdfHashCheck.ok, false);
  assert.equal(badPdfHashCheck.blocked_by, 'approval_pdf_hash_mismatch');

  const okConsume = verifyAndConsumeSubmitApproval(ws, {
    approvalToken: caseB.approval_token,
    url: jobUrl,
    selector: '#submit_app',
    formStateSha256: caseB.approval.form_state_sha256,
    pdfSha256: caseB.approval.pdf_sha256,
    payloadSha256: caseB.approval.payload_sha256,
    jobId: caseB.approval.job_id,
    company: caseB.approval.company,
  });
  assert.equal(okConsume.ok, true);

  const reuseConsume = verifyAndConsumeSubmitApproval(ws, {
    approvalToken: caseB.approval_token,
    url: jobUrl,
    selector: '#submit_app',
    formStateSha256: caseB.approval.form_state_sha256,
  });
  assert.equal(reuseConsume.ok, false);
  assert.equal(reuseConsume.blocked_by, 'approval_already_used');
});

test('5. Multiple independently prepared applications have isolated reviews, payloads, and zero approval leakage', async (t) => {
  const ws = makeTempWs('veycraft-p3-multi-');
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  seedSyntheticWorkspace(ws);

  const url1 = 'https://boards.greenhouse.io/companyone/jobs/111';
  const url2 = 'https://jobs.ashbyhq.com/companytwo/roles/222';

  const mkFields = () => ([
    { selector: '#full_name', tag: 'input', type: 'text', label: 'Full Name', required: true },
    { selector: '#email', tag: 'input', type: 'email', label: 'Email', required: true },
    { selector: '#resume', tag: 'input', type: 'file', label: 'Resume PDF', accept: '.pdf', required: true },
  ]);

  const mock1 = makeStatefulMockCdp(url1, mkFields());
  const mock2 = makeStatefulMockCdp(url2, mkFields());

  const prep1 = await prepareApplicationForApproval(ws, {
    jobInput: { title: 'Platform Engineer', company: 'Company One', url: url1, location: 'Remote', required_skills: ['Node.js'], description: 'Node.js role' },
    targetId: 'TAB-1',
    preferPdfEngine: 'native',
  }, { cdpRunnerImpl: mock1.runner });

  const prep2 = await prepareApplicationForApproval(ws, {
    jobInput: { title: 'Backend Engineer', company: 'Company Two', url: url2, location: 'Remote', required_skills: ['TypeScript'], description: 'TypeScript role' },
    targetId: 'TAB-2',
    preferPdfEngine: 'native',
  }, { cdpRunnerImpl: mock2.runner });

  assert.equal(prep1.unified_state, 'ready_for_approval');
  assert.equal(prep2.unified_state, 'ready_for_approval');
  assert.notEqual(prep1.job_id, prep2.job_id);
  assert.notEqual(prep1.payload_sha256, prep2.payload_sha256);

  // Approve ONLY Job 1
  const appr1 = authorizePreparedApplication(ws, {
    id: prep1.triage_id,
    selector: '#submit_app',
    authorizationStatement: `FINAL APPROVAL TO SUBMIT ${prep1.job_id}`,
  });
  assert.equal(appr1.ok, true);
  assert.equal(appr1.unified_state, 'approved_for_submission');

  // Job 2 MUST still be unapproved (`ready_for_approval`, active_approval_id === null)
  const job2View = getTriageJob(ws, prep2.triage_id);
  const job2State = readApplicationState(ws, job2View.resume_folder);
  assert.equal(job2State.state.current_state, 'ready_for_approval');
  assert.equal(job2State.state.active_approval_id, null);

  // Job 1 token MUST fail closed against Job 2 URL / origin / jobId / company!
  const crossUrl = verifyAndConsumeSubmitApproval(ws, {
    approvalToken: appr1.approval_token,
    url: url2,
    selector: '#submit_app',
    formStateSha256: prep2.consolidated_review.form_state_sha256,
  });
  assert.equal(crossUrl.ok, false);
  assert.equal(crossUrl.blocked_by, 'approval_url_mismatch');

  const crossJobId = verifyAndConsumeSubmitApproval(ws, {
    approvalToken: appr1.approval_token,
    url: url1,
    selector: '#submit_app',
    formStateSha256: appr1.form_state_sha256,
    jobId: prep2.job_id,
  });
  assert.equal(crossJobId.ok, false);
  assert.equal(crossJobId.blocked_by, 'approval_job_mismatch');

  // Explicit authorization statement naming Job 1 cannot authorize Job 2
  const leakAuth = authorizePreparedApplication(ws, {
    id: prep2.triage_id,
    selector: '#submit_app',
    authorizationStatement: `Approve and submit ${prep1.job_id}`,
  });
  assert.equal(leakAuth.ok, false);
  assert.equal(leakAuth.blocked_by, 'authorization_job_mismatch');
});

test('6. Backward compatibility with legacy manifests, triage states, explicit authorization parser, and non-submitting CLI assist --auto-prepare', async (t) => {
  const ws = makeTempWs('veycraft-p3-compat-');
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  seedSyntheticWorkspace(ws);

  // Legacy triage + manifest + guided-fill mapping checks
  assert.equal(mapLegacyToUnifiedState({ triageJob: { triage_state: 'new' } }), 'discovered');
  assert.equal(mapLegacyToUnifiedState({ triageJob: { triage_state: 'matched' } }), 'matched');
  assert.equal(mapLegacyToUnifiedState({ manifest: { preparation_state: 'needs_user_review', pdf: { validated: true } } }), 'resume_ready');
  assert.equal(mapLegacyToUnifiedState({ guidedFillState: { status: 'paused_auth_required' } }), 'manual_handoff');
  assert.equal(mapLegacyToUnifiedState({ receiptOutcome: 'submitted_unconfirmed' }), 'submitted_unconfirmed');

  // Authorization parser fail-closed checks
  assert.equal(parseExplicitSubmitAuthorization('').authorized, false);
  assert.equal(parseExplicitSubmitAuthorization('Changed salary to 105000').authorized, false);
  assert.equal(parseExplicitSubmitAuthorization('Do not submit yet, fixed salary').authorized, false);
  assert.equal(parseExplicitSubmitAuthorization('Approve all jobs').authorized, false);
  assert.equal(parseExplicitSubmitAuthorization('Final approval to submit this corrected application').authorized, true);

  // Legacy workflow job (shortlisted + startApplicationPreparation + reviewAndCorrect) seamlessly interoperates with Phase 3 CLI
  const url = 'https://boards.greenhouse.io/legacyco/jobs/333';
  const up = upsertDiscoveredJobs(ws, [{
    title: 'Software Engineer',
    company: 'LegacyCo',
    url,
    location: 'Remote',
    required_skills: ['Node.js'],
    description: 'Node.js role',
  }]);
  const tid = up.touched_ids[0];
  setTriageDecision(ws, { id: tid, decision: 'shortlisted' });
  startApplicationPreparation(ws, { id: tid, preferPdfEngine: 'native' });
  reviewAndCorrectTriagePreparation(ws, { id: tid, markReviewed: true, preferPdfEngine: 'native' });

  const mock = makeStatefulMockCdp(url, [
    { selector: '#full_name', tag: 'input', type: 'text', label: 'Full Name', required: true },
    { selector: '#email', tag: 'input', type: 'email', label: 'Email', required: true },
    { selector: '#resume', tag: 'input', type: 'file', label: 'Resume PDF', accept: '.pdf', required: true },
  ]);
  const cliOut = await runGuidedFillCli(ws, [tid, '--auto-prepare', '--json'], { cdpRunnerImpl: mock.runner });
  assert.equal(cliOut.exitCode, 0);
  assert.equal(cliOut.data.unified_state, 'ready_for_approval');
  assert.equal(cliOut.data.submission_authorized, false);
  assert.equal(cliOut.data.submitted, false);
});

test('7. Real Headless Chrome E2E: Zero-friction Phase 3 preparation -> Consolidated Missing Info -> Case A & Case B -> Multi-job isolation (zero real submit)', async (t) => {
  const browserBin = detectHeadlessBrowser();
  if (!browserBin) {
    t.skip('No local Chrome/Chromium/Edge executable available.');
    return;
  }

  await withChromeTestLock('phase3-real-chrome-e2e', async () => {
    const ws = makeTempWs('veycraft-p3-chrome-');
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p3-home-'));
    let server = null;
    let browserHandle = null;
    let submitHits = 0;

    try {
      seedSyntheticWorkspace(ws);

      server = http.createServer((req, res) => {
        const u = (req.url || '/').split('?')[0];
        if (u === '/submitted') {
          submitHits++;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h1>Submitted</h1>');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (u === '/jobs/alpha') {
          res.end(`<!doctype html><html><head><title>AlphaCo — Staff Platform Engineer</title></head><body>
            <h1>AlphaCo — Staff Platform Engineer</h1>
            <form id="app" action="/submitted" method="POST">
              <label for="full_name">Full Name</label>
              <input id="full_name" name="full_name" type="text" required />
              <label for="email">Email</label>
              <input id="email" name="email" type="email" required />
              <label for="sponsorship">Require Visa Sponsorship</label>
              <input id="sponsorship" name="sponsorship" type="text" required />
              <label for="salary">Expected Salary (USD)</label>
              <input id="salary" name="salary" type="number" required />
              <label for="oncall_shift">Willing to join EMEA on-call rotation?</label>
              <select id="oncall_shift" name="oncall_shift" required>
                <option value="">Select...</option>
                <option value="Yes">Yes</option>
                <option value="No">No</option>
              </select>
              <label for="notes">Additional Notes</label>
              <input id="notes" name="notes" type="text" />
              <label for="resume_file">Resume PDF</label>
              <input id="resume_file" name="resume_file" type="file" accept=".pdf" required />
              <div id="resume_badge"></div>
              <button id="submit_app" type="submit">Submit Application</button>
            </form>
            <script>
              document.getElementById('resume_file').addEventListener('change', (e) => {
                const f = e.target.files && e.target.files[0];
                document.getElementById('resume_badge').textContent = f ? ('Uploaded: ' + f.name) : '';
              });
            </script>
          </body></html>`);
          return;
        }
        res.end(`<!doctype html><html><head><title>BetaCo — Platform Lead</title></head><body>
          <h1>BetaCo — Platform Lead</h1>
          <form id="app" action="/submitted" method="POST">
            <label for="full_name">Full Name</label>
            <input id="full_name" name="full_name" type="text" required />
            <label for="email">Email</label>
            <input id="email" name="email" type="email" required />
            <label for="resume_file">Resume PDF</label>
            <input id="resume_file" name="resume_file" type="file" accept=".pdf" required />
            <button id="submit_app" type="submit">Submit Application</button>
          </form>
        </body></html>`);
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      const alphaUrl = `http://127.0.0.1:${port}/jobs/alpha`;
      const betaUrl = `http://127.0.0.1:${port}/jobs/beta`;

      browserHandle = await launchIsolatedHeadlessChrome({
        browserBin,
        profileDir: path.join(ws, 'workspace', '.chrome-profile'),
        closeCdpBrowserImpl: closeCdpBrowser,
        root: ws,
        home: fakeHome,
      });
      const cdpPort = browserHandle.port;

      // 1. Auto-prepare AlphaCo in real Chrome (hits 1 consolidated missing required question #oncall_shift + 1 optional #notes)
      const prepAlpha = await prepareApplicationForApproval(ws, {
        jobInput: {
          title: 'Staff Platform Engineer',
          company: 'AlphaCo',
          url: alphaUrl,
          location: 'Alexandria, Egypt',
          work_mode: 'remote',
          required_skills: ['Node.js', 'TypeScript'],
          description: 'Node.js and TypeScript platform engineering.',
        },
        port: cdpPort,
        allowLoopback: true,
        preferPdfEngine: 'native',
      }, { home: fakeHome });

      assert.equal(prepAlpha.ok, true);
      assert.equal(prepAlpha.unified_state, 'fields_filling');
      assert.equal(prepAlpha.needs_user_input, true);
      assert.equal(prepAlpha.consolidated_missing_info.missing_required_count, 1);
      assert.equal(prepAlpha.consolidated_missing_info.missing_required[0].selector, '#oncall_shift');
      assert.equal(prepAlpha.consolidated_missing_info.optional_missing_count, 1);
      assert.equal(prepAlpha.consolidated_missing_info.optional_missing[0].selector, '#notes');
      assert.equal(submitHits, 0);

      // 2. Case A: Provide missing #oncall_shift without approval -> reaches ready_for_approval, NO approval issued
      const corrA = await applyApplicationCorrections(ws, {
        id: prepAlpha.triage_id,
        corrections: { '#oncall_shift': 'Yes' },
        explicitSubmitAuthorization: false,
        port: cdpPort,
        targetId: prepAlpha.target_id,
        allowLoopback: true,
      }, { home: fakeHome });

      assert.equal(corrA.ok, true);
      assert.equal(corrA.case, 'corrections_only');
      assert.equal(corrA.unified_state, 'ready_for_approval');
      assert.equal(corrA.approval_created, false);
      assert.equal(corrA.consolidated_review.upload_verification.browser_input_file_selected, true);
      assert.equal(corrA.consolidated_review.upload_verification.visible_attachment_confirmed, true);
      assert.equal(corrA.consolidated_review.upload_verification.server_receipt_verified, false);
      assert.equal(submitHits, 0);

      // 3. Case B: Salary correction + explicit submission authorization -> single-use payload-bound approval, still NO Submit!
      const corrB = await applyApplicationCorrections(ws, {
        id: prepAlpha.triage_id,
        corrections: { '#salary': '102000' },
        explicitSubmitAuthorization: true,
        authorizationStatement: `Final approval to submit AlphaCo (${prepAlpha.job_id})`,
        targetSelector: '#submit_app',
        port: cdpPort,
        targetId: prepAlpha.target_id,
        allowLoopback: true,
      }, { home: fakeHome });

      assert.equal(corrB.ok, true);
      assert.equal(corrB.case, 'corrections_with_explicit_authorization');
      assert.equal(corrB.unified_state, 'approved_for_submission');
      assert.equal(corrB.approval_created, true);
      assert.equal(corrB.submission_authorized, true);
      assert.equal(corrB.submitted, false);
      assert.equal(submitHits, 0, 'Phase 3 MUST NOT perform actual submission');

      // 4. Prepare BetaCo independently -> stays strictly unapproved and rejects AlphaCo token
      const prepBeta = await prepareApplicationForApproval(ws, {
        jobInput: {
          title: 'Platform Lead',
          company: 'BetaCo',
          url: betaUrl,
          location: 'Remote',
          required_skills: ['Node.js'],
          description: 'Node.js Lead.',
        },
        port: cdpPort,
        allowLoopback: true,
        preferPdfEngine: 'native',
      }, { home: fakeHome });
      assert.equal(prepBeta.ok, true);
      assert.equal(prepBeta.unified_state, 'ready_for_approval');
      assert.equal(submitHits, 0);

      const snapBeta = await runCdpCli(ws, ['snapshot', '--fields-only', '--port', String(cdpPort), '--target-id', prepBeta.target_id, '--json'], { home: fakeHome, allowLoopbackNav: true });
      assert.equal(snapBeta.exitCode, 0);
      const leakCheck = verifyAndConsumeSubmitApproval(ws, {
        approvalToken: corrB.approval_token,
        url: betaUrl,
        selector: '#submit_app',
        formStateSha256: computeFormStateSha256('beta'),
      }, { home: fakeHome });
      assert.equal(leakCheck.ok, false);
      assert.equal(leakCheck.blocked_by, 'approval_url_mismatch');
    } finally {
      if (browserHandle) await browserHandle.close().catch(() => {});
      if (server) await new Promise(resolve => server.close(resolve)).catch(() => {});
      await new Promise(r => setTimeout(r, 250));
      try { fs.rmSync(ws, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
      try { fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* ignore */ }
    }
  });
});
