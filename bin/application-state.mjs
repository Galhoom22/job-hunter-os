// Zero-dependency Unified Application State Machine, Payload Binding,
// Consolidated Missing-Info Request & Consolidated Pre-Submit Review (Phase 3).
// Never executes real submission actions, never bypasses approval gates, and
// preserves backward compatibility with legacy triage, manifest, receipt, and ledger files.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isObj, isWithinDir, refuseSymlink, writeAtomic } from './fs-safety.mjs';

export const APPLICATION_STATE_SCHEMA_VERSION = 1;
export const APPLICATION_STATE_FILENAME = 'application-state.json';

export const UNIFIED_APPLICATION_STATES = Object.freeze([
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

export const UNIFIED_STATE_SET = new Set(UNIFIED_APPLICATION_STATES);

export const ALLOWED_STATE_TRANSITIONS = Object.freeze({
  discovered: Object.freeze(['matched', 'resume_preparing', 'manual_handoff']),
  matched: Object.freeze(['resume_preparing', 'manual_handoff']),
  resume_preparing: Object.freeze(['resume_ready', 'manual_handoff']),
  resume_ready: Object.freeze(['application_opened', 'resume_preparing', 'manual_handoff']),
  application_opened: Object.freeze(['upload_pending', 'fields_filling', 'resume_preparing', 'manual_handoff']),
  upload_pending: Object.freeze(['upload_verified', 'manual_handoff']),
  upload_verified: Object.freeze(['fields_filling', 'upload_pending', 'manual_handoff']),
  fields_filling: Object.freeze(['fields_verified', 'upload_pending', 'resume_preparing', 'manual_handoff']),
  fields_verified: Object.freeze(['ready_for_approval', 'fields_filling', 'resume_preparing', 'manual_handoff']),
  ready_for_approval: Object.freeze(['approved_for_submission', 'fields_filling', 'resume_preparing', 'manual_handoff']),
  approved_for_submission: Object.freeze(['submitting', 'fields_filling', 'resume_preparing', 'ready_for_approval', 'manual_handoff']),
  submitting: Object.freeze(['submitted_confirmed', 'submitted_unconfirmed', 'submission_failed', 'submission_uncertain', 'manual_handoff']),
  submitted_confirmed: Object.freeze([]),
  submitted_unconfirmed: Object.freeze(['submitted_confirmed', 'submission_failed', 'submission_uncertain', 'manual_handoff']),
  submission_failed: Object.freeze(['fields_filling', 'ready_for_approval', 'manual_handoff']),
  submission_uncertain: Object.freeze(['submitted_confirmed', 'submitted_unconfirmed', 'submission_failed', 'manual_handoff']),
  manual_handoff: Object.freeze(['application_opened', 'resume_preparing', 'upload_pending', 'fields_filling', 'submitted_confirmed', 'submitted_unconfirmed', 'submission_failed', 'submission_uncertain']),
});

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function normalizeApprovalUrlValue(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const u = new URL(rawUrl.trim());
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.protocol}//${u.host.toLowerCase()}${pathname}${u.search}`;
  } catch {
    return String(rawUrl).trim();
  }
}

export function extractApplicationOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const u = new URL(rawUrl.trim());
    if (!/^https?:$/i.test(u.protocol) || !u.host) return null;
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

export function normalizePdfBindingPath(pdfPath, root = null) {
  const raw = String(pdfPath || '').trim();
  if (!raw) return null;
  if (root && path.isAbsolute(raw)) {
    const resolvedRoot = path.resolve(root);
    const resolvedPdf = path.resolve(raw);
    if (isWithinDir(resolvedPdf, resolvedRoot)) {
      return path.relative(resolvedRoot, resolvedPdf).replace(/\\/g, '/');
    }
  }
  return raw.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function computeApplicationPayloadSha256({
  jobId,
  company,
  url,
  origin = null,
  pdfPath = null,
  pdfSha256 = null,
  formStateSha256 = null,
  answers = [],
} = {}) {
  const normalizedUrl = normalizeApprovalUrlValue(url || '');
  const resolvedOrigin = origin ? String(origin).trim().toLowerCase() : extractApplicationOrigin(normalizedUrl || url || '');
  const normalizedAnswers = (Array.isArray(answers) ? answers : [])
    .filter(a => a && typeof a === 'object')
    .map(a => ({
      selector: String(a.selector || '').trim(),
      label: String(a.label || '').replace(/\s+/g, ' ').trim(),
      category: String(a.category || '').trim(),
      value: a.verification === 'sensitive' || /password|secret|token|otp|pin/i.test(String(a.label || a.selector || ''))
        ? '[REDACTED]'
        : String(a.read_back_value ?? a.value ?? a.proposed_answer ?? a.intended_value ?? '').replace(/\s+/g, ' ').trim(),
    }))
    .filter(a => a.selector || a.label || a.value)
    .sort((a, b) =>
      a.selector.localeCompare(b.selector) ||
      a.label.localeCompare(b.label) ||
      a.value.localeCompare(b.value),
    );

  const canonical = {
    schema: 1,
    job_id: String(jobId || '').trim(),
    company: String(company || '').replace(/\s+/g, ' ').trim().toLowerCase(),
    normalized_url: normalizedUrl,
    origin: resolvedOrigin || '',
    pdf_path: normalizePdfBindingPath(pdfPath) || '',
    pdf_sha256: pdfSha256 ? String(pdfSha256).trim().toLowerCase() : '',
    form_state_sha256: formStateSha256 ? String(formStateSha256).trim().toLowerCase() : '',
    answers: normalizedAnswers,
  };

  const payloadSha256 = crypto
    .createHash('sha256')
    .update(JSON.stringify(canonical), 'utf8')
    .digest('hex');

  return {
    payload_sha256: payloadSha256,
    normalized_payload: canonical,
  };
}

export function invalidateSubmitApprovalsForJob(root, {
  jobId,
  reason = 'payload_changed',
} = {}, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  if (!root || !jobId) return { invalidated_count: 0, invalidated_ids: [] };
  const resolvedRoot = path.resolve(root);
  const storePath = path.join(resolvedRoot, 'logs', 'approvals', 'submit-approvals.json');
  if (!fs.existsSync(storePath)) return { invalidated_count: 0, invalidated_ids: [] };
  let store;
  try {
    refuseSymlink(storePath, resolvedRoot, home);
    store = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  } catch {
    return { invalidated_count: 0, invalidated_ids: [] };
  }
  if (!isObj(store) || !Array.isArray(store.grants)) {
    return { invalidated_count: 0, invalidated_ids: [] };
  }
  const targetJob = String(jobId).trim().toLowerCase();
  const invalidatedIds = [];
  const nextGrants = store.grants.map(g => {
    if (!isObj(g)) return g;
    const matchJob = String(g.job_id || '').trim().toLowerCase() === targetJob;
    if (matchJob && g.consumed !== true && g.invalidated !== true) {
      invalidatedIds.push(g.approval_id);
      return {
        ...g,
        invalidated: true,
        invalidated_at: nowIso,
        invalidated_reason: reason,
      };
    }
    return g;
  });
  if (invalidatedIds.length > 0) {
    writeAtomic(
      storePath,
      JSON.stringify({ schema_version: 1, updated_at: nowIso, grants: nextGrants }, null, 2) + '\n',
      { mode: 0o600, boundary: resolvedRoot, home },
    );
  }
  return { invalidated_count: invalidatedIds.length, invalidated_ids: invalidatedIds };
}

// ---------------- Unified State Machine Validation & Persistence ----------------

export function validateUnifiedStateTransition(fromState, toState, ctx = {}) {
  const to = String(toState || '').trim();
  if (!UNIFIED_STATE_SET.has(to)) {
    return {
      ok: false,
      code: 'invalid_target_state',
      reason: `Unknown application state "${toState}".`,
    };
  }

  const from = fromState ? String(fromState).trim() : null;
  if (from !== null && !UNIFIED_STATE_SET.has(from)) {
    return {
      ok: false,
      code: 'invalid_source_state',
      reason: `Unknown current application state "${fromState}".`,
    };
  }

  if (from === null) {
    const allowedInitial = new Set(['discovered', 'matched', 'resume_preparing', 'manual_handoff']);
    if (!allowedInitial.has(to)) {
      return {
        ok: false,
        code: 'invalid_initial_state',
        reason: `Cannot initialize application directly into "${to}". Start at discovered/matched/resume_preparing.`,
      };
    }
  } else if (from !== to) {
    const allowedNext = ALLOWED_STATE_TRANSITIONS[from] || [];
    if (!allowedNext.includes(to)) {
      return {
        ok: false,
        code: 'invalid_state_transition',
        reason: `Illegal application state transition: "${from}" -> "${to}".`,
      };
    }
  }

  // Submitting state requires explicit Phase 4 guarded submission engine + consumed single-use approval
  if (to === 'submitting') {
    if (ctx.allowPhase4SubmissionTransition !== true) {
      return {
        ok: false,
        code: 'phase3_submission_disabled',
        reason: 'Guarded submission execution is required to transition into `submitting`.',
      };
    }
    if (ctx.approval_consumed !== true || typeof ctx.submission_attempt_id !== 'string' || !ctx.submission_attempt_id.trim()) {
      return {
        ok: false,
        code: 'submission_guard_required',
        reason: 'Cannot transition to `submitting` without atomic approval consumption and a recorded submission_attempt_id.',
      };
    }
  }

  // Invariant 1: Review / resume_ready strictly requires validated PDF
  if (to === 'resume_ready') {
    if (ctx.pdf_validated !== true || !SHA256_HEX_RE.test(String(ctx.pdf_sha256 || '').trim())) {
      return {
        ok: false,
        code: 'pdf_validation_required',
        reason: 'Cannot transition to `resume_ready` before PDF generation and validation pass with a verified SHA-256.',
      };
    }
  }

  // Invariant 2: upload_verified requires explicit DOM/browser verification (never treated as submitted)
  if (to === 'upload_verified') {
    if (ctx.upload_verified !== true) {
      return {
        ok: false,
        code: 'upload_verification_required',
        reason: 'Cannot transition to `upload_verified` without verified browser upload status.',
      };
    }
    if (ctx.has_resume_upload !== false && ctx.input_file_selected !== true) {
      return {
        ok: false,
        code: 'upload_input_not_selected',
        reason: 'Cannot transition to `upload_verified`: browser file input does not show the expected PDF selected.',
      };
    }
  }

  // Invariant 3: fields_verified requires live DOM read-back with zero mismatches and valid identity
  if (to === 'fields_verified') {
    if (ctx.form_read_back_verified !== true) {
      return {
        ok: false,
        code: 'form_readback_required',
        reason: 'Cannot transition to `fields_verified` before live DOM read-back verification succeeds.',
      };
    }
    if (Number(ctx.mismatches_count || 0) > 0) {
      return {
        ok: false,
        code: 'form_readback_mismatch',
        reason: `Cannot transition to \`fields_verified\`: ${ctx.mismatches_count} field read-back mismatch(es) remain.`,
      };
    }
    if (ctx.page_identity_valid === false) {
      return {
        ok: false,
        code: 'application_identity_mismatch',
        reason: 'Cannot transition to `fields_verified`: active page identity does not match target application.',
      };
    }
  }

  // Invariant 4: ready_for_approval requires full validation of PDF + upload + fields + completeness
  if (to === 'ready_for_approval') {
    if (from === 'manual_handoff') {
      return {
        ok: false,
        code: 'manual_handoff_not_ready',
        reason: 'Cannot transition from `manual_handoff` to `ready_for_approval`; re-verify form and PDF first.',
      };
    }
    if (from !== 'fields_verified' && from !== 'ready_for_approval' && from !== 'approved_for_submission') {
      return {
        ok: false,
        code: 'form_validation_required',
        reason: `Cannot enter \`ready_for_approval\` from "${from}"; form must reach \`fields_verified\` first.`,
      };
    }
    if (ctx.pdf_validated !== true || !SHA256_HEX_RE.test(String(ctx.pdf_sha256 || '').trim())) {
      return {
        ok: false,
        code: 'pdf_validation_required',
        reason: 'Cannot enter `ready_for_approval`: resume PDF is not validated.',
      };
    }
    if (ctx.has_resume_upload !== false && ctx.upload_verified !== true) {
      return {
        ok: false,
        code: 'upload_verification_required',
        reason: 'Cannot enter `ready_for_approval`: resume PDF upload is not verified in browser DOM.',
      };
    }
    if (ctx.form_read_back_verified !== true || Number(ctx.mismatches_count || 0) > 0) {
      return {
        ok: false,
        code: 'form_validation_required',
        reason: 'Cannot enter `ready_for_approval`: live form read-back verification is incomplete or has mismatches.',
      };
    }
    if (Number(ctx.missing_required_count || 0) > 0) {
      return {
        ok: false,
        code: 'incomplete_required_fields',
        reason: `Cannot enter \`ready_for_approval\`: ${ctx.missing_required_count} required field(s) remain unanswered.`,
      };
    }
    if (Number(ctx.unsupported_controls_count || 0) > 0) {
      return {
        ok: false,
        code: 'unsupported_control_present',
        reason: `Cannot enter \`ready_for_approval\`: ${ctx.unsupported_controls_count} unsupported control(s) require resolution.`,
      };
    }
    if (Number(ctx.blocking_issues_count || 0) > 0) {
      return {
        ok: false,
        code: 'blocking_issues_present',
        reason: `Cannot enter \`ready_for_approval\`: ${ctx.blocking_issues_count} blocking issue(s) remain unresolved.`,
      };
    }
    if (!SHA256_HEX_RE.test(String(ctx.form_state_sha256 || '').trim())) {
      return {
        ok: false,
        code: 'missing_form_hash',
        reason: 'Cannot enter `ready_for_approval` without a valid 64-character form_state_sha256.',
      };
    }
    if (!SHA256_HEX_RE.test(String(ctx.payload_sha256 || '').trim())) {
      return {
        ok: false,
        code: 'missing_payload_hash',
        reason: 'Cannot enter `ready_for_approval` without a valid 64-character payload_sha256.',
      };
    }
  }

  // Invariant 5: approved_for_submission strictly requires ready_for_approval + matching bound hashes
  if (to === 'approved_for_submission') {
    if (from !== 'ready_for_approval') {
      return {
        ok: false,
        code: 'not_ready_for_approval',
        reason: `Approval requires current state to be \`ready_for_approval\` (currently "${from || 'none'}").`,
      };
    }
    if (!ctx.approval_id || typeof ctx.approval_id !== 'string') {
      return {
        ok: false,
        code: 'missing_approval_grant',
        reason: 'Cannot transition to `approved_for_submission` without an active single-use approval_id.',
      };
    }
    if (Number(ctx.missing_required_count || 0) > 0 || Number(ctx.unsupported_controls_count || 0) > 0) {
      return {
        ok: false,
        code: 'incomplete_required_fields',
        reason: 'Cannot approve while required fields or unsupported controls remain incomplete.',
      };
    }
    const payloadHash = String(ctx.payload_sha256 || '').trim().toLowerCase();
    const boundPayloadHash = String(ctx.bound_payload_sha256 || '').trim().toLowerCase();
    if (!SHA256_HEX_RE.test(payloadHash) || payloadHash !== boundPayloadHash) {
      return {
        ok: false,
        code: 'approval_payload_changed',
        reason: 'Approval payload_sha256 does not match current application payload.',
      };
    }
  }

  return { ok: true, from_state: from, to_state: to };
}

export function getApplicationStatePath(root, folderRel) {
  return path.join(path.resolve(root), folderRel, APPLICATION_STATE_FILENAME);
}

export function readApplicationState(root, folderRel, { home = os.homedir() } = {}) {
  if (!root || !folderRel || typeof folderRel !== 'string') return { exists: false, state: null };
  const resolvedRoot = path.resolve(root);
  const abs = getApplicationStatePath(resolvedRoot, folderRel);
  if (!isWithinDir(abs, resolvedRoot) || !fs.existsSync(abs)) {
    return { exists: false, path: `${folderRel}/${APPLICATION_STATE_FILENAME}`, state: null };
  }
  refuseSymlink(abs, resolvedRoot, home);
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
  return {
    exists: true,
    path: `${folderRel}/${APPLICATION_STATE_FILENAME}`,
    state: parsed,
  };
}

export function saveApplicationState(root, folderRel, stateDoc, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const abs = getApplicationStatePath(resolvedRoot, folderRel);
  const safeDoc = {
    schema_version: APPLICATION_STATE_SCHEMA_VERSION,
    ...stateDoc,
    // Phase 3 boundary: application state persistence NEVER implies submission execution
    submitted: Boolean(stateDoc?.current_state === 'submitted_confirmed'),
    auto_submit: false,
  };
  writeAtomic(abs, JSON.stringify(safeDoc, null, 2) + '\n', {
    mode: 0o600,
    boundary: resolvedRoot,
    home,
  });
  return safeDoc;
}

export function transitionApplicationState(root, folderRel, {
  toState,
  reason = null,
  ctx = {},
  metadata = {},
} = {}, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const loaded = readApplicationState(root, folderRel, { home });
  const prev = loaded.exists && isObj(loaded.state) ? loaded.state : null;
  const fromState = prev?.current_state || null;

  const check = validateUnifiedStateTransition(fromState, toState, ctx);
  if (!check.ok) {
    const err = new Error(`${check.code}: ${check.reason}`);
    err.code = check.code;
    throw err;
  }

  const prevHistory = Array.isArray(prev?.state_history) ? prev.state_history : [];
  const nextHistory = (fromState === toState)
    ? prevHistory
    : [...prevHistory.slice(-39), {
        from: fromState,
        to: toState,
        at: nowIso,
        reason: reason ? String(reason).slice(0, 240) : null,
      }];

  const leavingApproval = (fromState === 'approved_for_submission' || fromState === 'ready_for_approval') &&
    toState !== 'approved_for_submission' &&
    toState !== 'ready_for_approval' &&
    toState !== 'submitting';

  const invalidatedApprovals = Array.isArray(prev?.invalidated_approvals) ? [...prev.invalidated_approvals] : [];
  if (leavingApproval && prev?.active_approval_id) {
    invalidatedApprovals.push({
      approval_id: prev.active_approval_id,
      invalidated_at: nowIso,
      reason: reason || `transitioned_to_${toState}`,
    });
  }

  const nextDoc = {
    ...(prev || {}),
    ...metadata,
    folder_rel: folderRel,
    current_state: toState,
    previous_state: fromState && fromState !== toState ? fromState : (prev?.previous_state || null),
    state_history: nextHistory,
    active_approval_id: toState === 'approved_for_submission'
      ? (ctx.approval_id || prev?.active_approval_id || null)
      : null,
    invalidated_approvals: invalidatedApprovals.slice(-20),
    is_manual_handoff: toState === 'manual_handoff',
    manual_handoff_reason: toState === 'manual_handoff' ? (reason || prev?.manual_handoff_reason || null) : null,
    preparation_succeeded: toState === 'ready_for_approval' || toState === 'approved_for_submission',
    updated_at: nowIso,
  };

  return saveApplicationState(root, folderRel, nextDoc, { home });
}

export function findApplicationStateByJobId(root, jobId, { home = os.homedir() } = {}) {
  if (!root || !jobId) return null;
  const resolvedRoot = path.resolve(root);
  const resumesDir = path.join(resolvedRoot, 'logs', 'resumes');
  if (!fs.existsSync(resumesDir)) return null;
  refuseSymlink(resumesDir, resolvedRoot, home);
  const needle = String(jobId).trim().toLowerCase();

  const entries = fs.readdirSync(resumesDir, { withFileTypes: true });
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name === '_baseline' || ent.name.startsWith('cv-')) continue;
    const folderRel = `logs/resumes/${ent.name}`;
    const stateFile = path.join(resumesDir, ent.name, APPLICATION_STATE_FILENAME);
    if (!fs.existsSync(stateFile)) continue;
    try {
      refuseSymlink(stateFile, resolvedRoot, home);
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const candidates = [parsed?.job_id, parsed?.triage_id, parsed?.application_id]
        .filter(Boolean)
        .map(v => String(v).trim().toLowerCase());
      if (candidates.includes(needle)) {
        return { folder_rel: folderRel, state: parsed };
      }
    } catch { /* ignore unreadable state */ }
  }
  return null;
}

export function mapLegacyToUnifiedState({
  triageJob = null,
  manifest = null,
  guidedFillState = null,
  receiptOutcome = null,
  applicationState = null,
} = {}) {
  if (applicationState?.current_state && UNIFIED_STATE_SET.has(applicationState.current_state)) {
    return applicationState.current_state;
  }

  if (receiptOutcome && UNIFIED_STATE_SET.has(receiptOutcome)) {
    return receiptOutcome;
  }

  const gfStatus = guidedFillState?.status || null;
  if (gfStatus === 'paused_auth_required' || gfStatus === 'preflight_blocked' || gfStatus === 'upload_blocked' || gfStatus === 'error') {
    return 'manual_handoff';
  }
  if (gfStatus === 'review_stale_form_changed') {
    return 'fields_filling';
  }
  if (gfStatus === 'filled_pending_review') {
    const missingReq = Array.isArray(guidedFillState?.unexpected_required_fields) ? guidedFillState.unexpected_required_fields.length : 0;
    const mismatches = Array.isArray(guidedFillState?.mismatches) ? guidedFillState.mismatches.length : 0;
    const blockers = Array.isArray(guidedFillState?.blockers) ? guidedFillState.blockers.length : 0;
    if (missingReq === 0 && mismatches === 0 && blockers === 0 && guidedFillState?.form_state_sha256) {
      return 'ready_for_approval';
    }
    return 'fields_filling';
  }

  const prepState = manifest?.preparation_state || triageJob?.preparation_state || null;
  if (prepState === 'reviewed_ready_for_apply' || prepState === 'needs_user_review') {
    return manifest?.pdf?.validated === true ? 'resume_ready' : 'resume_preparing';
  }
  if (prepState === 'in_progress') return 'resume_preparing';
  if (prepState === 'resume_generation_failed' || prepState === 'resume_validation_failed' || prepState === 'failed') {
    return 'manual_handoff';
  }

  const tState = triageJob?.triage_state || null;
  if (tState === 'applied') return 'submitted_confirmed';
  if (tState === 'preparing_application') return 'resume_preparing';
  if (tState === 'shortlisted' || tState === 'matched' || tState === 'review_needed') return 'matched';
  return 'discovered';
}

// ---------------- Explicit Authorization Statement Parser (Rule 8, 9, 10) ----------------

const NEGATED_SUBMIT_RE = /\b(?:do\s+not|don't|never|without|no|not)\s+(?:submitting|submit|approv(?:e|ing)|authoriz(?:e|ing)|sending|send)\b/i;
const BLANKET_APPROVAL_RE = /\b(?:all\s+jobs|every\s+job|all\s+applications|all\s+green|batch\s+approve|blanket\s+approv(?:al|e)|auto[- ]?submit|future\s+jobs)\b/i;
const EXPLICIT_SUBMIT_AUTH_RE = /\b(?:approve\s+(?:and\s+)?submit|approve\s+final\s+submission|final\s+approval\s+to\s+submit|authorize\s+(?:final\s+)?submission|submit\s+(?:the\s+)?corrected\s+application|submit\s+this\s+application|yes,?\s+submit(?:\s+now)?|APPROVE\s+SUBMIT\b)/i;

export function parseExplicitSubmitAuthorization(statement, {
  jobId = null,
  triageId = null,
  company = null,
} = {}) {
  if (typeof statement !== 'string' || !statement.trim()) {
    return {
      authorized: false,
      code: 'missing_explicit_authorization',
      reason: 'Corrections alone or silence never authorize submission; explicit submission authorization is required.',
    };
  }
  const trimmed = statement.replace(/\s+/g, ' ').trim();
  if (NEGATED_SUBMIT_RE.test(trimmed)) {
    return {
      authorized: false,
      code: 'negated_authorization',
      reason: 'Statement explicitly forbids or withholds submission approval.',
    };
  }
  if (BLANKET_APPROVAL_RE.test(trimmed)) {
    return {
      authorized: false,
      code: 'blanket_approval_rejected',
      reason: 'Generic, batch, or reusable approvals are strictly prohibited; approval must apply to one specific job application.',
    };
  }
  if (!EXPLICIT_SUBMIT_AUTH_RE.test(trimmed)) {
    return {
      authorized: false,
      code: 'ambiguous_authorization',
      reason: 'Statement does not contain an unambiguous final submission authorization for the corrected application.',
    };
  }

  // If the statement names a specific job/triage ID that does NOT match target jobId/triageId -> fail closed
  const mentionedIds = trimmed.match(/\b(?:job|triage)[_-][a-z0-9_-]{3,}\b/gi) || [];
  const allowedIds = [jobId, triageId].filter(Boolean).map(v => String(v).trim().toLowerCase());
  if (allowedIds.length > 0 && mentionedIds.length > 0) {
    const hasMismatch = mentionedIds.some(m => !allowedIds.includes(m.toLowerCase()));
    if (hasMismatch) {
      return {
        authorized: false,
        code: 'authorization_job_mismatch',
        reason: `Authorization references another job identifier ("${mentionedIds[0]}"), which does not match target job "${jobId || triageId}".`,
      };
    }
  }

  return {
    authorized: true,
    statement: trimmed,
    company: company || null,
    job_id: jobId || null,
  };
}

// ---------------- Consolidated Missing-Information Request (Req 2) ----------------

function explainMissingFieldRequirement(q, facts = {}) {
  const cat = String(q.category || '').toLowerCase();
  if (cat === 'work_authorization') {
    return 'Required employer legal/work-authorization screening question; cannot be inferred or guessed when unverified.';
  }
  if (cat === 'salary_expectations') {
    return 'Required compensation screening question on the employer form; no verified salary answer is confirmed in context/form-answers.yaml.';
  }
  if (cat === 'availability') {
    return 'Required notice-period or start-date availability question; not verified in context/profile.md or context/form-answers.yaml.';
  }
  if (cat === 'sensitive_auth_blocked') {
    return 'Sensitive credential/verification field cannot be automated and requires manual input in Chrome.';
  }
  if (cat === 'file_upload_other') {
    return 'Additional document upload requested by employer form (separate from tailored resume PDF).';
  }
  if (q.required) {
    return `Required by employer application form (${q.type || 'input'} marked required); no matching verified fact exists in local profile/CV/form-answers.`;
  }
  return 'Optional form question with no matching saved answer; may be answered or left blank.';
}

export function buildConsolidatedMissingInfoRequest({
  job,
  mappedFields = [],
  unansweredQuestions = [],
  unsupportedControls = [],
  liveFields = [],
  facts = {},
} = {}) {
  const liveBySel = new Map((Array.isArray(liveFields) ? liveFields : []).filter(f => f?.selector).map(f => [f.selector, f]));
  const missingRequired = [];
  const optionalMissing = [];
  const inferredNeedsConfirmation = [];
  const seenSelectors = new Set();

  // Merge mappedFields that need input + unansweredQuestions + inferred fields
  for (const mf of (Array.isArray(mappedFields) ? mappedFields : [])) {
    if (!mf || mf.category === 'non_editable_or_blocked') continue;
    const sel = mf.selector || mf.label;
    if (mf.fillable && mf.proposed_value !== null) {
      if (mf.verification === 'inferred') {
        inferredNeedsConfirmation.push({
          selector: mf.selector,
          label: mf.label,
          proposed_value: mf.proposed_value,
          source: mf.source,
          required: Boolean(mf.required),
          why_confirmation_needed: `Filled from unverified source (${mf.source}); confirm accuracy or provide correction.`,
        });
      }
      continue;
    }
    if (seenSelectors.has(sel)) continue;
    seenSelectors.add(sel);
    const live = liveBySel.get(mf.selector);
    const options = Array.isArray(live?.options)
      ? live.options.map(o => ({ value: o.value, text: o.text })).filter(o => o.value || o.text)
      : [];

    const entry = {
      selector: mf.selector,
      label: mf.label,
      type: mf.type || 'text',
      category: mf.category || 'application_question',
      required: Boolean(mf.required),
      why_required: explainMissingFieldRequirement(mf, facts),
      reason: mf.skip_reason || null,
      available_options: options,
      persist_options: mf.category === 'sensitive_auth_blocked'
        ? ['manual_browser_only']
        : ['application_override', 'context/form-answers.yaml'],
    };

    if (mf.required) missingRequired.push(entry);
    else optionalMissing.push(entry);
  }

  for (const q of (Array.isArray(unansweredQuestions) ? unansweredQuestions : [])) {
    const sel = q.selector || q.label;
    if (seenSelectors.has(sel)) continue;
    seenSelectors.add(sel);
    const live = liveBySel.get(q.selector);
    const options = Array.isArray(live?.options)
      ? live.options.map(o => ({ value: o.value, text: o.text })).filter(o => o.value || o.text)
      : [];
    const entry = {
      selector: q.selector,
      label: q.label,
      type: q.type || 'text',
      category: q.category || 'application_question',
      required: Boolean(q.required),
      why_required: explainMissingFieldRequirement(q, facts),
      reason: q.reason || null,
      available_options: options,
      persist_options: ['application_override', 'context/form-answers.yaml'],
    };
    if (q.required) missingRequired.push(entry);
    else optionalMissing.push(entry);
  }

  const normalizedUnsupported = (Array.isArray(unsupportedControls) ? unsupportedControls : []).map(u => ({
    selector: u.selector || null,
    label: u.label || u.selector || 'Control',
    type: u.type || 'select',
    required: Boolean(u.required),
    reason: u.reason || u.error || 'Unsupported control or no matching option in live DOM.',
    available_options: Array.isArray(u.available_options) ? u.available_options : [],
    why_required: 'Control value could not be matched cleanly against live browser options; choose an available option or resolve manually.',
  }));

  const needsUserInput = missingRequired.length > 0 || normalizedUnsupported.length > 0;
  const lines = [];
  if (needsUserInput || optionalMissing.length > 0) {
    lines.push(`Consolidated Information Request — ${job?.company || 'Target Company'} — ${job?.title || 'Target Role'}`);
    if (missingRequired.length > 0) {
      lines.push(`Missing Required Information (${missingRequired.length}):`);
      missingRequired.forEach((m, i) => {
        const optsHint = m.available_options.length > 0
          ? ` [options: ${m.available_options.slice(0, 8).map(o => o.text || o.value).filter(Boolean).join(', ')}]`
          : '';
        lines.push(`  ${i + 1}. ${m.label} (${m.selector || m.type}) — REQUIRED: ${m.why_required}${optsHint}`);
      });
    }
    if (normalizedUnsupported.length > 0) {
      lines.push(`Unsupported Controls Needing Selection (${normalizedUnsupported.length}):`);
      normalizedUnsupported.forEach((u, i) => {
        const optsHint = u.available_options.length > 0
          ? ` [available: ${u.available_options.map(o => o.text || o.value).filter(Boolean).join(', ')}]`
          : '';
        lines.push(`  ${i + 1}. ${u.label} (${u.selector || u.type}): ${u.reason}${optsHint}`);
      });
    }
    if (optionalMissing.length > 0) {
      lines.push(`Optional Information (${optionalMissing.length}, may leave blank):`);
      optionalMissing.forEach((o, i) => {
        lines.push(`  ${i + 1}. ${o.label} (${o.selector || o.type}) — optional`);
      });
    }
  }

  return {
    schema_version: 1,
    consolidated: true,
    needs_user_input: needsUserInput,
    missing_required: missingRequired,
    optional_missing: optionalMissing,
    unsupported_controls: normalizedUnsupported,
    inferred_needing_confirmation: inferredNeedsConfirmation,
    missing_required_count: missingRequired.length,
    optional_missing_count: optionalMissing.length,
    unsupported_controls_count: normalizedUnsupported.length,
    prompt_text: lines.join('\n'),
  };
}

// ---------------- Consolidated Pre-Submit Review (Req 4) ----------------

function inferCountryFromLocation(location) {
  if (!location || typeof location !== 'string') return null;
  const clean = location.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  if (/remote/i.test(clean) && !clean.includes(',')) return null;
  const parts = clean.split(',').map(p => p.trim()).filter(Boolean);
  if (parts.length >= 2) return parts[parts.length - 1];
  return clean;
}

export function buildConsolidatedPreSubmitReview({
  job,
  manifest,
  facts = {},
  verification = {},
  missingInfoRequest = null,
  activeUrl = null,
  unifiedState = null,
  hasResumeUpload = true,
} = {}) {
  const c = facts.contact || {};
  const fa = facts.form_answers || {};
  const rd = facts.resume_data || {};

  // Availability & work authorization only from verified/explicit sources or live form answers (never fabricated)
  const populated = Array.isArray(verification.populated_fields) ? verification.populated_fields : [];
  const ansAvailability = populated.find(f => f.category === 'availability');
  const ansWorkAuth = populated.find(f => f.category === 'work_authorization');

  const verifiedAvailability = c.notice_period || c.availability ||
    (fa.owner_verified && fa.winning_answers?.availability ? fa.winning_answers.availability : null) ||
    ansAvailability?.read_back_value ||
    ansAvailability?.intended_value ||
    null;

  const verifiedWorkAuth = c.work_authorization ||
    (ansWorkAuth ? (ansWorkAuth.read_back_value || ansWorkAuth.intended_value) : null) ||
    null;

  const workAuthRequested = Boolean(ansWorkAuth) ||
    (missingInfoRequest?.missing_required || []).some(m => m.category === 'work_authorization') ||
    (missingInfoRequest?.optional_missing || []).some(m => m.category === 'work_authorization');

  const missingReqList = missingInfoRequest?.missing_required || verification.unexpected_required_fields || [];
  const optionalMissList = missingInfoRequest?.optional_missing || [];
  const unsupportedList = missingInfoRequest?.unsupported_controls || [];
  const mismatchesList = Array.isArray(verification.mismatches) ? verification.mismatches : [];
  const warningsList = Array.isArray(verification.warnings) ? verification.warnings : [];
  const blockersList = Array.isArray(verification.blockers) ? verification.blockers : [];

  const att = verification.attached_cv || null;
  const uploadScope = att
    ? (att.verification_scope || (att.visible_attachment_confirmed ? 'visible_attachment_confirmed' : (att.input_file_selected ? 'browser_input_selected_pending_submit' : 'unconfirmed')))
    : (hasResumeUpload ? 'unconfirmed' : 'not_applicable_on_step');

  const uploadVerification = {
    browser_input_file_selected: Boolean(att?.input_file_selected),
    visible_attachment_confirmed: Boolean(att?.visible_attachment_confirmed),
    server_receipt_verified: Boolean(att?.server_receipt_verified),
    server_receipt_available: Boolean(att?.server_receipt_verified),
    verification_scope: uploadScope,
    upload_state: att?.upload_state || (hasResumeUpload ? 'upload_unconfirmed' : 'not_applicable'),
  };

  const pdfValidated = Boolean(manifest?.pdf?.validated === true && SHA256_HEX_RE.test(String(manifest?.pdf?.sha256 || '').trim()));
  const uploadVerified = hasResumeUpload
    ? Boolean(att && att.upload_state === 'upload_verified' && uploadVerification.browser_input_file_selected)
    : true;
  const requiredFieldsCompleted = missingReqList.length === 0 && unsupportedList.length === 0;
  const readBackSuccess = verification.page_identity_still_valid !== false && mismatchesList.length === 0;
  const readyForApproval = Boolean(
    pdfValidated &&
    uploadVerified &&
    requiredFieldsCompleted &&
    readBackSuccess &&
    blockersList.length === 0 &&
    SHA256_HEX_RE.test(String(verification.form_state_sha256 || '').trim()),
  );

  const answersList = populated.map(f => ({
    selector: f.selector,
    label: f.label,
    category: f.category,
    proposed_answer: f.read_back_value ?? f.intended_value ?? null,
    intended_value: f.intended_value ?? null,
    read_back_value: f.read_back_value ?? null,
    read_back_status: f.read_back_status,
    verification: f.verification,
    source: f.source,
  }));

  const targetUrl = activeUrl || job?.url || manifest?.job_url || '';
  const origin = extractApplicationOrigin(targetUrl);
  const { payload_sha256 } = computeApplicationPayloadSha256({
    jobId: job?.linked_job_id || job?.id || manifest?.job_id,
    company: job?.company || manifest?.target_company,
    url: targetUrl,
    origin,
    pdfPath: manifest?.artifacts?.resume_pdf || att?.rel_path || null,
    pdfSha256: manifest?.pdf?.sha256 || att?.sha256 || null,
    formStateSha256: verification.form_state_sha256 || null,
    answers: answersList,
  });

  const jobDetails = {
    job_title: job?.title || manifest?.target_role || null,
    company: job?.company || manifest?.target_company || null,
    country: job?.country || inferCountryFromLocation(job?.location) || 'Not specified',
    work_arrangement: job?.work_mode || 'unknown',
    original_application_url: job?.url || manifest?.job_url || activeUrl || null,
    active_application_url: activeUrl || job?.url || manifest?.job_url || null,
    normalized_url: normalizeApprovalUrlValue(targetUrl),
    origin,
    job_id: job?.linked_job_id || manifest?.job_id || job?.id || null,
    triage_id: job?.id || manifest?.triage_id || null,
  };

  const resumeInfo = {
    filename: att?.filename || (manifest?.artifacts?.resume_pdf ? path.basename(manifest.artifacts.resume_pdf) : 'resume.pdf'),
    rel_path: manifest?.artifacts?.resume_pdf || att?.rel_path || null,
    size_bytes: manifest?.pdf?.bytes ?? att?.size_bytes ?? null,
    sha256: manifest?.pdf?.sha256 || att?.sha256 || null,
    validation_result: {
      valid: pdfValidated,
      status: pdfValidated ? 'validated_pdf' : 'validation_incomplete',
      engine: manifest?.pdf?.engine || null,
      page_count: manifest?.pdf?.page_count ?? null,
      errors: Array.isArray(manifest?.pdf?.validation_errors) ? manifest.pdf.validation_errors : [],
    },
    resume_version: manifest?.folder_rel || null,
    source_owner_verified: Boolean(manifest?.source_owner_verified),
  };

  const applicantInfo = {
    name: c.full_name || [c.first_name, c.last_name].filter(Boolean).join(' ') || null,
    email: c.email || null,
    phone: c.phone || null,
    location: c.location || rd.city_autocomplete || null,
    availability: verifiedAvailability || 'not_specified',
    work_authorization: workAuthRequested
      ? (verifiedWorkAuth || 'not_verified')
      : (verifiedWorkAuth || 'not_requested'),
  };

  const formVerification = {
    required_fields_completed: requiredFieldsCompleted,
    read_back_comparison_successful: readBackSuccess,
    missing_answers: {
      required: missingReqList,
      optional: optionalMissList,
    },
    unsupported_controls: unsupportedList,
    mismatches: mismatchesList,
    detected_warnings: warningsList,
    detected_blockers: blockersList,
  };

  const effectiveUnifiedState = unifiedState || (readyForApproval ? 'ready_for_approval' : 'fields_filling');

  const summaryLines = [
    `=== CONSOLIDATED PRE-SUBMIT REVIEW: ${jobDetails.company} — ${jobDetails.job_title} ===`,
    `State: ${effectiveUnifiedState} · Ready For Final Approval: ${readyForApproval ? 'YES' : 'NO'}`,
    `1. Job Details: title="${jobDetails.job_title}" | company="${jobDetails.company}" | country="${jobDetails.country}" | work_arrangement="${jobDetails.work_arrangement}" | url="${jobDetails.original_application_url}" | job_id="${jobDetails.job_id}"`,
    `2. Resume: ${resumeInfo.filename} (${resumeInfo.size_bytes ?? 0} bytes, sha256=${String(resumeInfo.sha256 || '').slice(0, 12)}..., valid=${resumeInfo.validation_result.valid}, version=${resumeInfo.resume_version || 'n/a'})`,
    `3. Applicant: ${applicantInfo.name || 'n/a'} | ${applicantInfo.email || 'n/a'} | ${applicantInfo.phone || 'n/a'} | ${applicantInfo.location || 'n/a'} | availability=${applicantInfo.availability} | work_auth=${applicantInfo.work_authorization}`,
    `4. Answers (${answersList.length}):`,
    ...answersList.map(a => `   - ${a.label}: ${a.proposed_answer ?? '(empty)'} [${a.read_back_status}; ${a.source}]`),
    `5. Upload Verification: input_selected=${uploadVerification.browser_input_file_selected} | visible_confirmed=${uploadVerification.visible_attachment_confirmed} | server_receipt_verified=${uploadVerification.server_receipt_verified} | scope=${uploadVerification.verification_scope}`,
    `6. Form Verification: required_complete=${formVerification.required_fields_completed} | read_back_ok=${formVerification.read_back_comparison_successful} | missing_req=${missingReqList.length} | unsupported=${unsupportedList.length} | warnings=${warningsList.length} | blockers=${blockersList.length}`,
    `Binding: form_state_sha256=${String(verification.form_state_sha256 || '').slice(0, 16)}... | payload_sha256=${payload_sha256.slice(0, 16)}...`,
    readyForApproval
      ? 'FINAL APPROVAL GATE: Review above details. Reply with explicit single-application approval to authorize submission, or provide corrections.'
      : 'INCOMPLETE: Application is NOT ready for approval. Resolve missing/blocked items above before approval can be granted.',
  ];

  return {
    schema_version: 1,
    unified_state: effectiveUnifiedState,
    ready_for_approval: readyForApproval,
    submission_authorized: false,
    auto_submit: false,
    submitted: false,
    job_details: jobDetails,
    resume: resumeInfo,
    applicant_information: applicantInfo,
    application_answers: answersList,
    upload_verification: uploadVerification,
    form_verification: formVerification,
    form_state_sha256: verification.form_state_sha256 || null,
    payload_sha256,
    summary_text: summaryLines.join('\n'),
  };
}
