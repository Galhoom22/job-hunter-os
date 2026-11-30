// Zero-dependency Post-Submit Receipt Verification, Lifecycle Sync & Follow-Up Engine (P1.6).
// Strictly observational after explicit human submission: NEVER clicks Submit, NEVER triggers
// form submission programmatically, NEVER issues/reuses approval tokens, NEVER retries uncertain
// submissions automatically, and NEVER sends external emails or messages.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { isObj, isWithinDir, refuseSymlink, writeAtomic, readFileBoundedSync } from './fs-safety.mjs';
import {
  classifyApplicationOwnership,
  computeApplicationId,
  confirmApplicationSubmission,
  normalizeApplicationRecord,
  readValidatedApplicationsLedger,
  readValidatedCvRegistry,
  SUBMITTED_STATUSES,
  validateApplicationLedger,
  withLedgerLock,
} from './career-intelligence.mjs';
import {
  getTriageJob,
  loadTriageStore,
  normalizeCanonicalPostingUrl,
  normalizeCompanyKey,
  saveTriageStore,
} from './job-triage.mjs';
import {
  readPreparationPackage,
  stripPrivatePiiForReport,
} from './cv-tailor.mjs';
import {
  DEFAULT_CDP_PORT,
  isLikelyFinalSubmitTarget,
  normalizeApprovalUrl,
  runCdpCli,
} from './cdp-ops.mjs';
import {
  readApplicationState,
  saveApplicationState,
} from './application-state.mjs';

export const RECEIPTS_SCHEMA_VERSION = 1;
export const FOLLOW_UP_SCHEMA_VERSION = 1;
export const RECEIPTS_INDEX_FILENAME = 'submission-receipts.json';
export const FOLLOW_UP_FILENAME = 'follow-up.json';
export const POST_SUBMIT_SYNC_JOURNAL_FILENAME = '.post-submit-sync.json';

export const POST_SUBMIT_OUTCOMES = Object.freeze([
  'submitted_confirmed',
  'submitted_unconfirmed',
  'submission_failed',
  'submission_uncertain',
]);

export const FOLLOW_UP_USER_STATUSES = Object.freeze([
  'scheduled',
  'due',
  'completed',
  'postponed',
  'not_needed',
]);

const OUTCOME_STRENGTH = Object.freeze({
  submitted_confirmed: 4,
  submission_failed: 2,
  submitted_unconfirmed: 2,
  submission_uncertain: 1,
});

const SUBMITTED_STATUS_SET = new Set(SUBMITTED_STATUSES);

// Application-specific positive confirmation phrases (NEVER generic "Success!" / "Done" / "Saved" alone)
const APPLICATION_CONFIRMATION_PATTERNS = [
  /thank\s+you\s+for\s+applying(?:\s+(?:to|for|with)[^.!?\n]{0,80})?/i,
  /thanks\s+for\s+applying(?:\s+(?:to|for|with)[^.!?\n]{0,80})?/i,
  /your\s+application\s+(?:has\s+been|was)\s+(?:received|submitted|sent)(?:[^.!?\n]{0,80})?/i,
  /we(?:'ve|\s+have)?\s+received\s+your\s+application(?:[^.!?\n]{0,80})?/i,
  /application\s+(?:has\s+been\s+)?(?:submitted|received|confirmed)\s+successfully/i,
  /application\s+(?:successfully\s+)?(?:submitted|received|confirmed)\b/i,
  /your\s+submission\s+for\s+this\s+(?:role|position|job)\s+(?:has\s+been|was)\s+(?:received|submitted)/i,
];

const CONFIRMATION_REF_RE = /\b(?:(?:confirmation|reference|application|tracking|submission)\s*(?:number|num|no\.?|id|code|ref(?:erence)?|#)|confirmation\s+ref(?:erence)?)\s*[:#-]?\s*([A-Z0-9][A-Z0-9_-]{3,31})\b/i;

const EXPLICIT_FAILURE_PATTERNS = [
  /\b(?:submission\s+failed|failed\s+to\s+submit|could\s+not\s+submit|unable\s+to\s+submit|error\s+submitting)\b/i,
  /\b(?:please\s+(?:fix|correct)\s+the\s+(?:following\s+)?errors?|required\s+field(?:s)?\s+(?:are|is)\s+missing)\b/i,
  /\b(?:something\s+went\s+wrong\s+while\s+submitting|an\s+error\s+occurred\s+while\s+(?:processing|submitting)\s+your\s+application)\b/i,
  /\b(?:you\s+have\s+already\s+applied\s+(?:for|to)\s+this|duplicate\s+application\s+rejected)\b/i,
  /\b(?:429\s+too\s+many\s+requests|500\s+internal\s+server\s+error|503\s+service\s+unavailable|403\s+forbidden)\b/i,
];

const AUTH_OR_OTP_GATE_RE = /\b(?:enter\s+(?:the\s+)?(?:verification|security|one[- ]?time)\s+code|check\s+your\s+email\s+for\s+a\s+(?:code|verification\s+link)|verify\s+your\s+(?:email|identity)|captcha|cloudflare|sign\s+in\s+to\s+continue|session\s+expired)\b/i;

const RECEIPT_URL_INDICATOR_RE = /(?:\/(?:application[-_]?)?(?:confirmation|thank[-_]?you|submitted|receipt)\b|[?&](?:application_submitted|submitted|applied)=(?:1|true)\b)/i;

const TOKEN_REDACT_RE = /\b(?:Bearer\s+[A-Za-z0-9._-]{12,}|(?:eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})|(?:ghp|gho|sk|pk)_[A-Za-z0-9]{16,})\b/g;

function sha256Hex(str, len = 16) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex').slice(0, len);
}

export function sanitizeReceiptText(raw, maxLen = 280) {
  const cleaned = stripPrivatePiiForReport(String(raw || ''))
    .replace(TOKEN_REDACT_RE, '[redacted-token]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, maxLen);
}

function extractHost(rawUrl) {
  try {
    return new URL(String(rawUrl || '')).hostname.toLowerCase().replace(/^(?:www|m)\./, '');
  } catch {
    return null;
  }
}

function isValidIsoDate(val) {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(val.trim()) && Number.isFinite(Date.parse(val));
}

function toIsoDateTime(dateOrIso) {
  const s = String(dateOrIso || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T09:00:00.000Z`;
  return new Date(Date.parse(s)).toISOString();
}

function addDaysIso(baseIso, days) {
  const baseMs = Date.parse(baseIso);
  if (!Number.isFinite(baseMs)) return null;
  const d = Number(days);
  if (!Number.isFinite(d) || d < 0 || d > 365) return null;
  return new Date(baseMs + Math.round(d) * 86_400_000).toISOString();
}

// ---------------- A. Active Application Identity Verification ----------------

export function verifyPostSubmitPageIdentity({
  activeUrl,
  activeTitle = '',
  activeText = '',
  job,
  manifest,
}) {
  const cleanActive = String(activeUrl || '').trim();
  if (!cleanActive || cleanActive === 'about:blank' || !/^https?:\/\//i.test(cleanActive)) {
    return {
      ok: false,
      code: 'application_identity_mismatch',
      reason: `Active browser URL "${cleanActive || '(empty)'}" is not a valid HTTP(S) application page.`,
    };
  }

  const expectedUrls = [
    job?.url,
    manifest?.job_url,
    ...(Array.isArray(job?.source_urls) ? job.source_urls : []),
  ].filter(u => typeof u === 'string' && /^https?:\/\//i.test(u.trim()));

  const normActive = normalizeCanonicalPostingUrl(cleanActive);
  const normActiveApproval = normalizeApprovalUrl(cleanActive);
  for (const exp of expectedUrls) {
    if (normalizeCanonicalPostingUrl(exp) === normActive || normalizeApprovalUrl(exp) === normActiveApproval) {
      return { ok: true, match_type: 'exact_canonical_url', matched_url: exp };
    }
  }

  // Same host / ATS host post-submit confirmation redirect (e.g. /jobs/123 -> /jobs/123/confirmation or /confirmation)
  const activeHost = extractHost(cleanActive);
  const expectedHosts = new Set(expectedUrls.map(extractHost).filter(Boolean));
  const companyKey = normalizeCompanyKey(job?.company || manifest?.target_company || '');
  const hay = `${activeTitle || ''} ${activeText || ''}`.toLowerCase();

  if (activeHost && expectedHosts.has(activeHost)) {
    // Reject obvious different-company path on shared ATS host (e.g. boards.greenhouse.io/otherco/confirmation)
    const activeUrlObj = new URL(cleanActive);
    const activeSeg1 = activeUrlObj.pathname.split('/').filter(Boolean)[0]?.toLowerCase() || '';
    const expectedSeg1s = new Set(expectedUrls.map(u => {
      try { return new URL(u).pathname.split('/').filter(Boolean)[0]?.toLowerCase() || ''; } catch { return ''; }
    }).filter(Boolean));

    const isSharedAtsHost = /(?:greenhouse\.io|lever\.co|ashbyhq\.com|smartrecruiters\.com|workable\.com)$/i.test(activeHost);
    if (isSharedAtsHost && activeSeg1 && expectedSeg1s.size > 0 && !expectedSeg1s.has(activeSeg1) && !/^(?:confirmation|thank|submitted|apply|jobs)$/i.test(activeSeg1)) {
      return {
        ok: false,
        code: 'application_identity_mismatch',
        reason: `Active ATS path "${activeUrlObj.pathname}" belongs to a different organization ("${activeSeg1}") than "${job?.company || ''}".`,
      };
    }

    // If page mentions a completely different company? Only allow if company matches OR path is a confirmation subpath of the expected job
    const sameSubpath = expectedUrls.some(exp => {
      try {
        const ep = new URL(exp).pathname.replace(/\/+$/, '').toLowerCase();
        const ap = activeUrlObj.pathname.replace(/\/+$/, '').toLowerCase();
        return Boolean(ep && (ap.startsWith(ep) || ep.startsWith(ap)));
      } catch { return false; }
    });
    if (sameSubpath || (companyKey && hay.includes(companyKey)) || RECEIPT_URL_INDICATOR_RE.test(cleanActive) || /\/submit(?:ted|[-_]?(?:error|fail))?\b/i.test(cleanActive)) {
      return { ok: true, match_type: sameSubpath ? 'same_host_subpath' : 'same_host_post_submit', matched_url: expectedUrls[0] };
    }
  }

  return {
    ok: false,
    code: 'application_identity_mismatch',
    reason: `Active page URL "${cleanActive}" does not match target application "${job?.company || ''} — ${job?.title || ''}" (expected host/URL: ${expectedUrls[0] || 'none'}). Refusing to associate receipt with wrong application.`,
  };
}

// ---------------- B. Strict Outcome Classification (Zero False Positives) ----------------

function hasVisibleEnabledSubmitButton(buttons = []) {
  if (!Array.isArray(buttons)) return false;
  return buttons.some(btn => {
    if (!isObj(btn) || btn.disabled) return false;
    return isLikelyFinalSubmitTarget({
      tag: btn.tag || 'button',
      type: btn.type || '',
      text: btn.text || '',
      aria_label: btn.aria_label || btn.text || '',
      id: btn.id || '',
      name: btn.name || '',
    }, btn.selector || '');
  });
}

export function evaluatePostSubmitReceipt(snapshot = {}, {
  userSubmitted = false,
  previousUrl = null,
} = {}) {
  const url = String(snapshot.url || '').trim();
  const title = String(snapshot.title || '').trim();
  const rawText = String(snapshot.text || '').replace(/\s+/g, ' ').trim();
  const combinedText = `${title} ${rawText}`.trim();
  const validationErrors = Array.isArray(snapshot.validation_errors)
    ? snapshot.validation_errors.map(e => sanitizeReceiptText(e, 160)).filter(Boolean)
    : [];
  const submitStillVisible = snapshot.submit_still_visible !== undefined
    ? Boolean(snapshot.submit_still_visible)
    : hasVisibleEnabledSubmitButton(snapshot.buttons);
  const authOrChallenge = snapshot.auth_or_challenge_detected || (AUTH_OR_OTP_GATE_RE.test(combinedText) ? 'verification_or_auth_gate' : null);

  // 1. Explicit failure signals ALWAYS classify as `submission_failed`
  let failurePhrase = null;
  for (const re of EXPLICIT_FAILURE_PATTERNS) {
    const m = combinedText.match(re);
    if (m) { failurePhrase = m[0]; break; }
  }
  if (validationErrors.length > 0 || failurePhrase) {
    const detail = validationErrors[0] || failurePhrase;
    return {
      outcome: 'submission_failed',
      confirmed: false,
      confirmation_text: null,
      confirmation_reference: null,
      trustworthy_signals: [],
      failure_evidence: sanitizeReceiptText(detail, 200),
      validation_errors: validationErrors,
      submit_still_visible: submitStillVisible,
      reason: `Explicit failure evidence detected: ${sanitizeReceiptText(detail, 180)}`,
    };
  }

  // 2. Auth / OTP / CAPTCHA wall is NEVER a confirmed submission
  if (authOrChallenge) {
    return {
      outcome: userSubmitted ? 'submitted_unconfirmed' : 'submission_uncertain',
      confirmed: false,
      confirmation_text: null,
      confirmation_reference: null,
      trustworthy_signals: [],
      failure_evidence: null,
      validation_errors: [],
      submit_still_visible: submitStillVisible,
      auth_or_challenge_detected: authOrChallenge,
      reason: `Page shows an authentication/verification gate (${authOrChallenge}), not a completed application confirmation.`,
    };
  }

  // 3. If final Submit button is still visible & enabled without error -> outcome is UNCERTAIN (never confirmed!)
  if (submitStillVisible) {
    return {
      outcome: 'submission_uncertain',
      confirmed: false,
      confirmation_text: null,
      confirmation_reference: null,
      trustworthy_signals: [],
      failure_evidence: null,
      validation_errors: [],
      submit_still_visible: true,
      reason: 'Final Submit button is still visible and enabled on the page; submission outcome is uncertain. Do not auto-retry.',
    };
  }

  // 4. Inspect trustworthy application-specific confirmation signals.
  //    CRITICAL ANTI-FALSE-POSITIVE RULE:
  //    Submit button disappearing, URL navigation alone, generic "Success!"/"Done" text,
  //    or an error-free page load are NEVER treated as proof of `submitted_confirmed`.
  let matchedPhrase = null;
  for (const re of APPLICATION_CONFIRMATION_PATTERNS) {
    const m = combinedText.match(re);
    if (m) { matchedPhrase = m[0]; break; }
  }
  const refMatch = combinedText.match(CONFIRMATION_REF_RE);
  const confirmationRef = refMatch ? refMatch[1].trim() : null;
  const hasUrlIndicator = RECEIPT_URL_INDICATOR_RE.test(url);

  const trustworthySignals = [];
  if (matchedPhrase) trustworthySignals.push(`text:${sanitizeReceiptText(matchedPhrase, 120)}`);
  if (confirmationRef) trustworthySignals.push(`reference:${confirmationRef}`);
  if (hasUrlIndicator) trustworthySignals.push(`url_indicator:${url}`);

  // Confirmed ONLY when explicit application-submission confirmation text exists
  // OR an explicit confirmation/reference ID appears alongside a confirmation URL indicator.
  const isConfirmed = Boolean(matchedPhrase) || Boolean(confirmationRef && hasUrlIndicator);
  if (isConfirmed) {
    const receiptQuote = sanitizeReceiptText(
      matchedPhrase
        ? (confirmationRef && !matchedPhrase.includes(confirmationRef) ? `${matchedPhrase} (Ref: ${confirmationRef})` : matchedPhrase)
        : `Application confirmation ref ${confirmationRef}`,
      155,
    );
    return {
      outcome: 'submitted_confirmed',
      confirmed: true,
      confirmation_text: receiptQuote,
      confirmation_reference: confirmationRef,
      trustworthy_signals: trustworthySignals,
      failure_evidence: null,
      validation_errors: [],
      submit_still_visible: false,
      reason: null,
    };
  }

  // 5. No trustworthy confirmation signal found:
  //    Even if user submitted, URL navigated, or generic "Success" appeared, keep outcome unconfirmed/uncertain!
  const navigated = Boolean(previousUrl && url && normalizeApprovalUrl(previousUrl) !== normalizeApprovalUrl(url));
  if (userSubmitted) {
    return {
      outcome: 'submitted_unconfirmed',
      confirmed: false,
      confirmation_text: null,
      confirmation_reference: confirmationRef,
      trustworthy_signals: [],
      failure_evidence: null,
      validation_errors: [],
      submit_still_visible: false,
      navigated,
      reason: 'User submitted, but no trustworthy application-specific confirmation message or verified reference was found (navigation, button disappearance, or generic success copy alone are not proof).',
    };
  }

  return {
    outcome: 'submission_uncertain',
    confirmed: false,
    confirmation_text: null,
    confirmation_reference: confirmationRef,
    trustworthy_signals: [],
    failure_evidence: null,
    validation_errors: [],
    submit_still_visible: false,
    navigated,
    reason: 'Page state does not establish a confirmed submission or explicit failure; marked submission_uncertain.',
  };
}

// ---------------- D. Follow-Up Rule Reader & Local Tracker ----------------

export function readUserFollowUpRuleDays(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const prefPath = path.join(resolvedRoot, 'context', 'preferences.yaml');
  if (!fs.existsSync(prefPath)) return null;
  refuseSymlink(prefPath, resolvedRoot, home);
  const text = readFileBoundedSync(prefPath, 256 * 1024, 'context/preferences.yaml').toString('utf8');
  const m = text.match(/^[ \t]*(?:follow_up_days|follow_up_after_days|followup_days)\s*:\s*(\d+)\b/m);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 && n <= 180 ? n : null;
}

function mapFollowUpStatusToLedger(userStatus) {
  switch (userStatus) {
    case 'completed': return 'sent';
    case 'not_needed': return 'not_needed';
    case 'due': return 'overdue';
    case 'postponed':
    case 'scheduled':
    default: return 'pending';
  }
}

export function getFollowUpPath(root, folderRel) {
  return path.join(path.resolve(root), folderRel, FOLLOW_UP_FILENAME);
}

export function readApplicationFollowUp(root, folderRel, { home = os.homedir(), nowIso = new Date().toISOString() } = {}) {
  const resolvedRoot = path.resolve(root);
  if (!folderRel) return { exists: false, follow_up: null };
  const abs = getFollowUpPath(resolvedRoot, folderRel);
  if (!isWithinDir(abs, resolvedRoot) || !fs.existsSync(abs)) {
    return { exists: false, follow_up: null };
  }
  refuseSymlink(abs, resolvedRoot, home);
  const doc = JSON.parse(fs.readFileSync(abs, 'utf8'));
  const nowMs = Date.parse(nowIso);
  let effectiveStatus = doc.follow_up_status || 'scheduled';
  if (
    (effectiveStatus === 'scheduled' || effectiveStatus === 'postponed') &&
    doc.suggested_follow_up_date &&
    Number.isFinite(Date.parse(doc.suggested_follow_up_date)) &&
    Date.parse(doc.suggested_follow_up_date) <= nowMs
  ) {
    effectiveStatus = 'due';
  }
  return {
    exists: true,
    path: `${folderRel}/${FOLLOW_UP_FILENAME}`,
    follow_up: {
      ...doc,
      follow_up_status: effectiveStatus,
      is_due: effectiveStatus === 'due',
      auto_send_enabled: false,
    },
  };
}

function syncFollowUpToLedger(root, { jobId, followUpDoc, nowIso, home }) {
  const resolvedRoot = path.resolve(root);
  const logPath = path.join(resolvedRoot, 'logs', 'applications-log.json');
  if (!fs.existsSync(logPath)) return null;

  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    const loaded = readValidatedApplicationsLedger(resolvedRoot, { home });
    const cvLoaded = readValidatedCvRegistry(resolvedRoot, { home });
    const cvReg = cvLoaded.exists ? cvLoaded.registry : null;
    const records = [...loaded.records];
    const idx = records.findIndex(r => String(r.job_id || '').trim().toLowerCase() === String(jobId || '').trim().toLowerCase());
    if (idx < 0) return null;

    const existing = normalizeApplicationRecord(records[idx]);
    const own = classifyApplicationOwnership(existing, cvReg);
    if (!own.isOwner) {
      throw new Error(`third_party_blocked: Refusing follow-up update for third-party application "${existing.job_id}".`);
    }

    const ledgerStatus = mapFollowUpStatusToLedger(followUpDoc.follow_up_status);
    const nextFollowUp = {
      next_due_at: followUpDoc.follow_up_status === 'completed' || followUpDoc.follow_up_status === 'not_needed'
        ? null
        : (followUpDoc.suggested_follow_up_date || null),
      last_followed_up_at: followUpDoc.last_followed_up_at || existing.follow_up?.last_followed_up_at || null,
      follow_up_count: Number.isInteger(followUpDoc.follow_up_count) ? followUpDoc.follow_up_count : (existing.follow_up?.follow_up_count || 0),
      status: ledgerStatus,
      draft_rel: existing.follow_up?.draft_rel ?? null,
    };

    const nextRec = normalizeApplicationRecord({
      ...existing,
      updated_at: Date.parse(nowIso) >= Date.parse(existing.applied_at || 0) ? nowIso : existing.updated_at,
      follow_up: nextFollowUp,
      provenance: {
        ...existing.provenance,
        last_updated_by: 'post_submit_followup',
      },
    });
    records[idx] = nextRec;
    const check = validateApplicationLedger(records);
    if (!check.valid) {
      throw new Error(`Invalid ledger after follow-up sync: ${check.errors.join('; ')}`);
    }
    writeAtomic(loaded.path, JSON.stringify(records, null, 2) + '\n', { boundary: resolvedRoot, home });
    return nextRec;
  });
}

export function updateApplicationFollowUp(root, {
  id,
  status = null,
  followUpDate = null,
  followUpDays = null,
  note = null,
  nextPlannedAction = null,
} = {}, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const resolvedRoot = path.resolve(root);
  const job = getTriageJob(resolvedRoot, id, { home });
  if (!job.resume_folder || !job.linked_job_id) {
    throw new Error(`application_not_prepared: Job "${job.id}" has no prepared application folder yet.`);
  }

  // Enforce owner-only guard against ledger
  const ledgerLoaded = readValidatedApplicationsLedger(resolvedRoot, { home });
  const cvLoaded = readValidatedCvRegistry(resolvedRoot, { home });
  const cvReg = cvLoaded.exists ? cvLoaded.registry : null;
  const ledgerRec = ledgerLoaded.records.find(r => String(r.job_id || '').trim().toLowerCase() === job.linked_job_id.toLowerCase()) || null;
  if (ledgerRec && !classifyApplicationOwnership(ledgerRec, cvReg).isOwner) {
    throw new Error(`third_party_blocked: Refusing follow-up update on third-party application "${ledgerRec.job_id}".`);
  }

  const prevLoaded = readApplicationFollowUp(resolvedRoot, job.resume_folder, { home, nowIso });
  const prev = prevLoaded.follow_up || {};

  const normStatus = status ? String(status).trim().toLowerCase() : (prev.follow_up_status || 'scheduled');
  if (!FOLLOW_UP_USER_STATUSES.includes(normStatus)) {
    throw new Error(`Invalid follow-up status "${status}". Expected one of: ${FOLLOW_UP_USER_STATUSES.join(', ')}.`);
  }

  let suggestedDate = prev.suggested_follow_up_date || null;
  let dateSource = prev.follow_up_date_source || 'none';
  if (followUpDate !== null && followUpDate !== undefined && String(followUpDate).trim()) {
    if (!isValidIsoDate(String(followUpDate).trim())) {
      throw new Error(`Invalid follow-up date "${followUpDate}"; expected YYYY-MM-DD or ISO-8601.`);
    }
    suggestedDate = toIsoDateTime(followUpDate);
    dateSource = 'user_explicit';
  } else if (followUpDays !== null && followUpDays !== undefined) {
    const nDays = Number(followUpDays);
    if (!Number.isInteger(nDays) || nDays < 1 || nDays > 180) {
      throw new Error(`Invalid follow-up days "${followUpDays}"; expected integer 1..180.`);
    }
    suggestedDate = addDaysIso(nowIso, nDays);
    dateSource = 'user_explicit';
  } else if (normStatus === 'postponed' && !suggestedDate) {
    throw new Error('postpone_requires_date: Postponing a follow-up requires an explicit --date or --days value (never invents dates).');
  }

  const prevCount = Number.isInteger(prev.follow_up_count) ? prev.follow_up_count : 0;
  const nextCount = normStatus === 'completed' && prev.follow_up_status !== 'completed' ? prevCount + 1 : prevCount;
  const lastFollowedUpAt = normStatus === 'completed' ? nowIso : (prev.last_followed_up_at || null);
  const cleanNote = note !== null && note !== undefined ? sanitizeReceiptText(note, 260) : (prev.user_notes || '');
  const cleanNextAction = nextPlannedAction !== null && nextPlannedAction !== undefined
    ? sanitizeReceiptText(nextPlannedAction, 180)
    : (normStatus === 'completed'
      ? 'Await recruiter response (user marked follow-up completed locally; no automatic message sent).'
      : (normStatus === 'not_needed'
        ? 'No further follow-up planned.'
        : (prev.next_planned_action || 'Review application status and follow up manually if desired.')));

  const doc = {
    schema_version: FOLLOW_UP_SCHEMA_VERSION,
    triage_id: job.id,
    job_id: job.linked_job_id,
    application_id: job.linked_application_id || computeApplicationId(job.linked_job_id),
    company: job.company,
    role_title: job.title,
    submission_date: ledgerRec?.applied_at || prev.submission_date || null,
    suggested_follow_up_date: normStatus === 'not_needed' ? null : suggestedDate,
    follow_up_date_source: normStatus === 'not_needed' ? 'none' : dateSource,
    follow_up_status: normStatus,
    follow_up_count: nextCount,
    last_followed_up_at: lastFollowedUpAt,
    user_notes: cleanNote,
    user_notes_fact_type: 'user_entered',
    last_activity_at: nowIso,
    next_planned_action: cleanNextAction,
    auto_send_enabled: false,
    employer_contact_claimed_by_system: false,
    updated_at: nowIso,
  };

  writeAtomic(getFollowUpPath(resolvedRoot, job.resume_folder), JSON.stringify(doc, null, 2) + '\n', {
    mode: 0o600,
    boundary: resolvedRoot,
    home,
  });

  if (ledgerRec) {
    syncFollowUpToLedger(resolvedRoot, { jobId: job.linked_job_id, followUpDoc: doc, nowIso, home });
  }

  return {
    ok: true,
    follow_up: readApplicationFollowUp(resolvedRoot, job.resume_folder, { home, nowIso }).follow_up,
    auto_send_enabled: false,
  };
}

// ---------------- C. Receipt Store, Idempotent Lifecycle Sync & Partial-Write Recovery ----------------

export function getReceiptsIndexPath(root, folderRel) {
  return path.join(path.resolve(root), folderRel, RECEIPTS_INDEX_FILENAME);
}

export function getSyncJournalPath(root, folderRel) {
  return path.join(path.resolve(root), folderRel, POST_SUBMIT_SYNC_JOURNAL_FILENAME);
}

export function readSubmissionReceiptsIndex(root, folderRel, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  if (!folderRel) return { exists: false, index: null };
  const abs = getReceiptsIndexPath(resolvedRoot, folderRel);
  if (!isWithinDir(abs, resolvedRoot) || !fs.existsSync(abs)) {
    return { exists: false, index: null };
  }
  refuseSymlink(abs, resolvedRoot, home);
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
  return { exists: true, path: `${folderRel}/${RECEIPTS_INDEX_FILENAME}`, index: parsed };
}

function updateManifestWithReceiptSync(root, folderRel, {
  bestOutcome,
  latestOutcome,
  confirmedReceiptPath,
  attemptsCount,
  nowIso,
  home,
}) {
  const resolvedRoot = path.resolve(root);
  const manifestPath = path.join(resolvedRoot, folderRel, 'preparation-manifest.json');
  if (!fs.existsSync(manifestPath)) return;
  refuseSymlink(manifestPath, resolvedRoot, home);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const prevBest = manifest.best_submission_outcome || null;
  const effectiveBest = prevBest && (OUTCOME_STRENGTH[prevBest] || 0) > (OUTCOME_STRENGTH[bestOutcome] || 0)
    ? prevBest
    : bestOutcome;
  const updated = {
    ...manifest,
    best_submission_outcome: effectiveBest,
    latest_submission_outcome: latestOutcome,
    confirmed_receipt_path: manifest.confirmed_receipt_path || confirmedReceiptPath || null,
    submission_attempts_count: attemptsCount,
    last_receipt_synced_at: nowIso,
    updated_at: nowIso,
    submission_authorized: false,
    auto_submit: false,
  };
  writeAtomic(manifestPath, JSON.stringify(updated, null, 2) + '\n', {
    mode: 0o600,
    boundary: resolvedRoot,
    home,
  });
}

function updateTriageStoreWithReceiptSync(root, {
  triageId,
  bestOutcome,
  latestOutcome,
  latestReceiptPath,
  attemptsCount,
  nowIso,
  home,
}) {
  const resolvedRoot = path.resolve(root);
  const loaded = loadTriageStore(resolvedRoot, { home });
  const idx = loaded.doc.items.findIndex(it => it.id === triageId || it.linked_job_id === triageId);
  if (idx < 0) return;
  const items = loaded.doc.items.map(it => ({ ...it }));
  const prev = items[idx];
  const prevBest = prev.best_submission_outcome || null;
  const effectiveBest = prevBest && (OUTCOME_STRENGTH[prevBest] || 0) > (OUTCOME_STRENGTH[bestOutcome] || 0)
    ? prevBest
    : bestOutcome;
  const isConfirmed = effectiveBest === 'submitted_confirmed';
  items[idx] = {
    ...prev,
    best_submission_outcome: effectiveBest,
    latest_submission_outcome: latestOutcome,
    receipt_verified: isConfirmed,
    submission_uncertain: !isConfirmed && (latestOutcome === 'submitted_unconfirmed' || latestOutcome === 'submission_uncertain'),
    latest_receipt_path: latestReceiptPath,
    submission_attempts_count: attemptsCount,
    last_activity_at: nowIso,
    // Confirmed receipt advances triage_state to `applied`; unconfirmed/uncertain/failed stays visibly non-applied!
    triage_state: isConfirmed ? 'applied' : prev.triage_state,
  };
  saveTriageStore(resolvedRoot, items, { home, nowIso });
}

function syncReceiptToApplicationsLedger(root, {
  jobId,
  receiptRecord,
  nowIso,
  home,
}) {
  const resolvedRoot = path.resolve(root);
  const loaded = readValidatedApplicationsLedger(resolvedRoot, { home });
  const cvLoaded = readValidatedCvRegistry(resolvedRoot, { home });
  const cvReg = cvLoaded.exists ? cvLoaded.registry : null;
  const existing = loaded.records.find(r => String(r.job_id || '').trim().toLowerCase() === String(jobId || '').trim().toLowerCase()) || null;
  if (!existing) {
    throw new Error(`application_not_found: No ledger record exists for job_id "${jobId}".`);
  }
  const normalizedExisting = normalizeApplicationRecord(existing);
  const own = classifyApplicationOwnership(normalizedExisting, cvReg);
  if (!own.isOwner) {
    throw new Error(`third_party_blocked: Refusing lifecycle sync for third-party application "${normalizedExisting.job_id}" (${own.reason}).`);
  }

  // Monotonicity: NEVER overwrite already-confirmed/submitted ledger record with weaker evidence!
  if (SUBMITTED_STATUS_SET.has(normalizedExisting.status) || normalizedExisting.provenance?.receipt_verified === true) {
    return {
      updated: false,
      preserved_stronger_evidence: true,
      record: normalizedExisting,
    };
  }

  if (receiptRecord.outcome === 'submitted_confirmed') {
    // If a prior attempt was marked `failed` and the user explicitly submitted a new attempt
    // that now has a verified confirmation receipt, record a chronological re-attempt transition
    // to `needs_review` so `confirmApplicationSubmission` can confirm it while preserving prior history.
    if (normalizedExisting.status === 'failed') {
      withLedgerLock(resolvedRoot, { home, nowIso }, () => {
        const fresh = readValidatedApplicationsLedger(resolvedRoot, { home });
        const recs = [...fresh.records];
        const i = recs.findIndex(r => String(r.job_id || '').trim().toLowerCase() === normalizedExisting.job_id.toLowerCase());
        if (i >= 0 && recs[i].status === 'failed') {
          const cur = normalizeApplicationRecord(recs[i]);
          const stageHistory = [...cur.stage_history, {
            event_id: `evt_ps_re_${sha256Hex(`${cur.job_id}:${receiptRecord.attempt_id}`, 10)}`,
            from_status: 'failed',
            to_status: 'needs_review',
            at: nowIso,
            source: 'ats_submission_receipt',
            verified: false,
            notes: `New user submission attempt (${receiptRecord.attempt_id}) observed after prior failure.`,
          }];
          recs[i] = normalizeApplicationRecord({
            ...cur,
            status: 'needs_review',
            updated_at: nowIso,
            stage_history: stageHistory,
          });
          writeAtomic(fresh.path, JSON.stringify(recs, null, 2) + '\n', { boundary: resolvedRoot, home });
        }
      });
    }
    const confirmRes = confirmApplicationSubmission(resolvedRoot, {
      job_id: normalizedExisting.job_id,
      receipt: receiptRecord.confirmation_text || `Application confirmed (${receiptRecord.confirmation_reference || receiptRecord.attempt_id})`,
      applied_at: receiptRecord.captured_at || nowIso,
      url: receiptRecord.final_url || normalizedExisting.url || undefined,
    }, { home, nowIso });
    return {
      updated: true,
      preserved_stronger_evidence: false,
      record: confirmRes.record,
    };
  }

  // Unconfirmed, uncertain, or explicit failure: record clearly in owner ledger without ever marking `applied`!
  return withLedgerLock(resolvedRoot, { home, nowIso }, () => {
    const freshLoaded = readValidatedApplicationsLedger(resolvedRoot, { home });
    const records = [...freshLoaded.records];
    const idx = records.findIndex(r => String(r.job_id || '').trim().toLowerCase() === normalizedExisting.job_id.toLowerCase());
    if (idx < 0) throw new Error(`application_not_found: "${normalizedExisting.job_id}" disappeared during sync.`);
    const cur = normalizeApplicationRecord(records[idx]);
    if (SUBMITTED_STATUS_SET.has(cur.status) || cur.provenance?.receipt_verified === true) {
      return { updated: false, preserved_stronger_evidence: true, record: cur };
    }

    const isFailed = receiptRecord.outcome === 'submission_failed';
    const targetStatus = isFailed ? 'failed' : 'needs_review';
    const isUncertain = !isFailed;
    const noteTag = `${receiptRecord.outcome} (${receiptRecord.attempt_id}): ${receiptRecord.reason || receiptRecord.failure_evidence || 'unconfirmed'}`.slice(0, 180);
    const prevNotes = typeof cur.notes === 'string' ? cur.notes : '';
    const nextNotes = prevNotes.includes(receiptRecord.attempt_id)
      ? prevNotes
      : (prevNotes ? `${prevNotes} | ${noteTag}` : noteTag);

    const stageHistory = [...cur.stage_history];
    const alreadyLoggedEvent = stageHistory.some(ev => typeof ev.notes === 'string' && ev.notes.includes(receiptRecord.attempt_id));
    if (!alreadyLoggedEvent) {
      stageHistory.push({
        event_id: `evt_ps_${sha256Hex(`${cur.job_id}:${receiptRecord.attempt_id}:${stageHistory.length}`, 10)}`,
        from_status: cur.status,
        to_status: targetStatus,
        at: nowIso,
        source: 'ats_submission_receipt',
        verified: false,
        notes: noteTag,
      });
    }

    const nextRec = normalizeApplicationRecord({
      ...cur,
      status: targetStatus,
      updated_at: nowIso,
      submission_uncertain: isUncertain,
      notes: nextNotes,
      stage_history: stageHistory,
      provenance: {
        ...cur.provenance,
        last_updated_by: 'post_submit_receipt',
        receipt_verified: false,
      },
      notion_sync: {
        ...(cur.notion_sync || {}),
        state: isUncertain ? 'receipt_uncertain' : 'ineligible_not_submitted',
      },
    });
    records[idx] = nextRec;
    const check = validateApplicationLedger(records);
    if (!check.valid) {
      throw new Error(`Invalid applications ledger during post-submit sync: ${check.errors.join('; ')}`);
    }
    writeAtomic(freshLoaded.path, JSON.stringify(records, null, 2) + '\n', { boundary: resolvedRoot, home });
    return { updated: true, preserved_stronger_evidence: false, record: nextRec };
  });
}

function executeIdempotentLifecycleSync(root, {
  job,
  folderRel,
  receiptRecord,
  receiptRelPath,
  attemptsCount,
  bestOutcome,
  followUpDays = null,
  followUpDate = null,
  nowIso,
  home,
  _failAfterSyncStep = null, // test hook to simulate partial write interruption
}) {
  const resolvedRoot = path.resolve(root);
  const journalPath = getSyncJournalPath(resolvedRoot, folderRel);

  const journal = {
    schema_version: 1,
    stage: 'pending',
    triage_id: job.id,
    job_id: job.linked_job_id,
    application_id: job.linked_application_id || computeApplicationId(job.linked_job_id),
    folder_rel: folderRel,
    receipt_record: receiptRecord,
    receipt_rel_path: receiptRelPath,
    attempts_count: attemptsCount,
    best_outcome: bestOutcome,
    follow_up_days: followUpDays,
    follow_up_date: followUpDate,
    started_at: nowIso,
  };
  writeAtomic(journalPath, JSON.stringify(journal, null, 2) + '\n', {
    mode: 0o600,
    boundary: resolvedRoot,
    home,
  });

  // Step 1: Sync to logs/applications-log.json (owner-only, monotonic)
  const ledgerSync = syncReceiptToApplicationsLedger(resolvedRoot, {
    jobId: job.linked_job_id,
    receiptRecord,
    nowIso,
    home,
  });
  if (_failAfterSyncStep === 'ledger') {
    throw new Error('simulated_partial_sync_after_ledger');
  }

  // Step 2: Sync to preparation-manifest.json
  updateManifestWithReceiptSync(resolvedRoot, folderRel, {
    bestOutcome,
    latestOutcome: receiptRecord.outcome,
    confirmedReceiptPath: receiptRecord.outcome === 'submitted_confirmed' ? receiptRelPath : null,
    attemptsCount,
    nowIso,
    home,
  });
  if (_failAfterSyncStep === 'manifest') {
    throw new Error('simulated_partial_sync_after_manifest');
  }

  // Step 3: Sync to logs/radar/triage-store.json
  updateTriageStoreWithReceiptSync(resolvedRoot, {
    triageId: job.id,
    bestOutcome,
    latestOutcome: receiptRecord.outcome,
    latestReceiptPath: receiptRelPath,
    attemptsCount,
    nowIso,
    home,
  });

  // Step 3b: Preserve unified application-state.json compatibility if already present
  try {
    const existingAppState = readApplicationState(resolvedRoot, folderRel, { home });
    if (existingAppState.exists && existingAppState.state) {
      const prevSt = existingAppState.state;
      const curStateName = prevSt.current_state;
      if (curStateName !== 'submitted_confirmed' && bestOutcome && curStateName !== bestOutcome) {
        const hist = Array.isArray(prevSt.state_history) ? [...prevSt.state_history] : [];
        hist.push({
          from: curStateName,
          to: bestOutcome,
          at: nowIso,
          reason: `Observational post-submit receipt sync (${receiptRecord.outcome})`,
        });
        saveApplicationState(resolvedRoot, folderRel, {
          ...prevSt,
          current_state: bestOutcome,
          previous_state: curStateName,
          state_history: hist.slice(-40),
          active_approval_id: null,
          updated_at: nowIso,
        }, { home });
      }
    }
  } catch { /* non-fatal compatibility sync */ }

  // Step 4: Initialize follow-up tracking on confirmed submission ONLY using user rule or explicit date (never invented!)
  let followUpRes = null;
  if (bestOutcome === 'submitted_confirmed') {
    const existingFu = readApplicationFollowUp(resolvedRoot, folderRel, { home, nowIso });
    if (!existingFu.exists) {
      const ruleDays = followUpDays !== null && followUpDays !== undefined
        ? followUpDays
        : readUserFollowUpRuleDays(resolvedRoot, { home });
      const submissionIso = ledgerSync.record?.applied_at || receiptRecord.captured_at || nowIso;
      let suggestedDate = null;
      let dateSource = 'none';
      if (followUpDate && isValidIsoDate(followUpDate)) {
        suggestedDate = toIsoDateTime(followUpDate);
        dateSource = 'user_explicit';
      } else if (ruleDays !== null) {
        suggestedDate = addDaysIso(submissionIso, ruleDays);
        dateSource = followUpDays !== null ? 'user_explicit' : 'user_rule_preferences';
      }
      const fuDoc = {
        schema_version: FOLLOW_UP_SCHEMA_VERSION,
        triage_id: job.id,
        job_id: job.linked_job_id,
        application_id: job.linked_application_id || computeApplicationId(job.linked_job_id),
        company: job.company,
        role_title: job.title,
        submission_date: submissionIso,
        suggested_follow_up_date: suggestedDate,
        follow_up_date_source: dateSource,
        follow_up_status: 'scheduled',
        follow_up_count: 0,
        last_followed_up_at: null,
        user_notes: '',
        user_notes_fact_type: 'user_entered',
        last_activity_at: nowIso,
        next_planned_action: suggestedDate
          ? 'Review application status manually when follow-up date arrives (no automatic message will be sent).'
          : 'No follow-up date configured; set an explicit follow-up date or follow_up_days rule if desired.',
        auto_send_enabled: false,
        employer_contact_claimed_by_system: false,
        updated_at: nowIso,
      };
      writeAtomic(getFollowUpPath(resolvedRoot, folderRel), JSON.stringify(fuDoc, null, 2) + '\n', {
        mode: 0o600,
        boundary: resolvedRoot,
        home,
      });
      syncFollowUpToLedger(resolvedRoot, { jobId: job.linked_job_id, followUpDoc: fuDoc, nowIso, home });
      followUpRes = readApplicationFollowUp(resolvedRoot, folderRel, { home, nowIso }).follow_up;
    } else {
      followUpRes = existingFu.follow_up;
    }
  }

  // Clear pending journal atomically on completion
  try { fs.unlinkSync(journalPath); } catch { /* ignore */ }

  return {
    ledger_sync: ledgerSync,
    follow_up: followUpRes,
  };
}

export function recoverPendingPostSubmitSync(root, id, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const resolvedRoot = path.resolve(root);
  const job = getTriageJob(resolvedRoot, id, { home });
  if (!job.resume_folder) {
    return { ok: true, recovered: false, reason: 'No preparation folder exists for this job.' };
  }
  const journalPath = getSyncJournalPath(resolvedRoot, job.resume_folder);
  if (!fs.existsSync(journalPath)) {
    return { ok: true, recovered: false, reason: 'No pending post-submit sync journal found.' };
  }
  refuseSymlink(journalPath, resolvedRoot, home);
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  const res = executeIdempotentLifecycleSync(resolvedRoot, {
    job,
    folderRel: job.resume_folder,
    receiptRecord: journal.receipt_record,
    receiptRelPath: journal.receipt_rel_path,
    attemptsCount: journal.attempts_count,
    bestOutcome: journal.best_outcome,
    followUpDays: journal.follow_up_days ?? null,
    followUpDate: journal.follow_up_date ?? null,
    nowIso,
    home,
  });
  return {
    ok: true,
    recovered: true,
    triage_id: job.id,
    job_id: job.linked_job_id,
    outcome: journal.receipt_record.outcome,
    ...res,
    submission_authorized: false,
    auto_submit: false,
  };
}

// ---------------- Main Post-Submit Receipt Capture Orchestrator ----------------

export async function capturePostSubmitReceipt(root, {
  id,
  port = DEFAULT_CDP_PORT,
  urlMatch = null,
  targetId = null,
  allowLoopback = false,
  userSubmitted = false,
  followUpDays = null,
  followUpDate = null,
  snapshotOverride = null,
  approvalId = null,
  pdfFilename = null,
  pdfSha256 = null,
  payloadSha256 = null,
  applicationUrl = null,
  submittedAt = null,
  attemptIdOverride = null,
  doNotRetry = null,
  _failAfterSyncStep = null,
  _failReceiptPersist = false,
} = {}, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  cdpRunnerImpl = null,
} = {}) {
  const resolvedRoot = path.resolve(root);
  const job = getTriageJob(resolvedRoot, id, { home });
  if (!job.resume_folder || !job.linked_job_id) {
    throw new Error(`application_not_prepared: Job "${job.id}" must have a prepared application folder and ledger record before capturing a submission receipt.`);
  }
  const pkg = readPreparationPackage(resolvedRoot, job.resume_folder, { home });
  if (!pkg.exists || !pkg.manifest) {
    throw new Error(`missing_preparation_manifest: Preparation manifest missing in "${job.resume_folder}".`);
  }

  // Enforce third-party isolation before inspecting or mutating anything
  const ledgerLoaded = readValidatedApplicationsLedger(resolvedRoot, { home });
  const cvLoaded = readValidatedCvRegistry(resolvedRoot, { home });
  const cvReg = cvLoaded.exists ? cvLoaded.registry : null;
  const ledgerRec = ledgerLoaded.records.find(r => String(r.job_id || '').trim().toLowerCase() === job.linked_job_id.toLowerCase()) || null;
  if (!ledgerRec) {
    throw new Error(`application_not_found: Linked job_id "${job.linked_job_id}" not found in logs/applications-log.json.`);
  }
  if (!classifyApplicationOwnership(ledgerRec, cvReg).isOwner) {
    throw new Error(`third_party_blocked: Refusing receipt capture for third-party application "${ledgerRec.job_id}".`);
  }

  // Recover any interrupted prior sync first
  const journalPath = getSyncJournalPath(resolvedRoot, job.resume_folder);
  if (fs.existsSync(journalPath)) {
    recoverPendingPostSubmitSync(resolvedRoot, job.id, { home, nowIso });
  }

  // 1. Observe live post-submit page strictly read-only (NEVER clicks Submit, NEVER submits, NEVER retries!)
  let liveSnapshot = snapshotOverride;
  if (!liveSnapshot) {
    const cdpRun = typeof cdpRunnerImpl === 'function'
      ? cdpRunnerImpl
      : (argv, extraOpts) => runCdpCli(resolvedRoot, argv, {
          home,
          ...(allowLoopback ? { allowLoopbackNav: true } : {}),
          ...extraOpts,
        });
    const snapArgs = [
      'snapshot',
      '--port', String(port),
      '--no-launch',
      '--json',
      ...(urlMatch ? ['--url-match', String(urlMatch)] : []),
      ...(targetId ? ['--target-id', String(targetId)] : []),
    ];
    const snapRes = await cdpRun(snapArgs);
    if (!snapRes || snapRes.exitCode !== 0 || !snapRes.data?.ok) {
      throw new Error(`cdp_snapshot_failed: ${snapRes?.data?.error || 'Unable to inspect post-submit browser page.'}`);
    }
    liveSnapshot = snapRes.data;
  }

  // 2. Verify active page identity BEFORE associating any receipt with this application!
  const idCheck = verifyPostSubmitPageIdentity({
    activeUrl: liveSnapshot.url || '',
    activeTitle: liveSnapshot.title || '',
    activeText: liveSnapshot.text || '',
    job,
    manifest: pkg.manifest,
  });
  if (!idCheck.ok) {
    return {
      ok: false,
      code: idCheck.code,
      reason: idCheck.reason,
      active_url: liveSnapshot.url || null,
      submission_authorized: false,
      auto_submit: false,
      retried: false,
    };
  }

  // 3. Classify submission outcome with strict anti-false-positive rules
  const evalRes = evaluatePostSubmitReceipt(liveSnapshot, {
    userSubmitted: Boolean(userSubmitted),
    previousUrl: job.url || pkg.manifest.job_url || null,
  });

  const applicationId = job.linked_application_id || computeApplicationId(job.linked_job_id);
  const redactedSnippet = sanitizeReceiptText(liveSnapshot.text || liveSnapshot.title || '', 320);
  const evidenceSha = sha256Hex(
    `${applicationId}|${normalizeApprovalUrl(liveSnapshot.url || '')}|${evalRes.outcome}|${evalRes.confirmation_reference || ''}|${evalRes.confirmation_text || evalRes.failure_evidence || redactedSnippet}`,
    20,
  );

  // 4. Load existing receipts index -> prevent duplicate receipts & preserve all previous attempts!
  const prevIdxLoaded = readSubmissionReceiptsIndex(resolvedRoot, job.resume_folder, { home });
  const prevAttempts = Array.isArray(prevIdxLoaded.index?.attempts) ? prevIdxLoaded.index.attempts : [];
  const dupAttempt = prevAttempts.find(a =>
    (attemptIdOverride && a.attempt_id === attemptIdOverride) ||
    a.evidence_sha256 === evidenceSha,
  );

  let attemptRecord;
  let receiptRelPath;
  let attempts;
  let duplicatePrevented = false;

  if (dupAttempt) {
    duplicatePrevented = true;
    attemptRecord = dupAttempt;
    receiptRelPath = dupAttempt.receipt_rel_path;
    attempts = prevAttempts;
  } else {
    const attemptNumber = prevAttempts.length + 1;
    const attemptId = attemptIdOverride || `att_${sha256Hex(`${applicationId}:${attemptNumber}:${evidenceSha}`, 10)}`;
    const receiptFilename = `receipt-attempt-${attemptNumber}.json`;
    receiptRelPath = `${job.resume_folder}/${receiptFilename}`;
    const finalUrl = String(liveSnapshot.url || '').trim() || null;

    attemptRecord = {
      schema_version: RECEIPTS_SCHEMA_VERSION,
      attempt_id: attemptId,
      attempt_number: attemptNumber,
      application_id: applicationId,
      job_id: job.linked_job_id,
      triage_id: job.id,
      company: job.company,
      role_title: job.title,
      application_url: applicationUrl || job.url || pkg.manifest.job_url || null,
      submitted_at: submittedAt || nowIso,
      captured_at: nowIso,
      approval_id: approvalId || null,
      pdf_filename: pdfFilename || (pkg.manifest?.artifacts?.resume_pdf ? path.basename(pkg.manifest.artifacts.resume_pdf) : null),
      pdf_sha256: pdfSha256 || pkg.manifest?.pdf?.sha256 || null,
      payload_sha256: payloadSha256 || null,
      final_url: finalUrl,
      confirmation_url: evalRes.confirmed ? finalUrl : null,
      page_title: sanitizeReceiptText(liveSnapshot.title || '', 120),
      page_identity_match: idCheck.match_type,
      outcome: evalRes.outcome,
      confirmed: evalRes.confirmed,
      do_not_retry: typeof doNotRetry === 'boolean' ? doNotRetry : (evalRes.outcome === 'submitted_confirmed' || evalRes.outcome === 'submitted_unconfirmed' || evalRes.outcome === 'submission_uncertain'),
      confirmation_text: evalRes.confirmation_text,
      confirmation_reference: evalRes.confirmation_reference,
      trustworthy_signals: evalRes.trustworthy_signals,
      failure_evidence: evalRes.failure_evidence,
      validation_errors: evalRes.validation_errors,
      submit_still_visible: evalRes.submit_still_visible,
      visible_text_excerpt: redactedSnippet,
      reason: evalRes.reason,
      evidence_sha256: evidenceSha,
      receipt_rel_path: receiptRelPath,
      fact_kind: evalRes.confirmed ? 'confirmed_fact' : 'observed_attempt',
      privacy_safe: true,
      submission_authorized: false,
      auto_submit: false,
    };

    if (_failReceiptPersist === true) {
      throw new Error('simulated_receipt_persistence_failure');
    }

    writeAtomic(
      path.join(resolvedRoot, receiptRelPath),
      JSON.stringify(attemptRecord, null, 2) + '\n',
      { mode: 0o600, boundary: resolvedRoot, home },
    );
    attempts = [...prevAttempts, attemptRecord];
  }

  // Compute strongest outcome across all preserved attempts (never downgrade stronger evidence)
  const bestOutcome = attempts.reduce((best, a) => {
    if (!best) return a.outcome;
    return (OUTCOME_STRENGTH[a.outcome] || 0) > (OUTCOME_STRENGTH[best] || 0) ? a.outcome : best;
  }, null) || attemptRecord.outcome;

  const indexDoc = {
    schema_version: RECEIPTS_SCHEMA_VERSION,
    application_id: applicationId,
    job_id: job.linked_job_id,
    triage_id: job.id,
    company: job.company,
    role_title: job.title,
    best_outcome: bestOutcome,
    latest_outcome: attemptRecord.outcome,
    attempts_count: attempts.length,
    updated_at: nowIso,
    attempts,
    privacy_safe: true,
    submission_authorized: false,
    auto_submit: false,
  };
  writeAtomic(
    getReceiptsIndexPath(resolvedRoot, job.resume_folder),
    JSON.stringify(indexDoc, null, 2) + '\n',
    { mode: 0o600, boundary: resolvedRoot, home },
  );

  // 5. Synchronize lifecycle records idempotently across ledger, manifest, triage store, and follow-up
  const syncRes = executeIdempotentLifecycleSync(resolvedRoot, {
    job,
    folderRel: job.resume_folder,
    receiptRecord: attemptRecord,
    receiptRelPath,
    attemptsCount: attempts.length,
    bestOutcome,
    followUpDays,
    followUpDate,
    nowIso,
    home,
    _failAfterSyncStep,
  });

  return {
    ok: true,
    outcome: attemptRecord.outcome,
    best_outcome: bestOutcome,
    confirmed: attemptRecord.confirmed,
    duplicate_prevented: duplicatePrevented,
    attempt_id: attemptRecord.attempt_id,
    attempt_number: attemptRecord.attempt_number,
    attempts_count: attempts.length,
    application_id: applicationId,
    job_id: job.linked_job_id,
    receipt_path: receiptRelPath,
    receipt: attemptRecord,
    preserved_stronger_evidence: Boolean(syncRes.ledger_sync?.preserved_stronger_evidence),
    ledger_status: syncRes.ledger_sync?.record?.status || null,
    follow_up: syncRes.follow_up,
    submission_authorized: false,
    auto_submit: false,
    retried: false,
    privacy_safe: true,
  };
}

// ---------------- E. Privacy-Safe Mission Control Lifecycle & Follow-Up Analytics ----------------

export function computePostSubmitOverview(root, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const resolvedRoot = path.resolve(root);
  const nowMs = Date.parse(nowIso);

  // Read owner-only applications from logs/applications-log.json (strictly excluding third-party!)
  let ownerApps = [];
  let thirdPartyExcluded = 0;
  const logPath = path.join(resolvedRoot, 'logs', 'applications-log.json');
  if (fs.existsSync(logPath)) {
    try {
      const loaded = readValidatedApplicationsLedger(resolvedRoot, { home });
      const cvLoaded = readValidatedCvRegistry(resolvedRoot, { home });
      const cvReg = cvLoaded.exists ? cvLoaded.registry : null;
      for (const r of loaded.records) {
        if (!isObj(r)) continue;
        const own = classifyApplicationOwnership(r, cvReg);
        if (own.isOwner) ownerApps.push(normalizeApplicationRecord(r));
        else if (own.isThirdPartyOrAmbiguous) thirdPartyExcluded++;
      }
    } catch { /* keep empty read-only */ }
  }

  // Read triage store read-only to gather preparation folders, receipts, and follow-ups
  const triageLoaded = loadTriageStore(resolvedRoot, { home });
  const triageItems = triageLoaded.doc.items || [];

  let applicationsPrepared = 0;
  let confirmedSubmissions = 0;
  let unconfirmedSubmissions = 0;
  let failedOrUncertainAttempts = 0;
  const byLifecycleStatus = {};
  const followUps = [];
  const recentActivity = [];
  const seenFolders = new Set();

  for (const app of ownerApps) {
    const st = app.status || 'unknown';
    byLifecycleStatus[st] = (byLifecycleStatus[st] || 0) + 1;
    if (st === 'prepared' || st === 'dry_run') applicationsPrepared++;
    if (SUBMITTED_STATUS_SET.has(st) && app.submission_uncertain !== true) {
      confirmedSubmissions++;
    } else if (app.submission_uncertain === true) {
      unconfirmedSubmissions++;
    }
    if (st === 'failed') failedOrUncertainAttempts++;

    const folderRel = app.cv_tailoring?.tailored_folder_rel || null;
    if (folderRel) seenFolders.add(folderRel);

    recentActivity.push({
      at: app.updated_at || app.applied_at || app.discovered_at || null,
      application_id: app.application_id,
      job_id: app.job_id,
      company: app.company || 'Unknown Employer',
      role_title: app.title || app.role || 'Role',
      status: st,
      fact_kind: app.provenance?.receipt_verified ? 'confirmed_fact' : 'observed_attempt',
      summary: `${app.company || 'Employer'} — ${app.title || app.role || 'Role'} (${st}${app.submission_uncertain ? ', unconfirmed' : ''})`,
    });
  }

  // Inspect per-application receipt indexes & follow-up files across owner triage items
  for (const item of triageItems) {
    const folderRel = item.resume_folder;
    if (!folderRel) continue;
    const isOwnerLinked = !item.linked_job_id || ownerApps.some(a => a.job_id === item.linked_job_id);
    if (!isOwnerLinked) continue;

    if (item.preparation_state === 'reviewed_ready_for_apply' && !seenFolders.has(folderRel)) {
      applicationsPrepared++;
    }

    const rIdx = readSubmissionReceiptsIndex(resolvedRoot, folderRel, { home });
    if (rIdx.exists && Array.isArray(rIdx.index?.attempts)) {
      for (const att of rIdx.index.attempts) {
        if (att.outcome === 'submission_failed' || att.outcome === 'submission_uncertain') {
          failedOrUncertainAttempts++;
        } else if (att.outcome === 'submitted_unconfirmed' && !ownerApps.some(a => a.application_id === att.application_id && a.submission_uncertain)) {
          unconfirmedSubmissions++;
        }
        recentActivity.push({
          at: att.captured_at,
          application_id: att.application_id,
          job_id: att.job_id,
          company: att.company,
          role_title: att.role_title,
          status: att.outcome,
          fact_kind: att.confirmed ? 'confirmed_fact' : 'observed_attempt',
          summary: `Attempt #${att.attempt_number}: ${att.outcome}${att.confirmation_reference ? ` (Ref: ${att.confirmation_reference})` : ''}`,
        });
      }
    }

    const fuLoaded = readApplicationFollowUp(resolvedRoot, folderRel, { home, nowIso });
    if (fuLoaded.exists && fuLoaded.follow_up) {
      const fu = fuLoaded.follow_up;
      followUps.push(fu);
      if (fu.user_notes) {
        recentActivity.push({
          at: fu.last_activity_at || fu.updated_at,
          application_id: fu.application_id,
          job_id: fu.job_id,
          company: fu.company,
          role_title: fu.role_title,
          status: `follow_up_${fu.follow_up_status}`,
          fact_kind: 'user_note',
          summary: `User follow-up note (${fu.follow_up_status}): ${sanitizeReceiptText(fu.user_notes, 120)}`,
        });
      }
    }
  }

  // Deduplicate counted failed attempts vs ledger failed rows cleanly
  const followUpsDue = followUps.filter(f => f.is_due === true || (
    (f.follow_up_status === 'scheduled' || f.follow_up_status === 'postponed') &&
    f.suggested_follow_up_date &&
    Date.parse(f.suggested_follow_up_date) <= nowMs
  ));

  recentActivity.sort((a, b) => (Date.parse(b.at || '') || 0) - (Date.parse(a.at || '') || 0));

  return {
    ok: true,
    computed_at: nowIso,
    third_party_excluded: thirdPartyExcluded,
    counts: {
      applications_prepared: applicationsPrepared,
      confirmed_submissions: confirmedSubmissions,
      unconfirmed_submissions: unconfirmedSubmissions,
      failed_or_uncertain_attempts: failedOrUncertainAttempts,
      follow_ups_due: followUpsDue.length,
      follow_ups_total: followUps.length,
    },
    by_lifecycle_status: byLifecycleStatus,
    follow_ups: followUps,
    follow_ups_due: followUpsDue,
    recent_activity: recentActivity.slice(0, 20),
    distinction_policy: {
      confirmed_fact: 'Backed by verified post-submit application receipt.',
      observed_attempt: 'Observed browser state without confirmed receipt (unconfirmed, uncertain, or failed).',
      user_note: 'User-entered follow-up status or note (never system-claimed employer contact).',
    },
    auto_submit: false,
    auto_follow_up_send: false,
    privacy_safe: true,
  };
}

// ---------------- Scoped CLI Runners (`veycraft receipt ...` & `veycraft followup ...`) ----------------

export async function runReceiptCli(root, rawArgs = [], { home = os.homedir(), cdpRunnerImpl = null } = {}) {
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  let json = false;
  let help = false;
  let port = DEFAULT_CDP_PORT;
  let urlMatch = null;
  let targetId = null;
  let userSubmitted = false;
  let followUpDays = null;
  let followUpDate = null;
  const pos = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') json = true;
    else if (a === '--help' || a === '-h') help = true;
    else if (a === '--user-submitted') userSubmitted = true;
    else if (a === '--port') {
      const p = Number(args[++i]);
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('Invalid --port value.');
      port = p;
    } else if (a.startsWith('--port=')) {
      const p = Number(a.slice(7));
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('Invalid --port= value.');
      port = p;
    } else if (a === '--url-match') {
      urlMatch = args[++i];
      if (!urlMatch) throw new Error('Option --url-match requires a value.');
    } else if (a.startsWith('--url-match=')) {
      urlMatch = a.slice(12);
    } else if (a === '--target-id') {
      targetId = args[++i];
      if (!targetId) throw new Error('Option --target-id requires a value.');
    } else if (a.startsWith('--target-id=')) {
      targetId = a.slice(12);
    } else if (a === '--follow-up-days') {
      followUpDays = Number(args[++i]);
      if (!Number.isInteger(followUpDays) || followUpDays < 1 || followUpDays > 180) throw new Error('Option --follow-up-days requires integer 1..180.');
    } else if (a.startsWith('--follow-up-days=')) {
      followUpDays = Number(a.slice(17));
    } else if (a === '--follow-up-date') {
      followUpDate = args[++i];
      if (!followUpDate) throw new Error('Option --follow-up-date requires YYYY-MM-DD.');
    } else if (a.startsWith('--follow-up-date=')) {
      followUpDate = a.slice(17);
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown option for \`veycraft receipt\`: "${a}".`);
    } else {
      pos.push(a);
    }
  }

  const sub = (pos[0] || 'help').toLowerCase();
  const id = pos[1];
  if (help || sub === 'help' || !id) {
    return {
      json: false,
      exitCode: help || sub === 'help' ? 0 : 1,
      lines: [
        'Usage:',
        '  veycraft receipt capture <triage-or-job-id> [--port 9222] [--url-match <substr>] [--user-submitted] [--follow-up-days <n> | --follow-up-date <YYYY-MM-DD>] [--json]',
        '  veycraft receipt status <triage-or-job-id> [--json]',
        '  veycraft receipt recover <triage-or-job-id> [--json]',
        '',
        'Post-Submit Receipt Capture & Lifecycle Sync (strictly observational — never submits or retries automatically).',
      ],
    };
  }

  if (sub === 'capture') {
    const res = await capturePostSubmitReceipt(root, {
      id,
      port,
      urlMatch,
      targetId,
      userSubmitted,
      followUpDays,
      followUpDate,
    }, { home, cdpRunnerImpl });
    return {
      json,
      exitCode: res.ok ? 0 : 1,
      data: res,
      lines: res.ok
        ? [
            `Post-Submit Receipt Captured: ${res.outcome} (best=${res.best_outcome}, attempt #${res.attempt_number}${res.duplicate_prevented ? ', duplicate prevented' : ''})`,
            `Application: ${res.application_id} (${res.job_id}) · Ledger Status: ${res.ledger_status || 'unchanged'}`,
            `Receipt File: ${res.receipt_path}`,
            ...(res.receipt.confirmation_text ? [`Confirmation: ${res.receipt.confirmation_text}`] : []),
            ...(res.receipt.reason ? [`Detail: ${res.receipt.reason}`] : []),
          ]
        : [`Receipt Capture Blocked (${res.code}): ${res.reason}`],
    };
  }

  if (sub === 'status') {
    const job = getTriageJob(root, id, { home });
    const idxLoaded = job.resume_folder ? readSubmissionReceiptsIndex(root, job.resume_folder, { home }) : { exists: false, index: null };
    const fuLoaded = job.resume_folder ? readApplicationFollowUp(root, job.resume_folder, { home }) : { exists: false, follow_up: null };
    const hasPendingJournal = Boolean(job.resume_folder && fs.existsSync(getSyncJournalPath(root, job.resume_folder)));
    const data = {
      ok: true,
      job,
      receipts: idxLoaded.index,
      follow_up: fuLoaded.follow_up,
      pending_sync_journal: hasPendingJournal,
      submission_authorized: false,
      auto_submit: false,
    };
    return {
      json,
      exitCode: 0,
      data,
      lines: [
        `${job.company} — ${job.title} (${job.id})`,
        `Receipts: ${idxLoaded.exists ? `${idxLoaded.index.attempts_count} attempt(s), best=${idxLoaded.index.best_outcome}, latest=${idxLoaded.index.latest_outcome}` : 'none'}`,
        `Follow-Up: ${fuLoaded.exists ? `${fuLoaded.follow_up.follow_up_status} (date=${fuLoaded.follow_up.suggested_follow_up_date || 'none'})` : 'none'}`,
        ...(hasPendingJournal ? [`Warning: Incomplete sync journal detected; run \`veycraft receipt recover ${job.id}\`.`] : []),
      ],
    };
  }

  if (sub === 'recover') {
    const res = recoverPendingPostSubmitSync(root, id, { home });
    return {
      json,
      exitCode: 0,
      data: res,
      lines: [res.recovered ? `Recovered pending post-submit sync for ${res.job_id} (${res.outcome}).` : res.reason],
    };
  }

  throw new Error(`Unknown \`veycraft receipt\` subcommand: "${sub}". Run \`veycraft receipt --help\`.`);
}

export function runFollowUpCli(root, rawArgs = [], { home = os.homedir() } = {}) {
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  let json = false;
  let help = false;
  let dueOnly = false;
  let status = null;
  let date = null;
  let days = null;
  let note = null;
  let nextAction = null;
  const pos = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') json = true;
    else if (a === '--help' || a === '-h') help = true;
    else if (a === '--due-only') dueOnly = true;
    else if (a === '--status') { status = args[++i]; if (!status) throw new Error('Option --status requires a value.'); }
    else if (a.startsWith('--status=')) status = a.slice(9);
    else if (a === '--date') { date = args[++i]; if (!date) throw new Error('Option --date requires YYYY-MM-DD.'); }
    else if (a.startsWith('--date=')) date = a.slice(7);
    else if (a === '--days') { days = Number(args[++i]); }
    else if (a.startsWith('--days=')) days = Number(a.slice(7));
    else if (a === '--note') { note = args[++i]; if (note === undefined) throw new Error('Option --note requires a value.'); }
    else if (a.startsWith('--note=')) note = a.slice(7);
    else if (a === '--next-action') { nextAction = args[++i]; if (nextAction === undefined) throw new Error('Option --next-action requires a value.'); }
    else if (a.startsWith('--next-action=')) nextAction = a.slice(14);
    else if (a.startsWith('-')) throw new Error(`Unknown option for \`veycraft followup\`: "${a}".`);
    else pos.push(a);
  }

  const sub = (pos[0] || 'list').toLowerCase();
  if (help || sub === 'help') {
    return {
      json: false,
      exitCode: 0,
      lines: [
        'Usage:',
        '  veycraft followup list [--due-only] [--json]',
        '  veycraft followup update <triage-or-job-id> --status <scheduled|completed|postponed|not_needed> [--date YYYY-MM-DD | --days <n>] [--note "<text>"] [--next-action "<text>"] [--json]',
        '',
        'Local Follow-Up Tracker: records user-controlled follow-up dates and notes locally (never sends emails or messages automatically).',
      ],
    };
  }

  if (sub === 'list') {
    const overview = computePostSubmitOverview(root, { home });
    const items = dueOnly ? overview.follow_ups_due : overview.follow_ups;
    return {
      json,
      exitCode: 0,
      data: {
        ok: true,
        due_only: dueOnly,
        counts: overview.counts,
        follow_ups: items,
        auto_send_enabled: false,
      },
      lines: [
        `Follow-Ups (${dueOnly ? 'due only' : 'all'}): ${items.length} · Due: ${overview.counts.follow_ups_due} (local tracking only; zero auto-send)`,
        ...items.map(f => `- ${f.triage_id} [${f.follow_up_status}] ${f.company} — ${f.role_title} | due: ${f.suggested_follow_up_date || 'unscheduled'} (${f.follow_up_date_source})`),
      ],
    };
  }

  if (sub === 'update') {
    const id = pos[1];
    if (!id) throw new Error('`veycraft followup update` requires a triage/job ID.');
    const res = updateApplicationFollowUp(root, {
      id,
      status,
      followUpDate: date,
      followUpDays: days,
      note,
      nextPlannedAction: nextAction,
    }, { home });
    return {
      json,
      exitCode: 0,
      data: res,
      lines: [
        `Updated follow-up for ${res.follow_up.triage_id} (${res.follow_up.company}) -> ${res.follow_up.follow_up_status} (date: ${res.follow_up.suggested_follow_up_date || 'none'})`,
        'Note: Local follow-up tracking only — no external emails or messages are sent.',
      ],
    };
  }

  throw new Error(`Unknown \`veycraft followup\` subcommand: "${sub}". Run \`veycraft followup --help\`.`);
}
