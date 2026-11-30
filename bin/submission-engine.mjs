// Zero-dependency Idempotent Submission, Preconditions Gate, Bounded Confirmation
// Polling, Receipt Persistence & Recovery Engine (Phase 4).
// Uses single-use job-bound approvals (bin/cdp-ops.mjs), unified state machine
// (bin/application-state.mjs), and observational post-submit receipts (bin/post-submit.mjs).
// NEVER clicks Submit twice, NEVER overrides uncertain outcomes, and NEVER uses unattended Autopilot.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isObj, isWithinDir, refuseSymlink, writeAtomic } from './fs-safety.mjs';
import {
  computeApplicationPayloadSha256,
  extractApplicationOrigin,
  normalizeApprovalUrlValue,
  normalizePdfBindingPath,
  readApplicationState,
  transitionApplicationState,
} from './application-state.mjs';
import {
  DEFAULT_CDP_PORT,
  executeGuardedSubmitClick,
  peekSubmitApprovalGrant,
  recordSubmitApprovalOutcome,
} from './cdp-ops.mjs';
import {
  readPreparationPackage,
} from './cv-tailor.mjs';
import {
  readGuidedFillState,
} from './guided-fill.mjs';
import {
  getTriageJob,
} from './job-triage.mjs';
import {
  classifyApplicationOwnership,
  readValidatedApplicationsLedger,
  readValidatedCvRegistry,
  SUBMITTED_STATUSES,
} from './career-intelligence.mjs';
import {
  capturePostSubmitReceipt,
  getSyncJournalPath,
  readSubmissionReceiptsIndex,
  recoverPendingPostSubmitSync,
} from './post-submit.mjs';

export const SUBMISSION_ATTEMPT_SCHEMA_VERSION = 1;
export const SUBMISSION_ATTEMPT_FILENAME = 'submission-attempt.json';
export const SUBMISSION_LOCK_FILENAME = '.submit.lock';

const SUBMITTED_STATUS_SET = new Set(SUBMITTED_STATUSES);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function getSubmissionAttemptPath(root, folderRel) {
  return path.join(path.resolve(root), folderRel, SUBMISSION_ATTEMPT_FILENAME);
}

export function getSubmissionLockPath(root, folderRel) {
  return path.join(path.resolve(root), folderRel, SUBMISSION_LOCK_FILENAME);
}

export function readSubmissionAttempt(root, folderRel, { home = os.homedir() } = {}) {
  if (!root || !folderRel || typeof folderRel !== 'string') return { exists: false, attempt: null };
  const resolvedRoot = path.resolve(root);
  const abs = getSubmissionAttemptPath(resolvedRoot, folderRel);
  if (!isWithinDir(abs, resolvedRoot) || !fs.existsSync(abs)) {
    return { exists: false, path: `${folderRel}/${SUBMISSION_ATTEMPT_FILENAME}`, attempt: null };
  }
  refuseSymlink(abs, resolvedRoot, home);
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
  return {
    exists: true,
    path: `${folderRel}/${SUBMISSION_ATTEMPT_FILENAME}`,
    attempt: parsed,
  };
}

function writeSubmissionAttempt(root, folderRel, attemptDoc, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const abs = getSubmissionAttemptPath(resolvedRoot, folderRel);
  const safeDoc = {
    schema_version: SUBMISSION_ATTEMPT_SCHEMA_VERSION,
    ...attemptDoc,
    auto_submit: false,
  };
  writeAtomic(abs, JSON.stringify(safeDoc, null, 2) + '\n', {
    mode: 0o600,
    boundary: resolvedRoot,
    home,
  });
  return safeDoc;
}

export async function withSubmissionLock(root, folderRel, {
  jobId = null,
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  staleLockAgeMs = 120_000,
} = {}, fn) {
  const resolvedRoot = path.resolve(root);
  const lockPath = getSubmissionLockPath(resolvedRoot, folderRel);
  if (!isWithinDir(lockPath, resolvedRoot)) {
    throw new Error(`unsafe_lock_path: Submission lock path escapes workspace: "${folderRel}".`);
  }
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  refuseSymlink(lockPath, resolvedRoot, home);

  const nonce = crypto.randomBytes(8).toString('hex');
  const lockPayload = JSON.stringify({
    pid: process.pid,
    nonce,
    job_id: jobId || null,
    acquired_at: nowIso,
  }) + '\n';

  let fd = null;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeSync(fd, lockPayload, null, 'utf8');
    fs.closeSync(fd);
    fd = null;
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    if (err?.code === 'EEXIST') {
      // Check strictly whether owning PID is demonstrably dead & lock is stale before ever touching
      let removedStale = false;
      try {
        refuseSymlink(lockPath, resolvedRoot, home);
        const raw = fs.readFileSync(lockPath, 'utf8');
        const info = JSON.parse(raw);
        const ageMs = Date.now() - Date.parse(info?.acquired_at || '');
        if (
          info &&
          Number.isInteger(info.pid) &&
          info.pid !== process.pid &&
          !isPidAlive(info.pid) &&
          Number.isFinite(ageMs) &&
          ageMs > staleLockAgeMs
        ) {
          fs.unlinkSync(lockPath);
          removedStale = true;
        }
      } catch { /* active or unreadable -> treat as locked */ }

      if (removedStale) {
        fd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeSync(fd, lockPayload, null, 'utf8');
        fs.closeSync(fd);
        fd = null;
      } else {
        const lockErr = new Error(`submission_concurrent_blocked: Another submission attempt is currently active for "${jobId || folderRel}". Duplicate submission prevented.`);
        lockErr.code = 'submission_concurrent_blocked';
        throw lockErr;
      }
    } else {
      throw err;
    }
  }

  try {
    return await fn();
  } finally {
    try {
      if (fs.existsSync(lockPath)) {
        const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (cur?.nonce === nonce) {
          fs.unlinkSync(lockPath);
        }
      }
    } catch { /* ignore cleanup errors */ }
  }
}

export function formatSubmissionUserResult({
  outcome,
  attemptId = null,
  confirmationReference = null,
  receiptPath = null,
  failureEvidence = null,
  reason = null,
  duplicatePrevented = false,
} = {}) {
  const refPart = confirmationReference ? ` · Ref: ${confirmationReference}` : '';
  const attPart = attemptId ? ` · Attempt: ${attemptId}` : '';
  const rcptPart = receiptPath ? ` · Receipt: ${receiptPath}` : '';
  const dupPart = duplicatePrevented ? ' [duplicate prevented]' : '';

  switch (outcome) {
    case 'submitted_confirmed':
      return `Application submitted and confirmed${dupPart}${refPart}${attPart}${rcptPart}.`;
    case 'submitted_unconfirmed':
      return `Submission attempted but unconfirmed — do not retry automatically${attPart}${rcptPart}.`;
    case 'submission_failed':
      return `Submission failed${failureEvidence ? `: ${failureEvidence}` : (reason ? `: ${reason}` : '')}${attPart}${rcptPart}.`;
    case 'submission_uncertain':
    default:
      return `Submission outcome uncertain and further retry blocked${reason ? ` (${reason})` : ''}${attPart}${rcptPart}.`;
  }
}

// ---------------- 13-Point Submission Preconditions Verifier ----------------

export function verifySubmissionPreconditions(root, {
  id,
  approvalToken = null,
  selector = '#submit_app',
  targetId = null,
} = {}, {
  home = os.homedir(),
  nowMs = Date.now(),
} = {}) {
  const resolvedRoot = path.resolve(root);
  const job = getTriageJob(resolvedRoot, id, { home });
  if (!job.resume_folder || !job.linked_job_id) {
    return {
      ok: false,
      blocked_by: 'preparation_not_started',
      error: `Application "${id}" has no preparation package yet.`,
      job,
    };
  }

  const folderRel = job.resume_folder;
  const pkg = readPreparationPackage(resolvedRoot, folderRel, { home });
  if (!pkg.exists || !pkg.manifest) {
    return {
      ok: false,
      blocked_by: 'missing_preparation_manifest',
      error: `Preparation manifest is missing in "${folderRel}".`,
      job,
    };
  }

  // Ownership check on ledger if record exists
  const ledgerLoaded = readValidatedApplicationsLedger(resolvedRoot, { home });
  const cvLoaded = readValidatedCvRegistry(resolvedRoot, { home });
  const cvReg = cvLoaded.exists ? cvLoaded.registry : null;
  const ledgerRec = ledgerLoaded.records.find(r => String(r.job_id || '').trim().toLowerCase() === job.linked_job_id.toLowerCase()) || null;
  if (ledgerRec && !classifyApplicationOwnership(ledgerRec, cvReg).isOwner) {
    return {
      ok: false,
      blocked_by: 'third_party_blocked',
      error: `Refusing submission for third-party application "${ledgerRec.job_id}".`,
      job,
    };
  }

  const appLoaded = readApplicationState(resolvedRoot, folderRel, { home });
  const appState = appLoaded.state || null;
  const gfLoaded = readGuidedFillState(resolvedRoot, folderRel, { home });
  const gfState = gfLoaded.state || null;
  const attemptLoaded = readSubmissionAttempt(resolvedRoot, folderRel, { home });
  const prevAttempt = attemptLoaded.attempt || null;
  const receiptsLoaded = readSubmissionReceiptsIndex(resolvedRoot, folderRel, { home });
  const receiptsIdx = receiptsLoaded.index || null;

  // 1. Check unresolved interrupted receipt persistence first (must recover before declaring clean confirmation)
  const syncJournalExists = fs.existsSync(getSyncJournalPath(resolvedRoot, folderRel));
  if (prevAttempt?.receipt_persisted === false || syncJournalExists) {
    return {
      ok: false,
      blocked_by: 'submission_retry_blocked_uncertain',
      recovery_required: true,
      do_not_retry: true,
      outcome: prevAttempt?.outcome || 'submission_uncertain',
      attempt_id: prevAttempt?.attempt_id || null,
      receipt_path: prevAttempt?.receipt_path || null,
      error: `Previous submission attempt (${prevAttempt?.attempt_id || 'recorded'}) has incomplete receipt/lifecycle persistence. Run recovery instead of retrying submission.`,
      job,
    };
  }

  // 2. Check already confirmed as submitted (idempotent short-circuit -> ZERO click)
  const confirmedReceipt = Array.isArray(receiptsIdx?.attempts)
    ? receiptsIdx.attempts.find(a => a.outcome === 'submitted_confirmed')
    : null;
  const alreadyConfirmed = Boolean(
    (ledgerRec && SUBMITTED_STATUS_SET.has(String(ledgerRec.status || '').toLowerCase()) && ledgerRec.provenance?.receipt_verified === true) ||
    pkg.manifest.best_submission_outcome === 'submitted_confirmed' ||
    receiptsIdx?.best_outcome === 'submitted_confirmed' ||
    appState?.current_state === 'submitted_confirmed' ||
    prevAttempt?.outcome === 'submitted_confirmed',
  );
  if (alreadyConfirmed) {
    return {
      ok: true,
      already_submitted: true,
      duplicate_prevented: true,
      outcome: 'submitted_confirmed',
      job,
      folder_rel: folderRel,
      attempt_id: prevAttempt?.attempt_id || confirmedReceipt?.attempt_id || null,
      confirmation_reference: confirmedReceipt?.confirmation_reference || null,
      receipt_path: confirmedReceipt?.receipt_rel_path || pkg.manifest.confirmed_receipt_path || null,
      receipt: confirmedReceipt || null,
    };
  }

  // 2. Check unresolved previous attempt or do_not_retry flag -> BLOCK further Submit clicks!
  const prevGrantMeta = peekSubmitApprovalGrant(resolvedRoot, approvalToken, { home });
  const hasUncertainReceipt = Array.isArray(receiptsIdx?.attempts) &&
    receiptsIdx.attempts.some(a => a.outcome === 'submitted_unconfirmed' || a.outcome === 'submission_uncertain' || a.do_not_retry === true);
  const unresolvedAttempt = Boolean(
    prevAttempt && (
      prevAttempt.do_not_retry === true ||
      prevAttempt.status === 'dispatching' ||
      prevAttempt.status === 'dispatched_waiting_confirmation' ||
      prevAttempt.outcome === 'submitted_unconfirmed' ||
      prevAttempt.outcome === 'submission_uncertain'
    ),
  );
  const unresolvedState = appState?.current_state === 'submitting' ||
    appState?.current_state === 'submitted_unconfirmed' ||
    appState?.current_state === 'submission_uncertain';

  if (unresolvedAttempt || unresolvedState || hasUncertainReceipt || prevGrantMeta?.do_not_retry === true) {
    const blockedOutcome = prevAttempt?.outcome || receiptsIdx?.latest_outcome || appState?.current_state || 'submission_uncertain';
    return {
      ok: false,
      blocked_by: 'submission_retry_blocked_uncertain',
      do_not_retry: true,
      outcome: blockedOutcome === 'submitting' ? 'submission_uncertain' : blockedOutcome,
      attempt_id: prevAttempt?.attempt_id || prevGrantMeta?.attempt_id || null,
      receipt_path: prevAttempt?.receipt_path || null,
      error: `Refusing duplicate submission for "${job.linked_job_id}": prior attempt (${prevAttempt?.attempt_id || 'recorded'}) is "${blockedOutcome}" with do_not_retry=true. Recover or reconcile before taking further action.`,
      job,
    };
  }

  // 3. Check approval existence & binding (non-consuming peek)
  if (!approvalToken || typeof approvalToken !== 'string' || !approvalToken.trim()) {
    return {
      ok: false,
      blocked_by: 'missing_human_approval',
      error: 'Submission requires a valid, unconsumed, job-bound single-use approval token.',
      job,
    };
  }
  if (!prevGrantMeta) {
    return {
      ok: false,
      blocked_by: 'invalid_approval_token',
      error: 'Approval token not found in workspace store.',
      job,
    };
  }
  if (prevGrantMeta.invalidated === true) {
    return {
      ok: false,
      blocked_by: 'approval_invalidated_payload_changed',
      error: `Approval "${prevGrantMeta.approval_id}" was invalidated (${prevGrantMeta.invalidated_reason || 'payload changed'}).`,
      job,
    };
  }
  if (prevGrantMeta.consumed === true) {
    return {
      ok: false,
      blocked_by: 'approval_already_used',
      error: `Approval "${prevGrantMeta.approval_id}" has already been consumed (one-time use enforced).`,
      job,
    };
  }
  const expiresMs = Date.parse(prevGrantMeta.expires_at || '');
  if (!Number.isFinite(expiresMs) || nowMs > expiresMs) {
    return {
      ok: false,
      blocked_by: 'approval_expired',
      error: `Approval "${prevGrantMeta.approval_id}" expired at ${prevGrantMeta.expires_at}.`,
      job,
    };
  }
  if (String(prevGrantMeta.job_id || '').trim() !== String(job.linked_job_id).trim()) {
    return {
      ok: false,
      blocked_by: 'approval_job_mismatch',
      error: `Approval "${prevGrantMeta.approval_id}" belongs to job "${prevGrantMeta.job_id}", NOT "${job.linked_job_id}".`,
      job,
    };
  }

  // 4. Eligible application state (`approved_for_submission`, or `ready_for_approval` paired with valid payload-bound Phase 3 approval)
  const curState = appState?.current_state || null;
  const eligibleStates = new Set(['approved_for_submission', 'ready_for_approval']);
  if (!eligibleStates.has(curState)) {
    return {
      ok: false,
      blocked_by: 'not_eligible_for_submission',
      current_state: curState,
      error: `Application "${job.linked_job_id}" is in state "${curState || 'none'}" and is not eligible for submission (must be "approved_for_submission" or "ready_for_approval").`,
      job,
    };
  }

  // 5. Guided-fill & completeness verification
  if (!gfLoaded.exists || !gfState) {
    return {
      ok: false,
      blocked_by: 'missing_guided_fill_review',
      error: 'Consolidated guided form-fill review is missing; prepare and verify form first.',
      job,
    };
  }
  if (gfState.read_back_stale === true) {
    return {
      ok: false,
      blocked_by: 'review_stale_form_changed',
      error: 'Guided fill read-back verification is stale; revalidate form and re-approve before submitting.',
      job,
    };
  }
  if (
    (Array.isArray(gfState.unexpected_required_fields) && gfState.unexpected_required_fields.length > 0) ||
    (Array.isArray(gfState.unsupported_controls) && gfState.unsupported_controls.length > 0) ||
    (Array.isArray(gfState.mismatches) && gfState.mismatches.length > 0) ||
    (Array.isArray(gfState.blockers) && gfState.blockers.length > 0) ||
    gfState.consolidated_review?.ready_for_approval !== true
  ) {
    return {
      ok: false,
      blocked_by: 'incomplete_or_blocked_form',
      error: 'Form has missing required fields, unsupported controls, read-back mismatches, or unresolved blockers.',
      job,
    };
  }

  // 6. Target ID check
  const expectedTargetId = gfState.target_id || appState?.target_id || null;
  if (targetId && expectedTargetId && targetId !== expectedTargetId) {
    return {
      ok: false,
      blocked_by: 'target_id_mismatch',
      error: `Target ID "${targetId}" does not match verified Chrome target "${expectedTargetId}".`,
      job,
    };
  }

  // 7. PDF validation & live disk integrity check
  const manifest = pkg.manifest;
  if (manifest.pdf?.validated !== true || !SHA256_HEX_RE.test(String(manifest.pdf?.sha256 || '').trim())) {
    return {
      ok: false,
      blocked_by: 'pdf_validation_required',
      error: 'Tailored resume PDF has not passed validation.',
      job,
    };
  }
  const pdfRel = normalizePdfBindingPath(manifest.artifacts?.resume_pdf, resolvedRoot);
  if (!pdfRel) {
    return {
      ok: false,
      blocked_by: 'missing_pdf_artifact',
      error: 'Prepared manifest does not reference a tailored resume PDF.',
      job,
    };
  }
  const pdfAbs = path.resolve(resolvedRoot, pdfRel);
  if (!isWithinDir(pdfAbs, resolvedRoot) || !fs.existsSync(pdfAbs)) {
    return {
      ok: false,
      blocked_by: 'missing_pdf_artifact',
      error: `Tailored resume PDF missing at "${pdfRel}".`,
      job,
    };
  }
  refuseSymlink(pdfAbs, resolvedRoot, home);
  const pdfBuf = fs.readFileSync(pdfAbs);
  if (pdfBuf.subarray(0, 5).toString('utf8') !== '%PDF-' || !/%%EOF\b/.test(pdfBuf.subarray(Math.max(0, pdfBuf.length - 2048)).toString('latin1'))) {
    return {
      ok: false,
      blocked_by: 'invalid_pdf_artifact',
      error: `Resume PDF "${path.basename(pdfAbs)}" failed structural %PDF-/%%EOF verification.`,
      job,
    };
  }
  const livePdfSha = crypto.createHash('sha256').update(pdfBuf).digest('hex');
  if (livePdfSha !== String(manifest.pdf.sha256).toLowerCase()) {
    return {
      ok: false,
      blocked_by: 'approval_pdf_hash_mismatch',
      error: 'Resume PDF SHA-256 on disk no longer matches preparation-manifest.json.',
      job,
    };
  }
  if (prevGrantMeta.pdf_sha256 && livePdfSha !== String(prevGrantMeta.pdf_sha256).toLowerCase()) {
    return {
      ok: false,
      blocked_by: 'approval_pdf_hash_mismatch',
      error: 'Resume PDF SHA-256 on disk does not match approved grant pdf_sha256.',
      job,
    };
  }
  const pdfFilename = path.basename(pdfRel);
  if (gfState.attached_cv && gfState.attached_cv.filename && gfState.attached_cv.filename !== pdfFilename) {
    return {
      ok: false,
      blocked_by: 'cv_file_mismatch',
      error: `Attached CV filename "${gfState.attached_cv.filename}" differs from approved PDF "${pdfFilename}".`,
      job,
    };
  }

  // 8. Recompute application payload hash & verify URL/origin/form-hash match approval
  const activeUrl = gfState.active_url || gfState.expected_url || job.url || '';
  const normUrl = normalizeApprovalUrlValue(activeUrl);
  const origin = extractApplicationOrigin(normUrl || activeUrl);
  if (!normUrl || normUrl !== prevGrantMeta.normalized_url) {
    return {
      ok: false,
      blocked_by: 'approval_url_mismatch',
      error: `Application URL "${normUrl || '(empty)'}" does not match approved URL "${prevGrantMeta.normalized_url}".`,
      job,
    };
  }
  if (prevGrantMeta.application_origin && origin !== prevGrantMeta.application_origin) {
    return {
      ok: false,
      blocked_by: 'approval_origin_mismatch',
      error: `Application origin "${origin || '(empty)'}" does not match approved origin "${prevGrantMeta.application_origin}".`,
      job,
    };
  }
  const { payload_sha256: livePayloadSha256 } = computeApplicationPayloadSha256({
    jobId: job.linked_job_id,
    company: job.company,
    url: activeUrl,
    origin,
    pdfPath: pdfRel,
    pdfSha256: livePdfSha,
    formStateSha256: gfState.form_state_sha256,
    answers: gfState.populated_fields || [],
  });
  if (prevGrantMeta.payload_sha256 && livePayloadSha256 !== prevGrantMeta.payload_sha256) {
    return {
      ok: false,
      blocked_by: 'approval_payload_changed',
      error: 'Application payload SHA-256 changed after approval was granted.',
      job,
    };
  }
  if (appState?.payload_sha256 && livePayloadSha256 !== appState.payload_sha256) {
    return {
      ok: false,
      blocked_by: 'approval_payload_changed',
      error: 'Application state payload SHA-256 diverges from live prepared payload.',
      job,
    };
  }
  if (String(selector || '').trim() !== String(prevGrantMeta.selector || '').trim()) {
    return {
      ok: false,
      blocked_by: 'approval_selector_mismatch',
      error: `Submit selector "${selector}" does not match approved selector "${prevGrantMeta.selector}".`,
      job,
    };
  }

  return {
    ok: true,
    already_submitted: false,
    job,
    folder_rel: folderRel,
    manifest,
    app_state: appState,
    guided_fill_state: gfState,
    grant: prevGrantMeta,
    target_id: expectedTargetId,
    active_url: activeUrl,
    normalized_url: normUrl,
    origin,
    pdf_rel: pdfRel,
    pdf_filename: pdfFilename,
    pdf_sha256: livePdfSha,
    form_state_sha256: gfState.form_state_sha256,
    payload_sha256: livePayloadSha256,
  };
}

// ---------------- Guarded Idempotent Submit Orchestrator ----------------

export async function submitPreparedApplication(root, {
  id,
  approvalToken = null,
  selector = '#submit_app',
  port = DEFAULT_CDP_PORT,
  targetId = null,
  urlMatch = null,
  allowLoopback = false,
  pollTimeoutMs = 5000,
  pollIntervalMs = 200,
  followUpDays = null,
  followUpDate = null,
  _failAfterDispatch = null,
  _failReceiptPersist = false,
  _failAfterSyncStep = null,
} = {}, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  nowMs = Date.now(),
  sourceRoot = null,
  submitExecutorImpl = null,
  sleepImpl = undefined,
} = {}) {
  const resolvedRoot = path.resolve(root);
  const job = getTriageJob(resolvedRoot, id, { home });
  if (!job.resume_folder || !job.linked_job_id) {
    return {
      ok: false,
      submitted: false,
      blocked_by: 'preparation_not_started',
      error: `Application "${id}" has not been prepared yet.`,
    };
  }
  const folderRel = job.resume_folder;

  return await withSubmissionLock(resolvedRoot, folderRel, { jobId: job.linked_job_id, home, nowIso }, async () => {
    const pre = verifySubmissionPreconditions(resolvedRoot, {
      id: job.id,
      approvalToken,
      selector,
      targetId,
    }, { home, nowMs });

    if (pre.already_submitted) {
      const msg = formatSubmissionUserResult({
        outcome: 'submitted_confirmed',
        attemptId: pre.attempt_id,
        confirmationReference: pre.confirmation_reference,
        receiptPath: pre.receipt_path,
        duplicatePrevented: true,
      });
      return {
        ok: true,
        already_submitted: true,
        duplicate_prevented: true,
        dispatched: false,
        submitted: false,
        outcome: 'submitted_confirmed',
        unified_state: 'submitted_confirmed',
        attempt_id: pre.attempt_id,
        confirmation_reference: pre.confirmation_reference,
        receipt_path: pre.receipt_path,
        receipt: pre.receipt,
        message: msg,
      };
    }

    if (!pre.ok) {
      return {
        ok: false,
        dispatched: false,
        submitted: false,
        blocked_by: pre.blocked_by,
        do_not_retry: Boolean(pre.do_not_retry),
        outcome: pre.outcome || null,
        attempt_id: pre.attempt_id || null,
        receipt_path: pre.receipt_path || null,
        error: pre.error,
        message: pre.do_not_retry
          ? formatSubmissionUserResult({
              outcome: pre.outcome || 'submission_uncertain',
              attemptId: pre.attempt_id,
              receiptPath: pre.receipt_path,
              reason: pre.error,
            })
          : `Submission blocked (${pre.blocked_by}): ${pre.error}`,
      };
    }

    // Honor valid Phase 3 approval from `ready_for_approval` without prompting user a second time
    if (pre.app_state?.current_state === 'ready_for_approval') {
      transitionApplicationState(resolvedRoot, folderRel, {
        toState: 'approved_for_submission',
        reason: `Honoring valid single-use Phase 3 approval ${pre.grant.approval_id}`,
        ctx: {
          approval_id: pre.grant.approval_id,
          payload_sha256: pre.payload_sha256,
          bound_payload_sha256: pre.grant.payload_sha256 || pre.payload_sha256,
          form_state_sha256: pre.form_state_sha256,
          pdf_sha256: pre.pdf_sha256,
          missing_required_count: 0,
          unsupported_controls_count: 0,
        },
      }, { home, nowIso });
    }

    const attemptSeq = crypto.createHash('sha256')
      .update(`${pre.job.linked_job_id}|${pre.grant.approval_id}|${pre.payload_sha256}|${nowIso}`, 'utf8')
      .digest('hex')
      .slice(0, 10);
    const attemptId = `att_${attemptSeq}`;
    const resolvedTargetId = targetId || pre.target_id || null;

    const persistAttemptStart = () => {
      writeSubmissionAttempt(resolvedRoot, folderRel, {
        attempt_id: attemptId,
        approval_id: pre.grant.approval_id,
        application_id: pre.job.linked_application_id,
        job_id: pre.job.linked_job_id,
        triage_id: pre.job.id,
        company: pre.job.company,
        role_title: pre.job.title,
        target_id: resolvedTargetId,
        pdf_filename: pre.pdf_filename,
        pdf_sha256: pre.pdf_sha256,
        form_state_sha256: pre.form_state_sha256,
        payload_sha256: pre.payload_sha256,
        status: 'dispatching',
        click_dispatched: false,
        do_not_retry: true,
        outcome: null,
        receipt_persisted: false,
        receipt_path: null,
        started_at: nowIso,
        updated_at: nowIso,
      }, { home });
      transitionApplicationState(resolvedRoot, folderRel, {
        toState: 'submitting',
        reason: `Executing guarded Submit attempt ${attemptId}`,
        ctx: {
          allowPhase4SubmissionTransition: true,
          approval_consumed: true,
          submission_attempt_id: attemptId,
        },
        metadata: {
          active_approval_id: pre.grant.approval_id,
          submission_attempt_id: attemptId,
        },
      }, { home, nowIso });
    };

    const persistBeforeClick = () => {
      const curAtt = readSubmissionAttempt(resolvedRoot, folderRel, { home })?.attempt || {};
      writeSubmissionAttempt(resolvedRoot, folderRel, {
        ...curAtt,
        status: 'dispatched_waiting_confirmation',
        click_dispatched: true,
        do_not_retry: true,
        dispatched_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }, { home });
    };

    const livePreGuard = ({ target, inspected }) => {
      const liveTargetId = target?.id || null;
      if (resolvedTargetId && liveTargetId && liveTargetId !== resolvedTargetId) {
        return {
          ok: false,
          blocked_by: 'target_id_mismatch',
          error: `Live Chrome target "${liveTargetId}" does not match locked target "${resolvedTargetId}".`,
        };
      }
      // Verify live uploaded file matches approved filename
      const uploadedFiles = Array.isArray(inspected?.uploaded_files) ? inspected.uploaded_files : [];
      const attachedNames = uploadedFiles.flatMap(u => Array.isArray(u.files) ? u.files : []).filter(Boolean);
      if (uploadedFiles.length > 0 && !attachedNames.some(f => f.toLowerCase() === pre.pdf_filename.toLowerCase())) {
        return {
          ok: false,
          blocked_by: 'cv_file_mismatch',
          error: `Live DOM file input (${attachedNames.join(', ') || 'empty'}) does not match approved "${pre.pdf_filename}".`,
        };
      }
      return { ok: true };
    };

    let execRes;
    try {
      const execFn = typeof submitExecutorImpl === 'function' ? submitExecutorImpl : executeGuardedSubmitClick;
      execRes = await execFn(resolvedRoot, {
        selector,
        approvalToken,
        jobId: pre.job.linked_job_id,
        company: pre.job.company,
        pdfPath: pre.pdf_rel,
        pdfSha256: pre.pdf_sha256,
        payloadSha256: pre.payload_sha256,
        port,
        targetId: resolvedTargetId,
        urlMatch,
        pollTimeoutMs,
        pollIntervalMs,
        _failAfterDispatch,
      }, {
        home,
        sourceRoot,
        ...(sleepImpl ? { sleepImpl } : {}),
        preGuardCheck: livePreGuard,
        onAfterApprovalConsumed: persistAttemptStart,
        onBeforeClickDispatch: persistBeforeClick,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const curAttempt = readSubmissionAttempt(resolvedRoot, folderRel, { home });
      if (!curAttempt.exists) {
        // Failed before approval consumption / click -> untouched state, blocked cleanly
        return {
          ok: false,
          dispatched: false,
          submitted: false,
          blocked_by: err?.cdpErrorCode || 'submit_execution_failed',
          error: errMsg,
          message: `Submission halted before Submit click: ${errMsg}`,
        };
      }
      // Dispatched or after-approval crash -> treat strictly as uncertain with do_not_retry: true
      recordSubmitApprovalOutcome(resolvedRoot, pre.grant.approval_id, {
        outcome: 'submission_uncertain',
        doNotRetry: true,
      }, { home });
      execRes = {
        ok: false,
        dispatched: true,
        outcome: 'submission_uncertain',
        do_not_retry: true,
        transport_interrupted: true,
        error: errMsg,
      };
    }

    if (!execRes.dispatched) {
      return {
        ok: false,
        dispatched: false,
        submitted: false,
        blocked_by: execRes.blocked_by || 'submit_blocked',
        error: execRes.error,
        message: `Submission blocked (${execRes.blocked_by || 'precondition'}): ${execRes.error}`,
      };
    }

    // Build post-submit snapshot for durable observational receipt capture
    const outcomeSnapshot = isObj(execRes.snapshot)
      ? execRes.snapshot
      : {
          url: execRes.url_after || pre.active_url,
          title: '',
          text: execRes.error || 'Submission interrupted before confirmation could be inspected.',
          submit_still_visible: execRes.outcome !== 'submitted_unconfirmed',
          validation_errors: [],
        };

    const doNotRetry = execRes.outcome === 'submission_failed' ? false : true;
    const finalizedAt = new Date().toISOString();

    // Persist durable receipt + lifecycle sync
    let receiptRes;
    try {
      receiptRes = await capturePostSubmitReceipt(resolvedRoot, {
        id: pre.job.id,
        userSubmitted: execRes.outcome === 'submitted_confirmed' || execRes.outcome === 'submitted_unconfirmed',
        followUpDays,
        followUpDate,
        snapshotOverride: outcomeSnapshot,
        approvalId: pre.grant.approval_id,
        pdfFilename: pre.pdf_filename,
        pdfSha256: pre.pdf_sha256,
        payloadSha256: pre.payload_sha256,
        applicationUrl: pre.active_url,
        submittedAt: nowIso,
        attemptIdOverride: attemptId,
        doNotRetry,
        _failReceiptPersist,
        _failAfterSyncStep,
      }, { home, nowIso: finalizedAt });
    } catch (persistErr) {
      const pMsg = persistErr instanceof Error ? persistErr.message : String(persistErr);
      const existingAtt = readSubmissionAttempt(resolvedRoot, folderRel, { home })?.attempt || {};
      writeSubmissionAttempt(resolvedRoot, folderRel, {
        ...existingAtt,
        status: execRes.outcome || 'submission_uncertain',
        outcome: execRes.outcome || 'submission_uncertain',
        click_dispatched: true,
        do_not_retry: true,
        receipt_persisted: false,
        pending_receipt_snapshot: outcomeSnapshot,
        pending_receipt_meta: {
          approval_id: pre.grant.approval_id,
          pdf_filename: pre.pdf_filename,
          pdf_sha256: pre.pdf_sha256,
          payload_sha256: pre.payload_sha256,
          application_url: pre.active_url,
          submitted_at: nowIso,
          follow_up_days: followUpDays,
          follow_up_date: followUpDate,
        },
        last_error: pMsg,
        updated_at: finalizedAt,
      }, { home });
      transitionApplicationState(resolvedRoot, folderRel, {
        toState: 'submission_uncertain',
        reason: `Receipt persistence failed after Submit dispatch (${pMsg}); recovery required, do not retry.`,
        metadata: { active_approval_id: null, receipt_persisted: false },
      }, { home, nowIso: finalizedAt });

      return {
        ok: false,
        dispatched: true,
        submitted: false,
        outcome: 'submission_uncertain',
        unified_state: 'submission_uncertain',
        blocked_by: 'receipt_persistence_failed',
        recovery_required: true,
        do_not_retry: true,
        receipt_persisted: false,
        attempt_id: attemptId,
        approval_id: pre.grant.approval_id,
        error: pMsg,
        message: formatSubmissionUserResult({
          outcome: 'submission_uncertain',
          attemptId,
          reason: `receipt persistence failed (${pMsg})`,
        }),
      };
    }

    const finalOutcome = receiptRes.outcome;
    recordSubmitApprovalOutcome(resolvedRoot, pre.grant.approval_id, {
      outcome: finalOutcome,
      doNotRetry,
      receiptPath: receiptRes.receipt_path,
    }, { home });

    const completedAttempt = writeSubmissionAttempt(resolvedRoot, folderRel, {
      ...(readSubmissionAttempt(resolvedRoot, folderRel, { home })?.attempt || {}),
      status: finalOutcome,
      outcome: finalOutcome,
      click_dispatched: true,
      do_not_retry: doNotRetry,
      receipt_persisted: true,
      receipt_path: receiptRes.receipt_path,
      confirmation_reference: receiptRes.receipt?.confirmation_reference || null,
      completed_at: finalizedAt,
      updated_at: finalizedAt,
      pending_receipt_snapshot: null,
      pending_receipt_meta: null,
      last_error: execRes.error || null,
    }, { home });

    // Ensure application-state.json matches finalized outcome cleanly
    const curUnified = readApplicationState(resolvedRoot, folderRel, { home })?.state?.current_state;
    if (curUnified !== finalOutcome) {
      transitionApplicationState(resolvedRoot, folderRel, {
        toState: finalOutcome,
        reason: `Submission finished with outcome "${finalOutcome}" (attempt ${attemptId})`,
        metadata: {
          active_approval_id: null,
          submission_attempt_id: attemptId,
          receipt_path: receiptRes.receipt_path,
        },
      }, { home, nowIso: finalizedAt });
    }

    const userMessage = formatSubmissionUserResult({
      outcome: finalOutcome,
      attemptId,
      confirmationReference: receiptRes.receipt?.confirmation_reference || null,
      receiptPath: receiptRes.receipt_path,
      failureEvidence: receiptRes.receipt?.failure_evidence || null,
      reason: execRes.error || receiptRes.receipt?.reason || null,
    });

    return {
      ok: finalOutcome === 'submitted_confirmed',
      dispatched: true,
      submitted: finalOutcome === 'submitted_confirmed',
      confirmed: finalOutcome === 'submitted_confirmed',
      duplicate_prevented: false,
      do_not_retry: completedAttempt.do_not_retry,
      outcome: finalOutcome,
      unified_state: finalOutcome,
      attempt_id: attemptId,
      approval_id: pre.grant.approval_id,
      payload_sha256: pre.payload_sha256,
      pdf_sha256: pre.pdf_sha256,
      receipt_persisted: true,
      receipt_path: receiptRes.receipt_path,
      receipt: receiptRes.receipt,
      confirmation_reference: receiptRes.receipt?.confirmation_reference || null,
      confirmation_url: receiptRes.receipt?.confirmation_url || null,
      ledger_status: receiptRes.ledger_status,
      message: userMessage,
    };
  });
}

// ---------------- Recovery Without Duplicate Submit ----------------

export async function recoverPendingSubmission(root, id, {
  port = DEFAULT_CDP_PORT,
  targetId = null,
  urlMatch = null,
  allowLoopback = false,
  snapshotOverride = null,
} = {}, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  cdpRunnerImpl = null,
} = {}) {
  const resolvedRoot = path.resolve(root);
  const job = getTriageJob(resolvedRoot, id, { home });
  if (!job.resume_folder || !job.linked_job_id) {
    return { ok: true, recovered: false, reason: 'No preparation folder exists for this application.' };
  }
  const folderRel = job.resume_folder;

  return await withSubmissionLock(resolvedRoot, folderRel, { jobId: job.linked_job_id, home, nowIso }, async () => {
    const syncJournalPath = getSyncJournalPath(resolvedRoot, folderRel);
    let syncRecovery = null;
    if (fs.existsSync(syncJournalPath)) {
      syncRecovery = recoverPendingPostSubmitSync(resolvedRoot, job.id, { home, nowIso });
    }

    const attLoaded = readSubmissionAttempt(resolvedRoot, folderRel, { home });
    if (!attLoaded.exists || !attLoaded.attempt) {
      return {
        ok: true,
        recovered: Boolean(syncRecovery?.recovered),
        sync_recovery: syncRecovery,
        dispatched_during_recovery: false,
        reason: syncRecovery?.recovered ? 'Recovered pending post-submit lifecycle sync.' : 'No pending submission attempt found.',
      };
    }

    const att = attLoaded.attempt;
    if (att.receipt_persisted === true && (att.outcome === 'submitted_confirmed' || att.outcome === 'submitted_unconfirmed' || att.outcome === 'submission_failed' || att.outcome === 'submission_uncertain')) {
      return {
        ok: true,
        recovered: Boolean(syncRecovery?.recovered),
        already_settled: true,
        dispatched_during_recovery: false,
        outcome: att.outcome,
        attempt_id: att.attempt_id,
        receipt_path: att.receipt_path,
      };
    }

    // Never re-click Submit during recovery! Recover purely via pending snapshot or read-only observation.
    const recoverSnap = snapshotOverride || att.pending_receipt_snapshot || null;
    let receiptRes;
    if (recoverSnap) {
      const meta = att.pending_receipt_meta || {};
      receiptRes = await capturePostSubmitReceipt(resolvedRoot, {
        id: job.id,
        userSubmitted: true,
        snapshotOverride: recoverSnap,
        approvalId: meta.approval_id || att.approval_id || null,
        pdfFilename: meta.pdf_filename || att.pdf_filename || null,
        pdfSha256: meta.pdf_sha256 || att.pdf_sha256 || null,
        payloadSha256: meta.payload_sha256 || att.payload_sha256 || null,
        applicationUrl: meta.application_url || job.url || null,
        submittedAt: meta.submitted_at || att.dispatched_at || att.started_at,
        attemptIdOverride: att.attempt_id,
        doNotRetry: att.outcome === 'submission_failed' ? false : true,
        followUpDays: meta.follow_up_days ?? null,
        followUpDate: meta.follow_up_date ?? null,
      }, { home, nowIso });
    } else {
      try {
        receiptRes = await capturePostSubmitReceipt(resolvedRoot, {
          id: job.id,
          port,
          targetId: targetId || att.target_id,
          urlMatch,
          allowLoopback,
          userSubmitted: true,
          approvalId: att.approval_id || null,
          pdfFilename: att.pdf_filename || null,
          pdfSha256: att.pdf_sha256 || null,
          payloadSha256: att.payload_sha256 || null,
          applicationUrl: job.url || null,
          submittedAt: att.dispatched_at || att.started_at,
          attemptIdOverride: att.attempt_id,
          doNotRetry: true,
        }, { home, nowIso, cdpRunnerImpl });
      } catch (obsErr) {
        // Browser gone -> capture strict submission_uncertain fallback receipt without re-clicking
        receiptRes = await capturePostSubmitReceipt(resolvedRoot, {
          id: job.id,
          userSubmitted: true,
          snapshotOverride: {
            url: job.url || '',
            title: '',
            text: `Recovered interrupted attempt ${att.attempt_id}: browser unreachable (${obsErr instanceof Error ? obsErr.message : String(obsErr)}).`,
            submit_still_visible: true,
            validation_errors: [],
          },
          approvalId: att.approval_id || null,
          pdfFilename: att.pdf_filename || null,
          pdfSha256: att.pdf_sha256 || null,
          payloadSha256: att.payload_sha256 || null,
          applicationUrl: job.url || null,
          submittedAt: att.dispatched_at || att.started_at,
          attemptIdOverride: att.attempt_id,
          doNotRetry: true,
        }, { home, nowIso });
      }
    }

    const finalOutcome = receiptRes.outcome;
    const updatedAtt = writeSubmissionAttempt(resolvedRoot, folderRel, {
      ...att,
      status: finalOutcome,
      outcome: finalOutcome,
      do_not_retry: finalOutcome === 'submission_failed' ? false : true,
      receipt_persisted: true,
      receipt_path: receiptRes.receipt_path,
      confirmation_reference: receiptRes.receipt?.confirmation_reference || null,
      pending_receipt_snapshot: null,
      pending_receipt_meta: null,
      last_error: null,
      completed_at: nowIso,
      updated_at: nowIso,
    }, { home });

    const curState = readApplicationState(resolvedRoot, folderRel, { home })?.state?.current_state;
    if (curState && curState !== finalOutcome && curState !== 'submitted_confirmed') {
      transitionApplicationState(resolvedRoot, folderRel, {
        toState: finalOutcome,
        reason: `Recovered pending submission attempt ${att.attempt_id} -> ${finalOutcome}`,
        metadata: { active_approval_id: null, receipt_path: receiptRes.receipt_path },
      }, { home, nowIso });
    }

    return {
      ok: true,
      recovered: true,
      dispatched_during_recovery: false,
      outcome: finalOutcome,
      unified_state: finalOutcome,
      attempt_id: att.attempt_id,
      do_not_retry: updatedAtt.do_not_retry,
      receipt_path: receiptRes.receipt_path,
      receipt: receiptRes.receipt,
      message: formatSubmissionUserResult({
        outcome: finalOutcome,
        attemptId: att.attempt_id,
        confirmationReference: receiptRes.receipt?.confirmation_reference || null,
        receiptPath: receiptRes.receipt_path,
      }),
    };
  });
}

// ---------------- Scoped CLI Runner (`veycraft submit ...`) ----------------

export async function runSubmitCli(root, rawArgs = [], { home = os.homedir(), submitExecutorImpl = null, cdpRunnerImpl = null } = {}) {
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  let json = false;
  let help = false;
  let approvalToken = null;
  let selector = '#submit_app';
  let port = DEFAULT_CDP_PORT;
  let targetId = null;
  let urlMatch = null;
  let allowLoopback = false;
  let pollTimeoutMs = 5000;
  let pollIntervalMs = 200;
  const pos = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') json = true;
    else if (a === '--help' || a === '-h') help = true;
    else if (a === '--allow-loopback') allowLoopback = true;
    else if (a === '--approval-token') {
      approvalToken = args[++i];
      if (!approvalToken) throw new Error('Option --approval-token requires a value.');
    } else if (a.startsWith('--approval-token=')) {
      approvalToken = a.slice(17);
    } else if (a === '--selector') {
      selector = args[++i];
      if (!selector) throw new Error('Option --selector requires a CSS selector.');
    } else if (a.startsWith('--selector=')) {
      selector = a.slice(11);
    } else if (a === '--port') {
      const p = Number(args[++i]);
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('Invalid --port value.');
      port = p;
    } else if (a.startsWith('--port=')) {
      const p = Number(a.slice(7));
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('Invalid --port= value.');
      port = p;
    } else if (a === '--target-id' || a === '--target') {
      targetId = args[++i];
      if (!targetId) throw new Error(`Option ${a} requires a CDP target ID.`);
    } else if (a.startsWith('--target-id=')) {
      targetId = a.slice(12);
    } else if (a.startsWith('--target=')) {
      targetId = a.slice(9);
    } else if (a === '--url-match') {
      urlMatch = args[++i];
    } else if (a.startsWith('--url-match=')) {
      urlMatch = a.slice(12);
    } else if (a === '--poll-timeout-ms') {
      pollTimeoutMs = Number(args[++i]);
    } else if (a.startsWith('--poll-timeout-ms=')) {
      pollTimeoutMs = Number(a.slice(18));
    } else if (a === '--poll-interval-ms') {
      pollIntervalMs = Number(args[++i]);
    } else if (a.startsWith('--poll-interval-ms=')) {
      pollIntervalMs = Number(a.slice(19));
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown option for \`veycraft submit\`: "${a}".`);
    } else {
      pos.push(a);
    }
  }

  const first = (pos[0] || '').toLowerCase();
  if (help || pos.length === 0 || first === 'help') {
    return {
      json: false,
      exitCode: help || first === 'help' ? 0 : 1,
      lines: [
        'Usage:',
        '  veycraft submit <triage-or-job-id> --approval-token <token> [--selector #submit_app] [--port 9222] [--target-id <id>] [--allow-loopback] [--json]',
        '  veycraft submit status <triage-or-job-id> [--json]',
        '  veycraft submit recover <triage-or-job-id> [--port 9222] [--target-id <id>] [--allow-loopback] [--json]',
        '',
        'Guarded Idempotent Single-Application Submission: enforces 13-point preconditions, atomic single-use approval consumption, exact-once Submit dispatch, bounded confirmation polling, and durable receipts.',
      ],
    };
  }

  if (first === 'status') {
    const id = pos[1];
    const job = getTriageJob(root, id, { home });
    const att = job.resume_folder ? readSubmissionAttempt(root, job.resume_folder, { home }) : { exists: false, attempt: null };
    const rcpts = job.resume_folder ? readSubmissionReceiptsIndex(root, job.resume_folder, { home }) : { exists: false, index: null };
    const appSt = job.resume_folder ? readApplicationState(root, job.resume_folder, { home }) : { exists: false, state: null };
    return {
      json,
      exitCode: 0,
      data: {
        ok: true,
        job_id: job.linked_job_id,
        triage_id: job.id,
        unified_state: appSt.state?.current_state || job.unified_state || null,
        attempt: att.attempt,
        receipts: rcpts.index,
      },
      lines: [
        `${job.company} — ${job.title} [${job.linked_job_id || job.id}]`,
        `State: ${appSt.state?.current_state || job.unified_state} · Attempt: ${att.attempt?.attempt_id || 'none'} (${att.attempt?.outcome || att.attempt?.status || 'none'})`,
      ],
    };
  }

  if (first === 'recover') {
    const id = pos[1];
    const rec = await recoverPendingSubmission(root, id, { port, targetId, urlMatch, allowLoopback }, { home, cdpRunnerImpl });
    return {
      json,
      exitCode: rec.ok ? 0 : 1,
      data: rec,
      lines: [rec.message || rec.reason || 'Recovery completed.'],
    };
  }

  const res = await submitPreparedApplication(root, {
    id: pos[0],
    approvalToken,
    selector,
    port,
    targetId,
    urlMatch,
    allowLoopback,
    pollTimeoutMs,
    pollIntervalMs,
  }, { home, submitExecutorImpl });

  return {
    json,
    exitCode: res.ok ? 0 : 1,
    data: res,
    lines: [res.message || res.error || 'Submission processed.'],
  };
}
