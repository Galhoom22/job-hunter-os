// Zero-dependency Guided Browser Form-Fill & Pre-Submit Review Engine (P1.5).
// Connects reviewed application preparation packages (bin/cv-tailor.mjs) to the hardened
// local CDP engine (bin/cdp-ops.mjs). Strictly non-submitting: NEVER clicks Submit,
// NEVER dispatches Enter to submit, NEVER calls form.submit(), and NEVER issues or
// reuses submission approvals. Final submission always remains a separate human-approved step.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { isObj, isWithinDir, refuseSymlink, writeAtomic, readFileBoundedSync } from './fs-safety.mjs';
import {
  getTriageJob,
  normalizeCanonicalPostingUrl,
  normalizeCompanyKey,
} from './job-triage.mjs';
import {
  readPreparationPackage,
} from './cv-tailor.mjs';
import {
  normalizeSkillName,
} from './job-matching.mjs';
import {
  computeFormStateSha256,
  isLikelyFinalSubmitTarget,
  normalizeApprovalUrl,
  runCdpCli,
  DEFAULT_CDP_PORT,
} from './cdp-ops.mjs';

export const GUIDED_FILL_SCHEMA_VERSION = 1;
export const GUIDED_FILL_STATE_FILENAME = 'guided-fill-state.json';

export const GUIDED_FILL_STATUSES = Object.freeze([
  'preflight_blocked',
  'paused_auth_required',
  'filled_pending_review',
  'review_stale_form_changed',
  'error',
]);

const PLACEHOLDER_RE = /\{\{[^{}\r\n]+\}\}|REPLACE_WITH_[A-Z0-9_]+|\[\s*(?:YOUR|INSERT|REPLACE|TODO)[^\]\r\n]*\]/i;
const SENSITIVE_FIELD_RE = /(?:^|[^a-z0-9])(?:password|passcode|pin|otp|one[-_ ]?time|verification[-_ ]?code|2fa|mfa|secret|token|ssn|social[-_ ]?security|passport|credit[-_ ]?card|cvv)(?:$|[^a-z0-9])/i;
const HONEYPOT_RE = /honeypot|trap|bot[_-]?check|website_url_honeypot|hp[_-]?field/i;
const NON_EDITABLE_TYPES = new Set(['submit', 'button', 'reset', 'image', 'hidden', 'password']);

function sha256Short(str, len = 16) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex').slice(0, len);
}

function cleanScalar(val, maxLen = 240) {
  if (val === null || val === undefined) return null;
  const s = String(val).replace(/\s+/g, ' ').trim();
  if (!s || PLACEHOLDER_RE.test(s)) return null;
  return s.slice(0, maxLen);
}

// ---------------- Local Candidate Fact & Saved Answer Loader (No Passwords/Tokens) ----------------

function parseFormAnswersYaml(yamlText) {
  const out = {
    owner_verified: false,
    questions: [],
    skills_years: {},
    eeo: {},
    salary_expectations: {},
    strict_truth_rules: {},
  };
  if (!yamlText) return out;

  const ownerMatch = yamlText.match(/^\s*owner_verified\s*:\s*(true|false)\b/im);
  if (ownerMatch) out.owner_verified = ownerMatch[1].toLowerCase() === 'true';

  const lines = yamlText.split(/\r?\n/);
  let section = null;
  let currentQuestion = null;

  for (const raw of lines) {
    const clean = raw.replace(/\s+#.*$/, '');
    if (!clean.trim() || clean.trim().startsWith('#')) continue;

    const topMatch = clean.match(/^([A-Za-z0-9_]+)\s*:\s*(.*)$/);
    if (topMatch) {
      if (currentQuestion && currentQuestion.match.length > 0 && currentQuestion.answer) {
        out.questions.push(currentQuestion);
      }
      currentQuestion = null;
      section = topMatch[1].trim().toLowerCase();
      continue;
    }

    if (section === 'questions') {
      const qStart = clean.match(/^\s*-\s*match\s*:\s*\[([^\]]*)\]/i);
      if (qStart) {
        if (currentQuestion && currentQuestion.match.length > 0 && currentQuestion.answer) {
          out.questions.push(currentQuestion);
        }
        const patterns = qStart[1]
          .split(',')
          .map(s => s.trim().replace(/^["']|["']$/g, '').toLowerCase())
          .filter(Boolean);
        currentQuestion = { match: patterns, answer: null };
        continue;
      }
      const ansMatch = clean.match(/^\s+answer\s*:\s*(.+)$/i);
      if (ansMatch && currentQuestion) {
        const val = cleanScalar(ansMatch[1].trim().replace(/^["']|["']$/g, ''), 300);
        if (val) currentQuestion.answer = val;
        continue;
      }
    } else if (section === 'skills_years') {
      const kv = clean.match(/^\s+([^:]+)\s*:\s*(.+)$/);
      if (kv) {
        const key = kv[1].trim().replace(/^["']|["']$/g, '');
        const num = Number(kv[2].trim().replace(/^["']|["']$/g, ''));
        if (key && Number.isFinite(num) && num >= 0) {
          out.skills_years[key] = num;
        }
      }
    } else if (section === 'eeo' || section === 'eeo_and_compliance_defaults') {
      const kv = clean.match(/^\s+([A-Za-z0-9_]+)\s*:\s*(.+)$/);
      if (kv) {
        const val = cleanScalar(kv[2].trim().replace(/^["']|["']$/g, ''), 120);
        if (val !== null) out.eeo[kv[1].trim().toLowerCase()] = val;
      }
    } else if (section === 'salary_expectations' || section === 'strict_truth_rules') {
      const kv = clean.match(/^\s+([A-Za-z0-9_]+)\s*:\s*(.+)$/);
      if (kv) {
        const val = kv[2].trim().replace(/^["']|["']$/g, '');
        if (val && val.toLowerCase() !== 'null' && !PLACEHOLDER_RE.test(val)) {
          out[section][kv[1].trim().toLowerCase()] = val;
        }
      }
    }
  }
  if (currentQuestion && currentQuestion.match.length > 0 && currentQuestion.answer) {
    out.questions.push(currentQuestion);
  }
  return out;
}

function parseProfileContactFields(profileText) {
  const out = {};
  if (!profileText) return out;
  const extractLine = (re) => {
    const m = profileText.match(re);
    return m ? cleanScalar(m[1], 160) : null;
  };
  const p = '^\\s*(?:[-*]\\s*)?(?:\\*\\*)?';
  const s = '(?:\\*\\*)?\\s*:\\s*(?:\\*\\*)?';
  out.full_name = extractLine(new RegExp(`${p}(?:Full\\s+)?Name${s}(.+)$`, 'im'));
  out.email = extractLine(new RegExp(`${p}Email${s}([^\\s,*]+@[^\\s,*]+)`, 'im'));
  out.phone = extractLine(new RegExp(`${p}(?:Phone|Mobile|Tel)${s}([+\\d][\\d\\s().-]{6,})`, 'im'));
  out.location = extractLine(new RegExp(`${p}(?:Location|City|Based\\s+in)${s}(.+)$`, 'im'));
  out.linkedin = extractLine(new RegExp(`${p}LinkedIn${s}(https?:\\/\\/[^\\s*]+)`, 'im'));
  out.github = extractLine(new RegExp(`${p}GitHub${s}(https?:\\/\\/[^\\s*]+)`, 'im'));
  out.portfolio = extractLine(new RegExp(`${p}(?:Portfolio|Website)${s}(https?:\\/\\/[^\\s*]+)`, 'im'));

  if (out.full_name) {
    out.full_name = out.full_name.replace(/\*+$/g, '').trim();
    const parts = out.full_name.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      out.first_name = parts[0];
      out.last_name = parts.slice(1).join(' ');
    }
  }
  if (out.location) out.location = out.location.replace(/\*+$/g, '').trim();
  return out;
}

export function loadGuidedFillFacts(root, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const readOpt = (rel) => {
    const abs = path.join(resolvedRoot, rel);
    if (!fs.existsSync(abs)) return null;
    refuseSymlink(abs, resolvedRoot, home);
    return readFileBoundedSync(abs, 512 * 1024, rel).toString('utf8');
  };

  const profileTxt = readOpt('context/profile.md');
  const formAnswersTxt = readOpt('context/form-answers.yaml');
  const resumeDataTxt = readOpt('context/resume-data.json');
  const prefsTxt = readOpt('context/preferences.yaml');

  const contact = parseProfileContactFields(profileTxt);
  const formAnswers = parseFormAnswersYaml(formAnswersTxt);
  let resumeData = null;
  if (resumeDataTxt) {
    try {
      const parsed = JSON.parse(resumeDataTxt);
      if (isObj(parsed)) resumeData = parsed;
    } catch { /* ignore */ }
  }

  const resumeVerified = Boolean(resumeData?.owner_verified === true || resumeData?.fact_provenance?.owner_verified === true);
  const answersVerified = Boolean(formAnswers.owner_verified === true);
  const resumeVerifLabel = resumeVerified ? 'verified' : 'inferred';
  const answersVerifLabel = answersVerified ? 'verified' : 'inferred';

  // Fall back to owner-verified structured resume-data contact fields when profile.md omits them
  if (resumeVerified && isObj(resumeData)) {
    if (!contact.first_name && typeof resumeData.first_name === 'string' && resumeData.first_name.trim()) {
      contact.first_name = resumeData.first_name.trim();
    }
    if (!contact.last_name && typeof resumeData.last_name === 'string' && resumeData.last_name.trim()) {
      contact.last_name = resumeData.last_name.trim();
    }
    if (!contact.full_name && contact.first_name && contact.last_name) {
      contact.full_name = `${contact.first_name} ${contact.last_name}`.trim();
    }
    if (!contact.email && typeof resumeData.email === 'string' && resumeData.email.trim()) {
      contact.email = resumeData.email.trim();
    }
    if (!contact.phone && typeof resumeData.phone_national === 'string' && resumeData.phone_national.trim()) {
      contact.phone = [resumeData.phone_country_code, resumeData.phone_national].filter(Boolean).join(' ').trim();
    }
    if (!contact.location && typeof resumeData.city_autocomplete === 'string' && resumeData.city_autocomplete.trim()) {
      contact.location = resumeData.city_autocomplete.trim();
    }
  }

  // Extract latest experience and education safely from structured resume-data (canonical work_history + legacy experience)
  const rawWorkList = Array.isArray(resumeData?.work_history) && resumeData.work_history.length > 0
    ? resumeData.work_history
    : (Array.isArray(resumeData?.experience) ? resumeData.experience : []);
  const latestRoleRaw = rawWorkList.length > 0 ? rawWorkList[0] : null;
  const latestRole = latestRoleRaw
    ? {
      ...latestRoleRaw,
      company: latestRoleRaw.employer || latestRoleRaw.company || null,
    }
    : null;
  const topEdu = Array.isArray(resumeData?.education) && resumeData.education.length > 0
    ? resumeData.education[0]
    : null;

  const skillsYearsMap = new Map();
  if (isObj(resumeData?.skills_with_years)) {
    for (const [k, v] of Object.entries(resumeData.skills_with_years)) {
      const norm = normalizeSkillName(k) || k.toLowerCase();
      if (Number.isFinite(Number(v))) {
        skillsYearsMap.set(norm, {
          skill: k,
          years: Number(v),
          source: 'context/resume-data.json',
          verification: resumeVerifLabel,
        });
      }
    }
  }
  for (const [k, v] of Object.entries(formAnswers.skills_years || {})) {
    const norm = normalizeSkillName(k) || k.toLowerCase();
    if (Number.isFinite(Number(v))) {
      skillsYearsMap.set(norm, {
        skill: k,
        years: Number(v),
        source: 'context/form-answers.yaml',
        verification: answersVerifLabel,
      });
    }
  }

  // Optional min salary from preferences.yaml (used only if form-answers doesn't define explicit answer)
  let prefMinSalary = null;
  let prefCurrency = 'USD';
  if (prefsTxt) {
    const mSal = prefsTxt.match(/^\s*(?:min_salary|min_budget|salary_min_usd_month)\s*:\s*([0-9]+(?:\.[0-9]+)?)/m);
    if (mSal) prefMinSalary = mSal[1];
    const mCur = prefsTxt.match(/^\s*currency\s*:\s*["']?([A-Za-z]{3})["']?/m);
    if (mCur) prefCurrency = mCur[1].toUpperCase();
  }

  return {
    contact,
    resume_data: resumeData,
    resume_owner_verified: resumeVerified,
    form_answers: formAnswers,
    form_answers_owner_verified: answersVerified,
    latest_role: latestRole,
    top_education: topEdu,
    skills_years_map: skillsYearsMap,
    pref_min_salary: prefMinSalary,
    pref_currency: prefCurrency,
  };
}

// ---------------- A. Application Identity & Preflight Verification ----------------

function extractHostAndPathTokens(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    const host = u.hostname.toLowerCase().replace(/^(?:www|m)\./, '');
    const pathParts = u.pathname.toLowerCase().split('/').filter(Boolean);
    return { host, pathParts };
  } catch {
    return { host: null, pathParts: [] };
  }
}

export function verifyActivePageIdentity({ activeUrl, activeTitle = '', activeText = '', job, manifest }) {
  const expectedUrls = [
    job?.url,
    manifest?.job_url,
    ...(Array.isArray(job?.source_urls) ? job.source_urls : []),
  ].filter(u => typeof u === 'string' && /^https?:\/\//i.test(u.trim()));

  const normActive = normalizeCanonicalPostingUrl(activeUrl);
  const normActiveApproval = normalizeApprovalUrl(activeUrl);
  if (!normActive || !activeUrl || activeUrl === 'about:blank') {
    return {
      ok: false,
      code: 'application_identity_mismatch',
      reason: `Active browser page URL "${activeUrl || '(empty)'}" is not a valid job application page.`,
    };
  }

  // 1. Exact canonical URL match against job.url / manifest.job_url / job.source_urls
  for (const exp of expectedUrls) {
    if (
      normalizeCanonicalPostingUrl(exp) === normActive ||
      normalizeApprovalUrl(exp) === normActiveApproval
    ) {
      return { ok: true, match_type: 'exact_canonical_url', matched_url: exp };
    }
  }

  // 2. Same-host application step/subpath (e.g. /jobs/123 -> /jobs/123/apply or /application)
  const activeInfo = extractHostAndPathTokens(activeUrl);
  for (const exp of expectedUrls) {
    const expInfo = extractHostAndPathTokens(exp);
    if (activeInfo.host && expInfo.host && activeInfo.host === expInfo.host) {
      const expPath = expInfo.pathParts.join('/');
      const actPath = activeInfo.pathParts.join('/');
      if (expPath && (actPath.startsWith(expPath) || expPath.startsWith(actPath))) {
        return { ok: true, match_type: 'same_host_application_subpath', matched_url: exp };
      }
    }
  }

  // 3. Company + job title evidence check ONLY when active URL shares host with expected URL (e.g. login redirect landed on job portal)
  const companyKey = normalizeCompanyKey(job?.company || manifest?.target_company || '');
  const hay = `${activeTitle || ''} ${activeText || ''}`.toLowerCase();
  const titleWords = String(job?.title || manifest?.target_role || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(w => w.length >= 4);
  const titleHits = titleWords.filter(w => hay.includes(w));
  const sameExpectedHost = expectedUrls.some(exp => {
    const eHost = extractHostAndPathTokens(exp).host;
    return Boolean(eHost && activeInfo.host && eHost === activeInfo.host);
  });
  if (sameExpectedHost && companyKey && hay.includes(companyKey) && titleHits.length >= Math.min(2, titleWords.length)) {
    return { ok: true, match_type: 'same_host_company_and_title_verified', matched_url: activeUrl };
  }

  return {
    ok: false,
    code: 'application_identity_mismatch',
    reason: `Active page URL "${activeUrl}" does not match selected job "${job?.company || ''} — ${job?.title || ''}" (expected: ${expectedUrls[0] || 'none'}). Stopping fail-closed to prevent filling the wrong application.`,
  };
}

export function selectReviewedCvArtifactForUpload(root, pkg, fileFieldAccept = null, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const manifest = pkg?.manifest;
  if (!manifest || !manifest.folder_rel || !manifest.artifacts) {
    return { ok: false, code: 'missing_manifest', reason: 'Preparation manifest or artifacts missing.' };
  }
  const folderAbs = path.resolve(resolvedRoot, manifest.folder_rel);
  const acceptStr = String(fileFieldAccept || '').toLowerCase();
  const acceptAny = !acceptStr.trim() || acceptStr.includes('*/*');
  const acceptsPdf = acceptAny || acceptStr.includes('.pdf') || acceptStr.includes('application/pdf');
  const acceptsHtml = acceptStr.includes('.html') || acceptStr.includes('text/html');
  const acceptsMd = acceptStr.includes('.md') || acceptStr.includes('text/markdown') || acceptStr.includes('.txt');

  const verifySafeArtifact = (relPath, format) => {
    if (!relPath || typeof relPath !== 'string') return null;
    const abs = path.resolve(resolvedRoot, relPath);
    if (!isWithinDir(abs, folderAbs)) return null; // Strictly inside THIS job's isolated package folder!
    if (!fs.existsSync(abs)) return null;
    refuseSymlink(abs, resolvedRoot, home);
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0) return null;
    return {
      ok: true,
      format,
      rel_path: relPath,
      abs_path: abs,
      filename: path.basename(abs),
      bytes: st.size,
    };
  };

  // Prefer job-specific reviewed PDF when generated and accepted by the form
  if (manifest.artifacts.resume_pdf && acceptsPdf) {
    const pdf = verifySafeArtifact(manifest.artifacts.resume_pdf, 'pdf');
    if (pdf) return pdf;
  }

  // Use other formats ONLY when the form explicitly accepts them (never attach original CV!)
  if (manifest.artifacts.resume_html && acceptsHtml) {
    const html = verifySafeArtifact(manifest.artifacts.resume_html, 'html');
    if (html) return html;
  }
  if (manifest.artifacts.resume_md && acceptsMd) {
    const md = verifySafeArtifact(manifest.artifacts.resume_md, 'md');
    if (md) return md;
  }

  if (acceptsPdf && !manifest.artifacts.resume_pdf) {
    return {
      ok: false,
      code: 'pdf_not_generated_manual_action',
      reason: `Form accepts "${fileFieldAccept || 'PDF'}" but reviewed resume.pdf has not been generated yet in "${manifest.folder_rel}". Run \`veycraft triage prepare ${manifest.triage_id || manifest.job_id} --pdf\` or export resume.html to PDF; refusing to attach original CV.`,
    };
  }
  return {
    ok: false,
    code: 'unsupported_cv_format',
    reason: `No reviewed job-specific CV artifact in "${manifest.folder_rel}" matches form accept="${fileFieldAccept || ''}". Refusing to attach original CV.`,
  };
}

export function verifyGuidedFillPreflight(root, {
  id,
  activeSnapshot,
} = {}, {
  home = os.homedir(),
} = {}) {
  const job = getTriageJob(root, id, { home });
  if (job.triage_state === 'applied') {
    return {
      ok: false,
      code: 'already_applied',
      reason: `Job "${job.id}" is already marked applied in logs/applications-log.json.`,
      job,
    };
  }
  if (!job.resume_folder || !job.linked_job_id) {
    return {
      ok: false,
      code: 'reviewed_package_required',
      reason: `Job "${job.id}" has no preparation package yet. Shortlist, run \`veycraft triage prepare ${job.id}\`, and review before assisted form fill.`,
      job,
    };
  }
  const pkg = readPreparationPackage(root, job.resume_folder, { home });
  if (!pkg.exists || !pkg.manifest) {
    return {
      ok: false,
      code: 'reviewed_package_required',
      reason: `Preparation manifest not found in "${job.resume_folder}". Run \`veycraft triage prepare ${job.id}\` first.`,
      job,
    };
  }

  // Enforce package belongs to THIS exact job (never reuse another job's package!)
  const manifest = pkg.manifest;
  if (
    (manifest.triage_id && manifest.triage_id !== job.id) ||
    (manifest.job_id && manifest.job_id !== job.linked_job_id)
  ) {
    return {
      ok: false,
      code: 'package_identity_mismatch',
      reason: `Preparation manifest in "${job.resume_folder}" belongs to job "${manifest.job_id}" / triage "${manifest.triage_id}", NOT "${job.linked_job_id}" / "${job.id}".`,
      job,
      package: pkg,
    };
  }

  // Enforce explicit user review of the tailored CV package before browser filling
  if (manifest.preparation_state !== 'reviewed_ready_for_apply' || manifest.cv_review_status !== 'reviewed_by_user') {
    return {
      ok: false,
      code: 'reviewed_package_required',
      reason: `Preparation package for "${job.id}" is currently "${manifest.preparation_state}" (${manifest.cv_review_status}). Explicit CV review is required before guided form fill (\`veycraft triage review ${job.id} --mark-reviewed\`).`,
      job,
      package: pkg,
    };
  }

  // Pause cleanly on auth wall, CAPTCHA, OTP, or access restriction (NEVER attempt bypass)
  const authDetected = activeSnapshot?.auth_or_challenge_detected || null;
  if (authDetected) {
    return {
      ok: false,
      paused_auth: true,
      code: 'auth_or_challenge_handoff',
      auth_or_challenge_detected: authDetected,
      reason: `Browser page requires manual human intervention (${authDetected}). Complete sign-in or challenge directly in Chrome, then resume guided fill.`,
      job,
      package: pkg,
    };
  }

  // Verify active page URL & identity match selected job
  const pageCheck = verifyActivePageIdentity({
    activeUrl: activeSnapshot?.url || '',
    activeTitle: activeSnapshot?.title || '',
    activeText: activeSnapshot?.text || '',
    job,
    manifest,
  });
  if (!pageCheck.ok) {
    return {
      ok: false,
      code: pageCheck.code,
      reason: pageCheck.reason,
      job,
      package: pkg,
    };
  }

  return {
    ok: true,
    job,
    package: pkg,
    page_identity: pageCheck,
  };
}

// ---------------- B. Form Understanding & Field Mapping ----------------

function matchSavedQuestionAnswer(labelLower, formAnswers) {
  const qs = Array.isArray(formAnswers?.questions) ? formAnswers.questions : [];
  for (const q of qs) {
    if (!q.answer || !Array.isArray(q.match)) continue;
    if (q.match.some(pat => pat && labelLower.includes(pat.toLowerCase()))) {
      return {
        value: q.answer,
        source: 'context/form-answers.yaml',
        verification: formAnswers.owner_verified ? 'verified' : 'inferred',
      };
    }
  }
  return null;
}

function classifyAndProposeField(field, facts, { root, pkg, fieldOverrides = {}, home = os.homedir() } = {}) {
  const selector = field.selector || null;
  const tag = String(field.tag || '').toLowerCase();
  const type = String(field.type || tag).toLowerCase();
  const label = String(field.label || field.placeholder || field.name || field.id || selector || '').trim();
  const normKey = `${label} ${field.name || ''} ${field.id || ''} ${field.placeholder || ''}`.toLowerCase();

  // Safety exclusions: never map submit, button, hidden, disabled, password, or honeypot fields
  if (
    NON_EDITABLE_TYPES.has(type) ||
    tag === 'button' ||
    field.disabled ||
    HONEYPOT_RE.test(String(field.name || '')) ||
    HONEYPOT_RE.test(String(field.id || '')) ||
    isLikelyFinalSubmitTarget({ tag, type, text: label, aria_label: label, id: field.id || '', name: field.name || '' }, selector || '')
  ) {
    return {
      selector,
      tag,
      type,
      label,
      required: Boolean(field.required),
      category: 'non_editable_or_blocked',
      proposed_value: null,
      source: 'blocked_by_safety_guard',
      verification: 'missing',
      requires_user_input: false,
      fillable: false,
      skip_reason: 'Non-editable, disabled, hidden, honeypot, password, or submit-like control.',
    };
  }

  if (SENSITIVE_FIELD_RE.test(normKey)) {
    return {
      selector,
      tag,
      type,
      label,
      required: Boolean(field.required),
      category: 'sensitive_auth_blocked',
      proposed_value: null,
      source: 'blocked_sensitive_field',
      verification: 'missing',
      requires_user_input: true,
      fillable: false,
      skip_reason: 'Sensitive authentication/credential field is never filled or stored by Veycraft.',
    };
  }

  // 1. File Upload Field
  if (type === 'file') {
    const isResumeUpload = /\b(?:resume|cv|curriculum|vitae)\b/i.test(normKey) || !/\b(?:cover|portfolio|transcript|photo|id|passport)\b/i.test(normKey);
    if (!isResumeUpload) {
      return {
        selector,
        tag,
        type,
        label,
        required: Boolean(field.required),
        category: 'file_upload_other',
        proposed_value: null,
        source: 'none',
        verification: 'missing',
        requires_user_input: Boolean(field.required),
        fillable: false,
        skip_reason: 'Non-resume file upload requires explicit user handling.',
      };
    }
    const cvArt = selectReviewedCvArtifactForUpload(root, pkg, field.accept, { home });
    if (!cvArt.ok) {
      return {
        selector,
        tag,
        type,
        label,
        required: Boolean(field.required),
        category: 'file_upload_resume',
        proposed_value: null,
        source: 'preparation-manifest.json',
        verification: 'missing',
        requires_user_input: true,
        fillable: false,
        skip_reason: cvArt.reason,
      };
    }
    return {
      selector,
      tag,
      type,
      label,
      required: Boolean(field.required),
      category: 'file_upload_resume',
      proposed_value: cvArt.filename,
      upload_artifact: cvArt,
      source: `preparation-manifest.json (${cvArt.rel_path})`,
      verification: 'user_confirmed',
      requires_user_input: false,
      fillable: true,
      skip_reason: null,
    };
  }

  // 2. Explicit Per-Application User Overrides (highest priority for this job only)
  const overrideMatch = Object.entries(fieldOverrides || {}).find(([k, v]) => {
    if (v === null || v === undefined || !String(v).trim()) return false;
    const kl = k.trim().toLowerCase();
    return kl === String(selector || '').toLowerCase() || kl === label.toLowerCase() || (label.toLowerCase().includes(kl) && kl.length >= 3);
  });
  if (overrideMatch) {
    return {
      selector,
      tag,
      type,
      label,
      required: Boolean(field.required),
      category: 'user_override',
      proposed_value: String(overrideMatch[1]).trim(),
      source: 'user_override (this application)',
      verification: 'user_confirmed',
      requires_user_input: false,
      fillable: true,
      skip_reason: null,
    };
  }

  const c = facts.contact || {};
  const rd = facts.resume_data || {};
  const fa = facts.form_answers || {};
  const resumeVerif = facts.resume_owner_verified ? 'verified' : 'inferred';

  const makeMapped = (category, value, source, verification) => ({
    selector,
    tag,
    type,
    label,
    required: Boolean(field.required),
    category,
    proposed_value: String(value),
    source,
    verification,
    // Flag inferred values for user review visibility
    requires_user_input: verification === 'inferred',
    fillable: true,
    skip_reason: null,
  });

  // 3. Name & Contact Information
  if (/\bfirst[\s_-]?name\b|\bgiven[\s_-]?name\b/i.test(normKey) && c.first_name) {
    return makeMapped('contact_name', c.first_name, 'context/profile.md', 'verified');
  }
  if (/\blast[\s_-]?name\b|\bfamily[\s_-]?name\b|\bsurname\b/i.test(normKey) && c.last_name) {
    return makeMapped('contact_name', c.last_name, 'context/profile.md', 'verified');
  }
  if (/\b(?:full[\s_-]?name|your[\s_-]?name|candidate[\s_-]?name)\b/i.test(normKey) && !/company|employer/i.test(normKey) && c.full_name) {
    return makeMapped('contact_name', c.full_name, 'context/profile.md', 'verified');
  }
  if ((type === 'email' || /\be[- ]?mail\b/i.test(normKey)) && c.email) {
    return makeMapped('contact_email', c.email, 'context/profile.md', 'verified');
  }
  if ((type === 'tel' || /\b(?:phone|mobile|telephone)\b/i.test(normKey)) && c.phone) {
    return makeMapped('contact_phone', c.phone, 'context/profile.md', 'verified');
  }
  if (/\blinkedin\b/i.test(normKey) && (c.linkedin || rd.linkedin_url)) {
    return makeMapped('contact_link', c.linkedin || rd.linkedin_url, c.linkedin ? 'context/profile.md' : 'context/resume-data.json', 'verified');
  }
  if (/\bgithub\b/i.test(normKey) && (c.github || rd.github_url)) {
    return makeMapped('contact_link', c.github || rd.github_url, c.github ? 'context/profile.md' : 'context/resume-data.json', 'verified');
  }
  if (/\b(?:portfolio|personal\s+website|website)\b/i.test(normKey) && !/company/i.test(normKey) && (c.portfolio || rd.portfolio_url)) {
    return makeMapped('contact_link', c.portfolio || rd.portfolio_url, c.portfolio ? 'context/profile.md' : 'context/resume-data.json', 'verified');
  }

  // 4. Work Experience & Education
  if (/\b(?:current\s+company|current\s+employer|most\s+recent\s+company)\b/i.test(normKey) && facts.latest_role?.company) {
    return makeMapped('work_experience', facts.latest_role.company, 'context/resume-data.json', resumeVerif);
  }
  if (/\b(?:current\s+title|current\s+role|headline)\b/i.test(normKey) && (facts.latest_role?.title || rd.headline)) {
    return makeMapped('work_experience', facts.latest_role?.title || rd.headline, 'context/resume-data.json', resumeVerif);
  }
  if (/\b(?:university|school|college|institution)\b/i.test(normKey) && facts.top_education?.institution) {
    return makeMapped('education', facts.top_education.institution, 'context/resume-data.json', resumeVerif);
  }
  if (/\bdegree\b/i.test(normKey) && facts.top_education?.degree) {
    return makeMapped('education', facts.top_education.degree, 'context/resume-data.json', resumeVerif);
  }

  // 5. Skill-specific years (only from verified/saved skills_years_map — never invented!)
  if (/\byears?\b/i.test(normKey)) {
    for (const [, entry] of facts.skills_years_map.entries()) {
      const skEsc = entry.skill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(?<![A-Za-z0-9])${skEsc}(?![A-Za-z0-9])`, 'i').test(label)) {
        return makeMapped('skills_experience', String(entry.years), entry.source, entry.verification);
      }
    }
  }

  // 6. Location (city / current location)
  if (/\b(?:current\s+location|city|where\s+are\s+you\s+located|location)\b/i.test(normKey) && !/relocat|work\s+auth|sponsor/i.test(normKey) && c.location) {
    return makeMapped('location', c.location, 'context/profile.md', 'verified');
  }

  // 7. Work authorization, salary, notice period, availability, and custom questions — ONLY from verified/saved form-answers.yaml!
  const savedQ = matchSavedQuestionAnswer(normKey, fa);
  if (savedQ) {
    let val = savedQ.value;
    if (type === 'number') {
      const numMatch = String(val).match(/\d+(?:\.\d+)?/);
      if (!numMatch) {
        return {
          selector,
          tag,
          type,
          label,
          required: Boolean(field.required),
          category: 'application_question',
          proposed_value: null,
          source: savedQ.source,
          verification: 'unverified',
          requires_user_input: true,
          fillable: false,
          skip_reason: `Saved answer "${val}" is not numeric for <input type="number">; user input required.`,
        };
      }
      val = numMatch[0];
    }
    const category = /\b(?:salary|compensation|rate|pay)\b/i.test(normKey)
      ? 'salary_expectations'
      : (/\b(?:sponsor|work\s+auth|authorized|visa|relocat)\b/i.test(normKey)
        ? 'work_authorization'
        : (/\b(?:notice|start\s+date|availab|timezone|time\s+zone)\b/i.test(normKey)
          ? 'availability'
          : 'application_question'));
    // Never silently fill legal/work-auth or salary from unverified form-answers (owner_verified: false)!
    if ((category === 'work_authorization' || category === 'salary_expectations') && !fa.owner_verified) {
      return {
        selector,
        tag,
        type,
        label,
        required: Boolean(field.required),
        category,
        proposed_value: null,
        source: savedQ.source,
        verification: 'unverified',
        requires_user_input: true,
        fillable: false,
        skip_reason: `Saved answer in context/form-answers.yaml has owner_verified=false; refusing to auto-fill sensitive ${category} without user confirmation.`,
      };
    }
    return makeMapped(category, val, savedQ.source, savedQ.verification);
  }

  // 8. Skills summary textarea/input
  if (/\b(?:core\s+skills|technical\s+skills|skills)\b/i.test(normKey) && !/\byears?\b/i.test(normKey) && Array.isArray(rd.skills_order) && rd.skills_order.length > 0) {
    return makeMapped('skills', rd.skills_order.join(', '), 'context/resume-data.json', resumeVerif);
  }

  // 9. Unknown or ambiguous question -> leave strictly EMPTY and ask the user!
  return {
    selector,
    tag,
    type,
    label,
    required: Boolean(field.required),
    category: 'application_question',
    proposed_value: null,
    source: 'none',
    verification: 'missing',
    requires_user_input: true,
    fillable: false,
    skip_reason: 'No verified candidate fact or saved user answer matches this question; left blank for user input.',
  };
}

export function mapFormFieldsToCandidateFacts({
  fields = [],
  facts,
  root,
  pkg,
  fieldOverrides = {},
  home = os.homedir(),
}) {
  return (Array.isArray(fields) ? fields : []).map(f =>
    classifyAndProposeField(f, facts, { root, pkg, fieldOverrides, home }),
  );
}

// ---------------- E. Live Read-Back Verification & Stale Detection ----------------

export function computeLiveFormFingerprints(snapshot = {}) {
  const fields = Array.isArray(snapshot.fields) ? snapshot.fields : [];
  const structurePayload = fields.map(f => `${f.selector || ''}|${f.tag || ''}|${f.type || ''}|${f.label || ''}|${Boolean(f.required)}`).join('\n');
  const valuesPayload = fields.map(f => {
    const val = f.type === 'file'
      ? (Array.isArray(f.files) ? f.files.join(',') : String(f.value || ''))
      : (f.type === 'checkbox' || f.type === 'radio' ? String(Boolean(f.checked)) : String(f.value || ''));
    return `${f.selector || ''}=${val}`;
  }).join('\n');
  return {
    form_structure_sha256: computeFormStateSha256(`${normalizeApprovalUrl(snapshot.url || '')}\n${structurePayload}`),
    form_state_sha256: computeFormStateSha256(`${normalizeApprovalUrl(snapshot.url || '')}\n${structurePayload}\n---\n${valuesPayload}`),
  };
}

function valuesMatchForReadBack(intended, liveField) {
  if (!liveField) return { matched: false, actual: null };
  const exp = String(intended ?? '').trim();
  if (liveField.type === 'file') {
    const files = Array.isArray(liveField.files) ? liveField.files : [];
    const val = String(liveField.value || '');
    const matched = files.some(fn => path.basename(fn).toLowerCase() === path.basename(exp).toLowerCase())
      || (val && path.basename(val.replace(/\\/g, '/')).toLowerCase() === path.basename(exp).toLowerCase());
    return { matched, actual: files.join(', ') || val || '(none)' };
  }
  if (liveField.type === 'checkbox' || liveField.type === 'radio') {
    const wantChecked = /^(?:true|1|yes|on|checked)$/i.test(exp);
    return { matched: Boolean(liveField.checked) === wantChecked, actual: String(Boolean(liveField.checked)) };
  }
  const actual = String(liveField.value ?? '').trim();
  if (liveField.tag === 'select' && Array.isArray(liveField.options)) {
    const selectedOpt = liveField.options.find(o => o.selected || o.value === actual);
    const optText = selectedOpt ? String(selectedOpt.text || '').trim() : '';
    const ok = actual.toLowerCase() === exp.toLowerCase() || optText.toLowerCase() === exp.toLowerCase();
    return { matched: ok, actual: optText || actual };
  }
  return { matched: actual === exp || actual.toLowerCase() === exp.toLowerCase(), actual };
}

export function verifyLiveFormReadBack({
  mappedFields = [],
  fillResults = [],
  postSnapshot = {},
  job,
  manifest,
}) {
  const pageRecheck = verifyActivePageIdentity({
    activeUrl: postSnapshot?.url || '',
    activeTitle: postSnapshot?.title || '',
    activeText: postSnapshot?.text || '',
    job,
    manifest,
  });

  const liveBySelector = new Map();
  for (const f of (Array.isArray(postSnapshot.fields) ? postSnapshot.fields : [])) {
    if (f.selector) liveBySelector.set(f.selector, f);
  }
  const fillResultBySelector = new Map();
  for (const r of (Array.isArray(fillResults) ? fillResults : [])) {
    if (r.selector) fillResultBySelector.set(r.selector, r);
  }

  const populatedFields = [];
  const unansweredQuestions = [];
  const mismatches = [];
  const warnings = [];
  const manualActionsRequired = [];
  let attachedCv = null;

  if (!pageRecheck.ok) {
    warnings.push(`Post-fill page identity check failed: ${pageRecheck.reason}`);
    manualActionsRequired.push('Verify you are still on the intended job application page before taking any action.');
  }

  for (const mf of mappedFields) {
    const live = liveBySelector.get(mf.selector);
    const fRes = fillResultBySelector.get(mf.selector);

    if (mf.category === 'non_editable_or_blocked') continue;

    if (mf.category === 'sensitive_auth_blocked') {
      manualActionsRequired.push(`Manual input required for sensitive field "${mf.label}": ${mf.skip_reason}`);
      continue;
    }

    if (!mf.fillable || mf.proposed_value === null) {
      if (mf.category === 'file_upload_resume') {
        manualActionsRequired.push(`Resume upload "${mf.label}": ${mf.skip_reason}`);
      } else {
        unansweredQuestions.push({
          selector: mf.selector,
          label: mf.label,
          type: mf.type,
          required: mf.required,
          category: mf.category,
          reason: mf.skip_reason,
          current_value: live ? (live.value || null) : null,
        });
      }
      continue;
    }

    const cmp = valuesMatchForReadBack(mf.proposed_value, live);
    let readBackStatus = 'matched';
    if (fRes && !fRes.ok) {
      readBackStatus = 'rejected';
      mismatches.push({
        selector: mf.selector,
        label: mf.label,
        intended_value: mf.proposed_value,
        read_back_value: cmp.actual,
        reason: fRes.error || 'Browser rejected value during fill.',
      });
    } else if (!live) {
      readBackStatus = 'missing';
      mismatches.push({
        selector: mf.selector,
        label: mf.label,
        intended_value: mf.proposed_value,
        read_back_value: null,
        reason: 'Field not found in post-fill live DOM read-back.',
      });
    } else if (!cmp.matched) {
      readBackStatus = !cmp.actual || cmp.actual === '(none)' ? 'missing' : 'mismatch';
      mismatches.push({
        selector: mf.selector,
        label: mf.label,
        intended_value: mf.proposed_value,
        read_back_value: cmp.actual,
        reason: readBackStatus === 'missing'
          ? 'Field is empty in live DOM read-back.'
          : `Live value "${cmp.actual}" differs from intended "${mf.proposed_value}".`,
      });
    } else if (mf.verification === 'inferred') {
      readBackStatus = 'uncertain_inferred';
      warnings.push(`Field "${mf.label}" was filled from inferred/unverified source (${mf.source}); confirm accuracy before submitting.`);
    }

    if (mf.category === 'file_upload_resume') {
      attachedCv = {
        selector: mf.selector,
        filename: mf.upload_artifact?.filename || mf.proposed_value,
        rel_path: mf.upload_artifact?.rel_path || null,
        format: mf.upload_artifact?.format || null,
        verified_in_dom: readBackStatus === 'matched',
        read_back_value: cmp.actual,
      };
    }

    populatedFields.push({
      selector: mf.selector,
      label: mf.label,
      category: mf.category,
      intended_value: mf.proposed_value,
      read_back_value: cmp.actual,
      read_back_status: readBackStatus,
      source: mf.source,
      verification: mf.verification,
      skipped_already_filled: Boolean(fRes?.skipped_already_filled),
    });
  }

  for (const valErr of (Array.isArray(postSnapshot.validation_errors) ? postSnapshot.validation_errors : [])) {
    warnings.push(`Page validation error: ${valErr}`);
  }

  const fingerprints = computeLiveFormFingerprints(postSnapshot);
  return {
    page_identity_still_valid: pageRecheck.ok,
    attached_cv: attachedCv,
    populated_fields: populatedFields,
    unanswered_questions: unansweredQuestions,
    mismatches,
    warnings,
    manual_actions_required: manualActionsRequired,
    ...fingerprints,
  };
}

// ---------------- H. Persistence, Stale Invalidation & Recovery ----------------

export function getGuidedFillStatePath(root, folderRel) {
  return path.join(path.resolve(root), folderRel, GUIDED_FILL_STATE_FILENAME);
}

export function readGuidedFillState(root, folderRel, { home = os.homedir(), liveSnapshot = null } = {}) {
  const resolvedRoot = path.resolve(root);
  if (!folderRel || typeof folderRel !== 'string') return { exists: false, state: null };
  const abs = getGuidedFillStatePath(resolvedRoot, folderRel);
  if (!isWithinDir(abs, resolvedRoot) || !fs.existsSync(abs)) {
    return { exists: false, state: null };
  }
  refuseSymlink(abs, resolvedRoot, home);
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
  let stale = false;
  let staleReason = null;

  if (isObj(liveSnapshot)) {
    const liveFp = computeLiveFormFingerprints(liveSnapshot);
    if (parsed.form_state_sha256 && liveFp.form_state_sha256 !== parsed.form_state_sha256) {
      stale = true;
      staleReason = parsed.form_structure_sha256 !== liveFp.form_structure_sha256
        ? 'Live page form structure or URL changed since last read-back verification.'
        : 'Live form field values changed since last read-back verification.';
    }
  }

  return {
    exists: true,
    path: `${folderRel}/${GUIDED_FILL_STATE_FILENAME}`,
    read_back_stale: stale,
    stale_reason: staleReason,
    state: stale
      ? {
          ...parsed,
          status: 'review_stale_form_changed',
          read_back_stale: true,
          stale_reason: staleReason,
          warnings: [...new Set([...(parsed.warnings || []), staleReason])],
          submission_authorized: false,
          auto_submit: false,
        }
      : {
          ...parsed,
          read_back_stale: false,
          stale_reason: null,
          submission_authorized: false,
          auto_submit: false,
        },
  };
}

function saveGuidedFillState(root, folderRel, stateDoc, { home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  const abs = getGuidedFillStatePath(resolvedRoot, folderRel);
  const safeDoc = {
    schema_version: GUIDED_FILL_SCHEMA_VERSION,
    ...stateDoc,
    // Hard non-negotiable submission invariants persisted on every record
    submission_authorized: false,
    auto_submit: false,
    submitted: false,
    review_does_not_authorize_submit: true,
  };
  writeAtomic(abs, JSON.stringify(safeDoc, null, 2) + '\n', {
    mode: 0o600,
    boundary: resolvedRoot,
    home,
  });
  return safeDoc;
}

export function saveGuidedFillFieldOverrides(root, {
  id,
  overrides = {},
} = {}, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
} = {}) {
  const job = getTriageJob(root, id, { home });
  if (!job.resume_folder) {
    throw new Error(`preparation_not_started: No preparation folder exists for "${job.id}".`);
  }
  const existing = readGuidedFillState(root, job.resume_folder, { home });
  const prevOverrides = isObj(existing.state?.field_overrides) ? existing.state.field_overrides : {};
  const nextOverrides = { ...prevOverrides };
  for (const [k, v] of Object.entries(isObj(overrides) ? overrides : {})) {
    const key = String(k || '').trim();
    if (!key || SENSITIVE_FIELD_RE.test(key)) continue; // Never store passwords/tokens!
    if (v === null || v === undefined || !String(v).trim()) delete nextOverrides[key];
    else nextOverrides[key] = String(v).trim().slice(0, 500);
  }
  const saved = saveGuidedFillState(root, job.resume_folder, {
    ...(existing.state || {
      triage_id: job.id,
      job_id: job.linked_job_id,
      application_id: job.linked_application_id,
      company: job.company,
      role_title: job.title,
      expected_url: job.url || null,
      status: 'review_stale_form_changed',
    }),
    field_overrides: nextOverrides,
    // Modifying overrides invalidates any prior read-back until re-filled & re-verified
    status: 'review_stale_form_changed',
    read_back_stale: true,
    stale_reason: 'User updated field overrides; re-run guided fill and read-back verification.',
    updated_at: nowIso,
  }, { home });
  return {
    ok: true,
    job_id: job.linked_job_id,
    triage_id: job.id,
    field_overrides: saved.field_overrides,
    read_back_stale: true,
    submission_authorized: false,
    auto_submit: false,
  };
}

// ---------------- C & F. Guided Non-Submitting Browser Form-Fill Orchestrator ----------------

export async function runGuidedFormFill(root, {
  id,
  port = DEFAULT_CDP_PORT,
  urlMatch = null,
  targetId = null,
  allowLoopback = false,
  fieldOverrides = null,
  dryRun = false,
} = {}, {
  home = os.homedir(),
  nowIso = new Date().toISOString(),
  cdpRunnerImpl = null,
} = {}) {
  const resolvedRoot = path.resolve(root);
  const cdpRun = typeof cdpRunnerImpl === 'function'
    ? cdpRunnerImpl
    : (argv, extraOpts) => runCdpCli(resolvedRoot, argv, {
        home,
        ...(allowLoopback ? { allowLoopbackNav: true } : {}),
        ...extraOpts,
      });

  const commonCdpFlags = [
    '--port', String(port),
    '--no-launch',
    '--json',
    ...(urlMatch ? ['--url-match', String(urlMatch)] : []),
    ...(targetId ? ['--target-id', String(targetId)] : []),
  ];

  // 1. Capture live read-only form snapshot first
  const preSnapRes = await cdpRun(['snapshot', '--fields-only', ...commonCdpFlags]);
  if (!preSnapRes || preSnapRes.exitCode !== 0 || !preSnapRes.data?.ok) {
    throw new Error(`cdp_snapshot_failed: ${preSnapRes?.data?.error || preSnapRes?.lines?.join(' ') || 'Unable to inspect active browser page.'}`);
  }
  const preSnapshot = preSnapRes.data;

  // 2. Run strict application identity & reviewed-package preflight
  const preflight = verifyGuidedFillPreflight(resolvedRoot, {
    id,
    activeSnapshot: preSnapshot,
  }, { home });

  if (!preflight.ok) {
    // Persist paused auth handoff or blocked status inside job folder when package exists
    if (preflight.package?.folder_rel) {
      const prev = readGuidedFillState(resolvedRoot, preflight.package.folder_rel, { home });
      saveGuidedFillState(resolvedRoot, preflight.package.folder_rel, {
        ...(prev.state || {}),
        triage_id: preflight.job.id,
        job_id: preflight.job.linked_job_id,
        application_id: preflight.job.linked_application_id,
        company: preflight.job.company,
        role_title: preflight.job.title,
        expected_url: preflight.job.url || null,
        active_url: preSnapshot.url || null,
        status: preflight.paused_auth ? 'paused_auth_required' : 'preflight_blocked',
        auth_or_challenge_detected: preflight.auth_or_challenge_detected || null,
        last_error: preflight.reason,
        attempts: (Number(prev.state?.attempts) || 0) + 1,
        updated_at: nowIso,
      }, { home });
    }
    return {
      ok: false,
      status: preflight.paused_auth ? 'paused_auth_required' : 'preflight_blocked',
      code: preflight.code,
      reason: preflight.reason,
      ...(preflight.auth_or_challenge_detected ? { auth_or_challenge_detected: preflight.auth_or_challenge_detected } : {}),
      active_url: preSnapshot.url || null,
      submission_authorized: false,
      auto_submit: false,
      submitted: false,
    };
  }

  const { job, package: pkg } = preflight;
  const prevLoaded = readGuidedFillState(resolvedRoot, pkg.folder_rel, { home });
  const prevState = prevLoaded.state || null;
  const resumedFromAuth = prevState?.status === 'paused_auth_required';
  const resumedFromInterruption = prevState?.status === 'error' || prevState?.status === 'review_stale_form_changed';

  const mergedOverrides = {
    ...(isObj(prevState?.field_overrides) ? prevState.field_overrides : {}),
    ...(isObj(fieldOverrides) ? fieldOverrides : {}),
  };

  // 3. Map supported form fields from verified candidate facts & saved answers
  const facts = loadGuidedFillFacts(resolvedRoot, { home });
  const mappedFields = mapFormFieldsToCandidateFacts({
    fields: preSnapshot.fields || [],
    facts,
    root: resolvedRoot,
    pkg,
    fieldOverrides: mergedOverrides,
    home,
  });

  // 4. Safe non-submitting execution (upload CV first, then fill editable fields; skip duplicates already matching)
  const fillResults = [];
  const livePreBySel = new Map((preSnapshot.fields || []).map(f => [f.selector, f]));

  if (!dryRun) {
    // 4a. Upload reviewed CV artifact first (Upload-First rule, avoiding duplicate upload if already attached)
    for (const mf of mappedFields.filter(f => f.fillable && f.category === 'file_upload_resume')) {
      const livePre = livePreBySel.get(mf.selector);
      const alreadyAttached = valuesMatchForReadBack(mf.proposed_value, livePre).matched;
      if (alreadyAttached) {
        fillResults.push({ selector: mf.selector, ok: true, skipped_already_filled: true, method: 'already_attached' });
        continue;
      }
      const upRes = await cdpRun(['upload', mf.selector, mf.upload_artifact.abs_path, ...commonCdpFlags]);
      fillResults.push({
        selector: mf.selector,
        ok: Boolean(upRes && upRes.exitCode === 0 && upRes.data?.ok),
        error: upRes?.data?.error || null,
        method: upRes?.data?.method || 'cdp_upload',
      });
    }

    // 4b. Fill verified editable non-file fields (never touches submit/button/password/honeypot, never sends Enter)
    for (const mf of mappedFields.filter(f => f.fillable && f.category !== 'file_upload_resume')) {
      const livePre = livePreBySel.get(mf.selector);
      const alreadyMatches = valuesMatchForReadBack(mf.proposed_value, livePre).matched;
      if (alreadyMatches) {
        fillResults.push({ selector: mf.selector, ok: true, skipped_already_filled: true, method: 'already_filled' });
        continue;
      }
      const fillRes = await cdpRun(['fill', mf.selector, String(mf.proposed_value), ...commonCdpFlags]);
      fillResults.push({
        selector: mf.selector,
        ok: Boolean(fillRes && fillRes.exitCode === 0 && fillRes.data?.ok),
        error: fillRes?.data?.error || null,
        method: fillRes?.data?.method || 'cdp_fill',
      });
    }
  }

  // 5. Fresh live read-back verification (rechecks page identity + compares every live field value)
  const postSnapRes = dryRun
    ? preSnapRes
    : await cdpRun(['snapshot', '--fields-only', ...commonCdpFlags]);
  if (!postSnapRes || postSnapRes.exitCode !== 0 || !postSnapRes.data?.ok) {
    throw new Error(`cdp_readback_failed: ${postSnapRes?.data?.error || 'Unable to read back form state after filling.'}`);
  }
  const postSnapshot = postSnapRes.data;

  const verification = verifyLiveFormReadBack({
    mappedFields,
    fillResults,
    postSnapshot,
    job,
    manifest: pkg.manifest,
  });

  // 6. Build & persist Guided Pre-Submit Review screen (STRICTLY STOPS BEFORE SUBMISSION)
  const reviewDoc = saveGuidedFillState(resolvedRoot, pkg.folder_rel, {
    triage_id: job.id,
    job_id: job.linked_job_id,
    application_id: job.linked_application_id,
    company: job.company,
    role_title: job.title,
    expected_url: job.url || null,
    active_url: postSnapshot.url || preSnapshot.url || null,
    page_identity_match: preflight.page_identity.match_type,
    page_identity_still_valid: verification.page_identity_still_valid,
    dry_run: Boolean(dryRun),
    status: 'filled_pending_review',
    attempts: (Number(prevState?.attempts) || 0) + 1,
    resumed_from_auth_handoff: resumedFromAuth,
    resumed_from_interruption: resumedFromInterruption,
    read_back_verified_at: nowIso,
    read_back_stale: false,
    form_structure_sha256: verification.form_structure_sha256,
    form_state_sha256: verification.form_state_sha256,
    attached_cv: verification.attached_cv,
    populated_fields: verification.populated_fields,
    unanswered_questions: verification.unanswered_questions,
    mismatches: verification.mismatches,
    warnings: verification.warnings,
    manual_actions_required: verification.manual_actions_required,
    field_overrides: mergedOverrides,
    last_error: null,
    updated_at: nowIso,
    next_human_approval_step: {
      note: 'STOPPED AT PRE-SUBMIT REVIEW. Neither CV review nor form-fill review authorizes final submission.',
      manual_option: 'Inspect every field directly in Chrome and click Submit manually when satisfied.',
      token_option: `Or generate a one-time per-application token in an interactive terminal via \`veycraft cdp approve-submit --job-id ${job.linked_job_id} --company "${job.company}" --url "${postSnapshot.url || job.url || ''}" --selector <submit_css>\`.`,
    },
  }, { home });

  return {
    ok: true,
    status: reviewDoc.status,
    submission_authorized: false,
    auto_submit: false,
    submitted: false,
    review_does_not_authorize_submit: true,
    review: reviewDoc,
  };
}

// ---------------- Scoped CLI Runner (`veycraft assist ...`) ----------------

export async function runGuidedFillCli(root, rawArgs = [], { home = os.homedir(), cdpRunnerImpl = null } = {}) {
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  let json = false;
  let help = false;
  let port = DEFAULT_CDP_PORT;
  let urlMatch = null;
  let targetId = null;
  let allowLoopback = false;
  let dryRun = false;
  let reviewOnly = false;
  const overrides = {};
  const pos = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') json = true;
    else if (a === '--help' || a === '-h') help = true;
    else if (a === '--allow-loopback') allowLoopback = true;
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--review-only') reviewOnly = true;
    else if (a === '--port') {
      const p = Number(args[++i]);
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`Invalid --port value.`);
      port = p;
    } else if (a.startsWith('--port=')) {
      const p = Number(a.slice(7));
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`Invalid --port= value.`);
      port = p;
    } else if (a === '--url-match') {
      urlMatch = args[++i];
      if (!urlMatch) throw new Error('Option --url-match requires a URL substring.');
    } else if (a.startsWith('--url-match=')) {
      urlMatch = a.slice(12);
    } else if (a === '--target-id') {
      targetId = args[++i];
      if (!targetId) throw new Error('Option --target-id requires a CDP target ID.');
    } else if (a.startsWith('--target-id=')) {
      targetId = a.slice(12);
    } else if (a === '--set') {
      const pair = args[++i];
      const eqIdx = typeof pair === 'string' ? pair.indexOf('=') : -1;
      if (eqIdx <= 0) throw new Error('Option --set requires "<field_label_or_selector>=<value>".');
      overrides[pair.slice(0, eqIdx).trim()] = pair.slice(eqIdx + 1).trim();
    } else if (a.startsWith('--set=')) {
      const pair = a.slice(6);
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) throw new Error('Option --set= requires "<field_label_or_selector>=<value>".');
      overrides[pair.slice(0, eqIdx).trim()] = pair.slice(eqIdx + 1).trim();
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown option for \`veycraft assist\`: "${a}".`);
    } else {
      pos.push(a);
    }
  }

  const targetJobId = pos[0];
  if (help || !targetJobId) {
    return {
      json: false,
      exitCode: help ? 0 : 1,
      lines: [
        'Usage:',
        '  veycraft assist <triage-job-id> [--port 9222] [--url-match <substr>] [--set "<label>=<value>"] [--dry-run] [--review-only] [--json]',
        '',
        'Guided Browser Form-Fill & Pre-Submit Review (strictly non-submitting):',
        '- Verifies active page URL & job identity + requires a user-reviewed preparation package.',
        '- Fills only verified editable controls and attaches only the job-specific reviewed CV.',
        '- Runs live DOM read-back verification and STOPS at the Pre-Submit Review screen.',
        '- NEVER clicks Submit, NEVER sends Enter to submit, and NEVER authorizes submission automatically.',
      ],
    };
  }

  if (reviewOnly) {
    const job = getTriageJob(root, targetJobId, { home });
    const loaded = job.resume_folder ? readGuidedFillState(root, job.resume_folder, { home }) : { exists: false, state: null };
    return {
      json,
      exitCode: 0,
      data: {
        ok: true,
        exists: loaded.exists,
        job,
        review: loaded.state,
        submission_authorized: false,
        auto_submit: false,
      },
      lines: loaded.exists
        ? [
            `Guided Pre-Submit Review: ${loaded.state.company} — ${loaded.state.role_title} (${loaded.state.status})`,
            `URL: ${loaded.state.active_url || loaded.state.expected_url || 'n/a'}`,
            `Attached CV: ${loaded.state.attached_cv ? `${loaded.state.attached_cv.filename} (dom_verified=${loaded.state.attached_cv.verified_in_dom})` : 'none'}`,
            `Populated: ${(loaded.state.populated_fields || []).length} · Unanswered: ${(loaded.state.unanswered_questions || []).length} · Mismatches: ${(loaded.state.mismatches || []).length}`,
            'Boundary: STOPPED BEFORE SUBMISSION. Final submission requires explicit per-application human approval.',
          ]
        : [`No guided form-fill review recorded yet for ${job.id}. Run \`veycraft assist ${job.id}\` while the application page is open in Chrome CDP.`],
    };
  }

  const res = await runGuidedFormFill(root, {
    id: targetJobId,
    port,
    urlMatch,
    targetId,
    allowLoopback,
    fieldOverrides: Object.keys(overrides).length > 0 ? overrides : null,
    dryRun,
  }, { home, cdpRunnerImpl });

  if (!res.ok) {
    return {
      json,
      exitCode: res.status === 'paused_auth_required' ? 0 : 1,
      data: res,
      lines: [
        `Guided Fill ${res.status}: ${res.reason}`,
        ...(res.status === 'paused_auth_required' ? ['Complete login/challenge in Chrome and re-run `veycraft assist` to resume safely.'] : []),
      ],
    };
  }

  const rv = res.review;
  return {
    json,
    exitCode: 0,
    data: res,
    lines: [
      `Guided Pre-Submit Review (${rv.dry_run ? 'DRY-RUN' : 'READ-BACK VERIFIED'}): ${rv.company} — ${rv.role_title}`,
      `Application URL: ${rv.active_url || 'n/a'}`,
      `Attached CV:     ${rv.attached_cv ? `${rv.attached_cv.filename} (verified_in_dom=${rv.attached_cv.verified_in_dom})` : 'none'}`,
      `Populated:       ${rv.populated_fields.length} field(s) · Unanswered: ${rv.unanswered_questions.length} · Mismatches: ${rv.mismatches.length} · Warnings: ${rv.warnings.length}`,
      ...rv.mismatches.map(m => `  [MISMATCH] ${m.label}: intended="${m.intended_value}" vs live="${m.read_back_value}"`),
      ...rv.unanswered_questions.map(q => `  [NEEDS USER INPUT] ${q.label}${q.required ? ' (required)' : ''}: ${q.reason}`),
      ...rv.manual_actions_required.map(a => `  [MANUAL ACTION] ${a}`),
      `STOPPED AT PRE-SUBMIT REVIEW: ${rv.next_human_approval_step.note}`,
    ],
  };
}
