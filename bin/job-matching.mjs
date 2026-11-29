// Zero-dependency Local-First Structured Candidate-to-Job Matching Engine for Veycraft (P1.2).
// Deterministic, explainable, privacy-safe scoring backed by context/resume-data.json, context/brief.json,
// and candidate preferences. Never invents candidate facts, never submits applications, zero external calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isObj,
  isWithinDir,
  refuseSymlink,
  readFileBoundedSync,
} from './fs-safety.mjs';
import {
  checkWorkHistoryConsistency,
} from './resume-data.mjs';

// ---------------- 1. Canonical Skill Dictionary, Aliases & Boundary-Safe Matcher ----------------

// Each entry: canonical name -> { aliases: [...], strictCaseOrContext?: boolean, excludeAfter?: RegExp, excludeBefore?: RegExp }
const SKILL_CATALOG = Object.freeze([
  { canonical: 'TypeScript', aliases: ['typescript', 'ts'] },
  { canonical: 'JavaScript', aliases: ['javascript', 'js', 'ecmascript', 'es6', 'es2020'] },
  { canonical: 'Node.js', aliases: ['node.js', 'nodejs', 'node js', 'node'] },
  { canonical: 'React', aliases: ['react', 'react.js', 'reactjs'] },
  { canonical: 'Next.js', aliases: ['next.js', 'nextjs'] },
  { canonical: 'Vue.js', aliases: ['vue.js', 'vuejs', 'vue'] },
  { canonical: 'Angular', aliases: ['angular', 'angularjs'] },
  { canonical: 'Svelte', aliases: ['svelte', 'sveltekit'] },
  { canonical: 'Express', aliases: ['express', 'express.js', 'expressjs'] },
  { canonical: 'NestJS', aliases: ['nestjs', 'nest.js'] },
  { canonical: 'Fastify', aliases: ['fastify'] },
  { canonical: 'Tailwind CSS', aliases: ['tailwind css', 'tailwindcss', 'tailwind'] },
  { canonical: 'HTML', aliases: ['html', 'html5'] },
  { canonical: 'CSS', aliases: ['css', 'css3', 'scss', 'sass'] },
  { canonical: 'Python', aliases: ['python', 'python3'] },
  { canonical: 'Django', aliases: ['django'] },
  { canonical: 'FastAPI', aliases: ['fastapi'] },
  { canonical: 'Flask', aliases: ['flask'] },
  { canonical: 'Go', aliases: ['golang', 'go'], strictShortAlias: 'go' },
  { canonical: 'Rust', aliases: ['rust', 'rustlang'] },
  { canonical: 'Java', aliases: ['java'], excludeAfter: /^script/i },
  { canonical: 'Spring Boot', aliases: ['spring boot', 'springboot', 'spring'] },
  { canonical: 'C#', aliases: ['c#', 'csharp', '.net', 'dotnet', 'asp.net'] },
  { canonical: 'C++', aliases: ['c++', 'cpp'] },
  { canonical: 'PHP', aliases: ['php'] },
  { canonical: 'Laravel', aliases: ['laravel'] },
  { canonical: 'Ruby', aliases: ['ruby', 'ruby on rails', 'rails'] },
  { canonical: 'Swift', aliases: ['swift', 'swiftui'] },
  { canonical: 'Kotlin', aliases: ['kotlin'] },
  { canonical: 'Flutter', aliases: ['flutter', 'dart'] },
  { canonical: 'Solidity', aliases: ['solidity'] },
  { canonical: 'PostgreSQL', aliases: ['postgresql', 'postgres', 'psql'] },
  { canonical: 'MySQL', aliases: ['mysql', 'mariadb'] },
  { canonical: 'MongoDB', aliases: ['mongodb', 'mongo'] },
  { canonical: 'Redis', aliases: ['redis'] },
  { canonical: 'SQLite', aliases: ['sqlite', 'sqlite3'] },
  { canonical: 'SQL', aliases: ['sql'], excludeBefore: /(?:no|postgre|my|ms|t-|pl\/?)$/i },
  { canonical: 'GraphQL', aliases: ['graphql', 'gql'] },
  { canonical: 'REST API', aliases: ['rest api', 'restful', 'rest apis', 'rest'] },
  { canonical: 'gRPC', aliases: ['grpc'] },
  { canonical: 'Kafka', aliases: ['kafka', 'apache kafka'] },
  { canonical: 'RabbitMQ', aliases: ['rabbitmq'] },
  { canonical: 'Elasticsearch', aliases: ['elasticsearch', 'opensearch'] },
  { canonical: 'Docker', aliases: ['docker', 'docker-compose'] },
  { canonical: 'Kubernetes', aliases: ['kubernetes', 'k8s'] },
  { canonical: 'AWS', aliases: ['aws', 'amazon web services'] },
  { canonical: 'GCP', aliases: ['gcp', 'google cloud', 'google cloud platform'] },
  { canonical: 'Azure', aliases: ['azure', 'microsoft azure'] },
  { canonical: 'Terraform', aliases: ['terraform'] },
  { canonical: 'CI/CD', aliases: ['ci/cd', 'cicd', 'github actions', 'gitlab ci', 'jenkins'] },
  { canonical: 'Linux', aliases: ['linux', 'ubuntu'] },
  { canonical: 'Git', aliases: ['git'], excludeAfter: /^(?:hub|lab)/i },
  { canonical: 'Playwright', aliases: ['playwright'] },
  { canonical: 'Cypress', aliases: ['cypress'] },
  { canonical: 'Jest', aliases: ['jest'] },
  { canonical: 'Vitest', aliases: ['vitest'] },
  { canonical: 'Prisma', aliases: ['prisma'] },
  { canonical: 'Machine Learning', aliases: ['machine learning', 'ml', 'pytorch', 'tensorflow'] },
]);

const ALIAS_TO_CANONICAL = new Map();
const CANONICAL_META = new Map();
for (const entry of SKILL_CATALOG) {
  CANONICAL_META.set(entry.canonical.toLowerCase(), entry);
  ALIAS_TO_CANONICAL.set(entry.canonical.toLowerCase(), entry.canonical);
  for (const alias of entry.aliases) {
    ALIAS_TO_CANONICAL.set(alias.toLowerCase(), entry.canonical);
  }
}

export function normalizeSkillName(raw) {
  const clean = String(raw || '').replace(/[*_`()[\]]/g, '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const lower = clean.toLowerCase();
  if (ALIAS_TO_CANONICAL.has(lower)) return ALIAS_TO_CANONICAL.get(lower);
  // Strip trailing ".js" variant if base matches (e.g. "ReactJS")
  const stripped = lower.replace(/\.?js$/, '');
  if (stripped && ALIAS_TO_CANONICAL.has(stripped)) return ALIAS_TO_CANONICAL.get(stripped);
  return clean;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Strict token-boundary check: prevents "Go" matching "Google", "Java" matching "JavaScript", "Git" matching "GitHub", "SQL" matching "NoSQL"
export function findSkillMentionInText(text, skillRaw) {
  const haystack = String(text || '');
  if (!haystack.trim() || !skillRaw) return null;
  const canonical = normalizeSkillName(skillRaw);
  const meta = CANONICAL_META.get(canonical.toLowerCase());
  const candidates = meta ? [meta.canonical, ...meta.aliases] : [String(skillRaw).trim()];

  // Deduplicate case-insensitively, longest first so "Node.js" matches before "node"
  const uniq = [...new Map(candidates.map(c => [c.toLowerCase(), c])).values()]
    .sort((a, b) => b.length - a.length);

  for (const term of uniq) {
    const tLower = term.toLowerCase();
    // Special guard for ultra-short ambiguous programming language tokens ("go", "ts", "js", "ml")
    if (tLower === 'go') {
      // Match capitalized "Go" in technical contexts (Go, / Go / Go developer / Go engineer / Go/Rust / with Go / in Go)
      // Never match lowercase English verb "go to", "going", or "Google"
      const goRe = /(?<![A-Za-z0-9_+#])Go(?![A-Za-z0-9_+#]|\.[A-Za-z])/g;
      let gm;
      while ((gm = goRe.exec(haystack)) !== null) {
        const after = haystack.slice(gm.index + 2, gm.index + 24);
        const before = haystack.slice(Math.max(0, gm.index - 24), gm.index);
        // Reject English phrases like "Go to", "Go beyond", "Go live", "Go-to-market"
        if (/^\s+(?:to|live|beyond|ahead|fast|further|through|back|forward|from)\b/i.test(after)) continue;
        if (/^-to-/i.test(after)) continue;
        // Require either punctuation/list boundary or technical context near "Go"
        const techNearby = /[,/|;.)\n]|^\s*(?:developer|engineer|backend|microservices|services|api|programming|language|experience|stack|code)/i.test(after)
          || /(?:in|with|using|stack|languages?|skills?|experience|[,/|:(])\s*$/i.test(before);
        if (techNearby) {
          return { canonical, matched_term: 'Go', exact: true };
        }
      }
      continue;
    }

    if (tLower === 'ts' || tLower === 'js' || tLower === 'ml') {
      // Require uppercase or explicit list/slash boundary for 2-letter abbreviations
      const abbrRe = new RegExp(`(?<![A-Za-z0-9_+#])(?:${escapeRegExp(term.toUpperCase())})(?![A-Za-z0-9_+#]|\\.[A-Za-z])`, 'g');
      const m = abbrRe.exec(haystack);
      if (m) return { canonical, matched_term: m[0], exact: false };
      continue;
    }

    const re = new RegExp(`(?<![A-Za-z0-9_+#])${escapeRegExp(term)}(?![A-Za-z0-9_+#]|\\.[A-Za-z])`, 'gi');
    let m;
    while ((m = re.exec(haystack)) !== null) {
      const before = haystack.slice(Math.max(0, m.index - 16), m.index);
      const after = haystack.slice(m.index + m[0].length, m.index + m[0].length + 16);
      if (meta?.excludeAfter && meta.excludeAfter.test(after)) continue;
      if (meta?.excludeBefore && meta.excludeBefore.test(before)) continue;
      // Avoid matching generic word "node" in non-tech prose like "network node" unless Node.js / NodeJS / Node + JS/backend context
      if (tLower === 'node' && !/\.js\b/i.test(after)) {
        const nodeTech = /(?:express|nest|typescript|javascript|react|next|backend|api|npm|stack|developer|engineer|[,/|])/i.test(`${before} ${after}`);
        if (!nodeTech) continue;
      }
      if (tLower === 'rest') {
        if (/^\s+(?:of|assured|easy|in|on)\b/i.test(after)) continue;
        if (/\bthe\s+$/i.test(before)) continue;
      }
      if (tLower === 'spring') {
        if (!/(?:boot|java|framework|cloud|mvc|security|[,/|])/i.test(`${before} ${after}`)) continue;
      }
      return {
        canonical,
        matched_term: m[0],
        exact: m[0].toLowerCase() === canonical.toLowerCase(),
      };
    }
  }
  return null;
}

// ---------------- 2. Explicit Salary Parser (Rejects Arbitrary Numbers) ----------------

const CURRENCY_SYMBOL_TO_CODE = Object.freeze({
  '$': 'USD',
  'us$': 'USD',
  'usd': 'USD',
  '€': 'EUR',
  'eur': 'EUR',
  '£': 'GBP',
  'gbp': 'GBP',
  'aed': 'AED',
  'sar': 'SAR',
  'egp': 'EGP',
  'cad': 'CAD',
  'ca$': 'CAD',
  'aud': 'AUD',
  'au$': 'AUD',
  'chf': 'CHF',
});

function normalizeCurrencyCode(raw) {
  if (!raw) return null;
  const k = String(raw).trim().toLowerCase();
  return CURRENCY_SYMBOL_TO_CODE[k] || (/^[A-Z]{3}$/.test(String(raw).trim()) ? String(raw).trim() : null);
}

function parseScaledAmount(numStr, suffix) {
  const n = Number(String(numStr || '').replace(/,/g, ''));
  if (!Number.isFinite(n) || n <= 0) return null;
  if (suffix && /^k$/i.test(suffix)) return Math.round(n * 1000);
  return Math.round(n);
}

function inferSalaryPeriod(contextStr, amount) {
  const s = String(contextStr || '').toLowerCase();
  if (/\/\s*(?:hr|hour)\b|\bper\s+hour\b|\bhourly\b|\bhr\b/i.test(s)) return 'hour';
  if (/\/\s*(?:mo|month)\b|\bper\s+month\b|\bmonthly\b/i.test(s)) return 'month';
  if (/\/\s*(?:yr|year|annum)\b|\bper\s+year\b|\bannual(?:ly)?\b|\bp\.a\.\b|\byearly\b/i.test(s)) return 'year';
  if (/\b(?:fixed|project|contract\s+budget|budget)\b/i.test(s)) return 'project';
  // Only infer period from scale if unambiguous; otherwise 'unknown'
  if (amount >= 25000) return 'year';
  return 'unknown';
}

export function parseExplicitSalary(input, { isStructuredField = false, fallbackCurrency = null } = {}) {
  if (input === null || input === undefined) return null;

  // Structured numeric salary fields (e.g., row.salary_min, row.salary_max)
  if (typeof input === 'number') {
    if (!isStructuredField || !Number.isFinite(input) || input <= 0) return null;
    return {
      min: Math.round(input),
      max: Math.round(input),
      currency: normalizeCurrencyCode(fallbackCurrency) || 'USD',
      period: inferSalaryPeriod('', input),
      raw: String(input),
      source: 'structured_field',
    };
  }

  const text = String(input).replace(/\s+/g, ' ').trim();
  if (!text) return null;

  // Structured field with plain number or range like "120000 - 150000" or "$1,200"
  if (isStructuredField) {
    const plainNum = text.match(/^(\d[\d,]*(?:\.\d+)?)(k)?(?:\s*[-–—to]+\s*(\d[\d,]*(?:\.\d+)?)(k)?)?$/i);
    if (plainNum) {
      const a = parseScaledAmount(plainNum[1], plainNum[2]);
      const b = plainNum[3] ? parseScaledAmount(plainNum[3], plainNum[4] || plainNum[2]) : a;
      if (a) {
        return {
          min: Math.min(a, b || a),
          max: Math.max(a, b || a),
          currency: normalizeCurrencyCode(fallbackCurrency) || 'USD',
          period: inferSalaryPeriod(text, Math.max(a, b || a)),
          raw: text.slice(0, 64),
          source: 'structured_field',
        };
      }
    }
  }

  // Pattern A: Currency prefix before number/range — e.g. "$120,000 - $150,000/yr", "EUR 70k-85k", "€4,000/month", "$45/hr"
  const prefixRe = /\b(US\$|CA\$|AU\$|USD|EUR|GBP|AED|SAR|EGP|CAD|AUD|CHF)|([\$€£])/gi;
  // Use full match scanning to strictly require a currency symbol/code adjacent to the amount (never arbitrary numbers!)
  const salPrefixRe = /(US\$|CA\$|AU\$|[\$€£]|\b(?:USD|EUR|GBP|AED|SAR|EGP|CAD|AUD|CHF)\b)\s*(\d[\d,]*(?:\.\d+)?)(k)?(?:\s*(?:-|–|—|\bto\b)\s*(?:US\$|CA\$|AU\$|[\$€£]|\b(?:USD|EUR|GBP|AED|SAR|EGP|CAD|AUD|CHF)\b)?\s*(\d[\d,]*(?:\.\d+)?)(k)?)?(?:\s*(\/\s*(?:yr|year|annum|mo|month|hr|hour)\b|\b(?:per\s+(?:year|month|hour)|annually|yearly|monthly|hourly|p\.a\.)\b))?/gi;

  let m;
  while ((m = salPrefixRe.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 40);
    // Reject non-compensation monetary figures (company funding, revenue, ARR, valuation, volume)
    if (/\b(?:raised|funding|series\s+[a-f]|valuation|revenue|arr|gmv|volume|settlement|transactions?|market\s+cap|saved|savings|budget\s+of\s+the\s+company)\b/i.test(`${before} ${after}`)) {
      continue;
    }
    const currency = normalizeCurrencyCode(m[1]) || normalizeCurrencyCode(fallbackCurrency) || 'USD';
    const suf1 = m[3] || (m[5] && Number(m[2].replace(/,/g, '')) < 1000 ? m[5] : null);
    const a = parseScaledAmount(m[2], suf1);
    const b = m[4] ? parseScaledAmount(m[4], m[5] || m[3]) : a;
    if (!a) continue;
    const min = Math.min(a, b || a);
    const max = Math.max(a, b || a);
    return {
      min,
      max,
      currency,
      period: inferSalaryPeriod(`${before} ${m[0]} ${after}`, max),
      raw: m[0].trim().slice(0, 64),
      source: isStructuredField ? 'structured_field' : 'jd_explicit_salary',
    };
  }

  // Pattern B: Amount followed by currency code — e.g. "80,000 - 100,000 EUR/year", "120k USD", "4500 AED/month"
  const salSuffixRe = /\b(\d[\d,]*(?:\.\d+)?)(k)?(?:\s*(?:-|–|—|\bto\b)\s*(\d[\d,]*(?:\.\d+)?)(k)?)?\s*(USD|EUR|GBP|AED|SAR|EGP|CAD|AUD|CHF)\b(?:\s*(\/\s*(?:yr|year|annum|mo|month|hr|hour)\b|\b(?:per\s+(?:year|month|hour)|annually|yearly|monthly|hourly|p\.a\.)\b))?/gi;
  while ((m = salSuffixRe.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 40);
    if (/\b(?:raised|funding|series\s+[a-f]|valuation|revenue|arr|gmv|volume|settlement|transactions?|market\s+cap)\b/i.test(`${before} ${after}`)) {
      continue;
    }
    const currency = normalizeCurrencyCode(m[5]);
    const suf1 = m[2] || (m[4] && Number(m[1].replace(/,/g, '')) < 1000 ? m[4] : null);
    const a = parseScaledAmount(m[1], suf1);
    const b = m[3] ? parseScaledAmount(m[3], m[4] || m[2]) : a;
    if (!a || !currency) continue;
    const min = Math.min(a, b || a);
    const max = Math.max(a, b || a);
    return {
      min,
      max,
      currency,
      period: inferSalaryPeriod(`${before} ${m[0]} ${after}`, max),
      raw: m[0].trim().slice(0, 64),
      source: isStructuredField ? 'structured_field' : 'jd_explicit_salary',
    };
  }

  // Suppress unused warning reference
  void prefixRe;
  return null;
}

// ---------------- 3. Job Requirement Extractor (Skills, Experience, Seniority, Work Mode, Languages) ----------------

const SENIORITY_RANK = Object.freeze({
  junior: 1,
  mid: 2,
  senior: 3,
  staff_or_lead: 4,
  executive: 5,
});

function detectSeniorityFromText(text) {
  const s = String(text || '');
  if (/\b(?:cto|vp\s+of|vice\s+president|director\s+of|head\s+of)\b/i.test(s)) return 'executive';
  if (/\b(?:principal|staff|tech\s+lead|team\s+lead|lead\s+(?:engineer|developer|architect)|architect)\b/i.test(s)) return 'staff_or_lead';
  if (/\b(?:senior|sr\.?)\b/i.test(s)) return 'senior';
  if (/\b(?:mid[- ]?level|intermediate|medior)\b/i.test(s)) return 'mid';
  if (/\b(?:junior|jr\.?|entry[- ]?level|graduate|intern)\b/i.test(s)) return 'junior';
  return null;
}

const ROLE_FAMILIES = Object.freeze({
  backend: /\b(?:back[- ]?end|api|microservices|distributed\s+systems|server[- ]?side|platform\s+engineer)\b/i,
  frontend: /\b(?:front[- ]?end|ui\s+engineer|react\s+developer|next\.?js\s+developer|web\s+ui)\b/i,
  fullstack: /\b(?:full[- ]?stack|software\s+engineer|software\s+developer|web\s+developer|product\s+engineer)\b/i,
  mobile: /\b(?:ios|android|mobile\s+(?:engineer|developer)|flutter|react\s+native|swift)\b/i,
  devops: /\b(?:devops|sre|site\s+reliability|cloud\s+engineer|infrastructure\s+engineer|kubernetes)\b/i,
  data_ml: /\b(?:data\s+(?:scientist|engineer)|machine\s+learning|ml\s+engineer|ai\s+engineer|analytics\s+engineer)\b/i,
  qa: /\b(?:qa\s+engineer|quality\s+assurance|sdet|test\s+automation)\b/i,
  security: /\b(?:security\s+engineer|appsec|cybersecurity|infosec)\b/i,
});

function detectRoleFamilies(text) {
  const out = [];
  const s = String(text || '');
  for (const [fam, re] of Object.entries(ROLE_FAMILIES)) {
    if (re.test(s)) out.push(fam);
  }
  return out;
}

const KNOWN_LANGUAGES = Object.freeze([
  { code: 'en', name: 'English', re: /\b(?:english)\b/i },
  { code: 'ar', name: 'Arabic', re: /\b(?:arabic|العربية)\b/i },
  { code: 'de', name: 'German', re: /\b(?:german|deutsch)\b/i },
  { code: 'fr', name: 'French', re: /\b(?:french|français|francais)\b/i },
  { code: 'es', name: 'Spanish', re: /\b(?:spanish|español|espanol)\b/i },
  { code: 'nl', name: 'Dutch', re: /\b(?:dutch|nederlands)\b/i },
  { code: 'pt', name: 'Portuguese', re: /\b(?:portuguese)\b/i },
  { code: 'it', name: 'Italian', re: /\b(?:italian)\b/i },
  { code: 'ja', name: 'Japanese', re: /\b(?:japanese)\b/i },
]);

function normalizeLanguageCode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  for (const lang of KNOWN_LANGUAGES) {
    if (s === lang.code || s === lang.name.toLowerCase() || lang.re.test(s)) return lang.code;
  }
  return s.length === 2 ? s : null;
}

function languageNameFromCode(code) {
  const found = KNOWN_LANGUAGES.find(l => l.code === code);
  return found ? found.name : String(code || '').toUpperCase();
}

function splitRequiredVsPreferredText(fullText) {
  const lines = String(fullText || '').replace(/\r\n/g, '\n').split('\n');
  const requiredLines = [];
  const preferredLines = [];
  const neutralLines = [];

  const PREFERRED_HEADING_RE = /^(?:#+\s*)?(?:nice\s+to\s+have|preferred(?:\s+qualifications|\s+skills)?|bonus(?:\s+points|\s+skills)?|good\s+to\s+have|plus|optional|desirable|what\s+sets\s+you\s+apart)\s*:?\s*$/i;
  const REQUIRED_HEADING_RE = /^(?:#+\s*)?(?:requirements?|required(?:\s+skills|\s+qualifications)?|must\s+have|qualifications|what\s+you(?:'ll|\s+will)?\s+bring|essential|minimum\s+qualifications|core\s+skills)\s*:?\s*$/i;
  const OTHER_HEADING_RE = /^(?:#+\s*)?(?:about\s+us|benefits|perks|compensation|salary|how\s+to\s+apply|about\s+the\s+company|our\s+mission)\s*:?\s*$/i;

  const INLINE_PREFERRED_RE = /\b(?:nice\s+to\s+have|preferred|bonus|is\s+a\s+plus|as\s+a\s+plus|optional|desirable|ideally|advantageous)\b/i;
  const INLINE_REQUIRED_RE = /\b(?:required|must\s+have|must\s+be|mandatory|essential|strong\s+experience|proficient\s+in|hands-on\s+experience|minimum\s+of|proven\s+experience)\b/i;

  let mode = 'neutral';
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (PREFERRED_HEADING_RE.test(trimmed)) { mode = 'preferred'; continue; }
    if (REQUIRED_HEADING_RE.test(trimmed)) { mode = 'required'; continue; }
    if (OTHER_HEADING_RE.test(trimmed)) { mode = 'other'; continue; }

    // Split sentence-level inline clauses (e.g. "Required: Node.js, TypeScript. Nice to have: Kubernetes.")
    const sentences = trimmed.split(/(?<=[.!?;])\s+/);
    for (const sent of sentences) {
      if (INLINE_PREFERRED_RE.test(sent) && !INLINE_REQUIRED_RE.test(sent)) {
        preferredLines.push(sent);
      } else if (INLINE_REQUIRED_RE.test(sent)) {
        requiredLines.push(sent);
      } else if (mode === 'preferred') {
        preferredLines.push(sent);
      } else if (mode === 'required') {
        requiredLines.push(sent);
      } else if (mode !== 'other') {
        neutralLines.push(sent);
      }
    }
  }

  return {
    requiredText: requiredLines.join('\n'),
    preferredText: preferredLines.join('\n'),
    neutralText: neutralLines.join('\n'),
  };
}

function extractSkillsFromText(text) {
  const found = [];
  const seen = new Set();
  for (const entry of SKILL_CATALOG) {
    const hit = findSkillMentionInText(text, entry.canonical);
    if (hit && !seen.has(hit.canonical)) {
      seen.add(hit.canonical);
      found.push(hit.canonical);
    }
  }
  return found;
}

export function extractJobRequirements(job = {}) {
  const title = String(job.title || job.role || '').trim();
  const company = String(job.company || '').trim() || null;
  const description = String(job.description || job.jd || job.snippet || '').trim();
  const tags = Array.isArray(job.tags) ? job.tags.map(t => String(t || '').trim()).filter(Boolean) : [];
  const fullText = [title, description].filter(Boolean).join('\n');

  // 1. Skills: structured fields take precedence, supplemented by JD text sections
  const requiredSet = new Set();
  const preferredSet = new Set();

  if (Array.isArray(job.required_skills)) {
    for (const s of job.required_skills) {
      const norm = normalizeSkillName(s);
      if (norm) requiredSet.add(norm);
    }
  }
  if (Array.isArray(job.preferred_skills) || Array.isArray(job.nice_to_have_skills)) {
    for (const s of [...(job.preferred_skills || []), ...(job.nice_to_have_skills || [])]) {
      const norm = normalizeSkillName(s);
      if (norm && !requiredSet.has(norm)) preferredSet.add(norm);
    }
  }

  const split = splitRequiredVsPreferredText(description);
  for (const s of extractSkillsFromText(title)) requiredSet.add(s);
  for (const s of extractSkillsFromText(split.requiredText)) requiredSet.add(s);
  for (const s of extractSkillsFromText(split.preferredText)) {
    if (!requiredSet.has(s)) preferredSet.add(s);
  }
  for (const t of tags) {
    const norm = normalizeSkillName(t);
    if (norm && CANONICAL_META.has(norm.toLowerCase()) && !preferredSet.has(norm)) {
      requiredSet.add(norm);
    }
  }
  // If JD had neither explicit required nor preferred sections, extract from neutral description
  if (requiredSet.size === 0 && preferredSet.size === 0 && split.neutralText) {
    for (const s of extractSkillsFromText(split.neutralText)) requiredSet.add(s);
  }

  // 2. Experience years requirement (strictly explicit years-of-experience phrases only)
  let minYears = Number.isFinite(Number(job.min_years)) ? Number(job.min_years) : null;
  let maxYears = Number.isFinite(Number(job.max_years)) ? Number(job.max_years) : null;
  let yearsEvidence = minYears !== null ? `structured min_years=${minYears}` : null;
  if (minYears === null) {
    const yrRangeRe = /\b(\d{1,2})\s*(?:\+|plus)?\s*(?:[-–—to]+\s*(\d{1,2})\s*)?(?:\+\s*)?(?:years?|yrs?)\s+(?:of\s+)?(?:[A-Za-z0-9.+#/-]+\s+){0,6}experience\b/i;
    const yrMinRe = /\b(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+(\d{1,2})\+?\s*(?:years?|yrs?)\b/i;
    const m1 = fullText.match(yrRangeRe);
    const m2 = !m1 ? fullText.match(yrMinRe) : null;
    if (m1) {
      minYears = Number(m1[1]);
      if (m1[2]) maxYears = Number(m1[2]);
      yearsEvidence = m1[0].trim();
    } else if (m2) {
      minYears = Number(m2[1]);
      yearsEvidence = m2[0].trim();
    }
  }

  // 3. Seniority & role family
  const seniority = job.seniority ? String(job.seniority).toLowerCase() : (detectSeniorityFromText(title) || detectSeniorityFromText(split.requiredText));
  const roleFamilies = detectRoleFamilies(`${title}\n${tags.join(' ')}`);

  // 4. Work mode & locations
  let workMode = null;
  if (typeof job.work_mode === 'string' && job.work_mode.trim()) {
    const wm = job.work_mode.trim().toLowerCase();
    if (/remote/i.test(wm)) workMode = 'remote';
    else if (/hybrid/i.test(wm)) workMode = 'hybrid';
    else if (/on[- ]?site|office/i.test(wm)) workMode = 'onsite';
  } else if (job.remote === true) {
    workMode = 'remote';
  } else if (job.remote === false) {
    workMode = /\bhybrid\b/i.test(fullText) ? 'hybrid' : 'onsite';
  } else {
    if (/\b(?:100%\s+remote|fully\s+remote|remote[- ]only|remote[- ]first|work\s+from\s+anywhere|remote\s+(?:role|position|job)|(?:^|[,(|])\s*remote(?:\s*[,)|]|$))\b/i.test(`${title} ${job.location || ''} ${description}`)) {
      workMode = 'remote';
    } else if (/\bhybrid\b/i.test(`${title} ${job.location || ''} ${description}`)) {
      workMode = 'hybrid';
    } else if (/\b(?:on[- ]?site|onsite|in[- ]office|in[- ]person)\b/i.test(`${title} ${job.location || ''} ${description}`)) {
      workMode = 'onsite';
    }
  }

  const jobLocations = [];
  const rawLocs = [
    ...(Array.isArray(job.locations) ? job.locations : []),
    ...(typeof job.location === 'string' && job.location.trim() ? [job.location.trim()] : []),
    ...(typeof job.candidate_required_location === 'string' && job.candidate_required_location.trim() ? [job.candidate_required_location.trim()] : []),
  ];
  for (const rl of rawLocs) {
    for (const piece of String(rl).split(/[;/|]/)) {
      const clean = piece.trim();
      if (clean && !jobLocations.some(x => x.toLowerCase() === clean.toLowerCase())) {
        jobLocations.push(clean);
      }
    }
  }
  // Detect explicit geo restriction in prose (e.g., "US only", "EU only", "UK residents only", "Must be based in Germany")
  let geoRestriction = null;
  const geoRe = /\b((?:US|USA|U\.S\.|United\s+States|UK|United\s+Kingdom|EU|Europe|EMEA|Canada|Germany|DACH)\s+(?:only|residents?\s+only|based\s+only|work\s+authorization\s+required)|must\s+be\s+(?:located|based|residing)\s+in\s+[A-Za-z .,-]{2,35})/i;
  const gm = `${jobLocations.join(', ')} ${description}`.match(geoRe);
  if (gm) geoRestriction = gm[1].trim();

  // 5. Salary (strict explicit parsing — never arbitrary numbers!)
  let salary = null;
  if (Number.isFinite(Number(job.salary_min)) && Number(job.salary_min) > 0) {
    const sMin = Math.round(Number(job.salary_min));
    const sMax = Number.isFinite(Number(job.salary_max)) && Number(job.salary_max) >= sMin ? Math.round(Number(job.salary_max)) : sMin;
    salary = {
      min: sMin,
      max: sMax,
      currency: normalizeCurrencyCode(job.salary_currency || job.currency) || 'USD',
      period: job.salary_period || inferSalaryPeriod('', sMax),
      raw: `${normalizeCurrencyCode(job.salary_currency || job.currency) || 'USD'} ${sMin}${sMax !== sMin ? `-${sMax}` : ''}`,
      source: 'structured_field',
    };
  } else if (job.salary !== undefined && job.salary !== null && String(job.salary).trim()) {
    salary = parseExplicitSalary(job.salary, { isStructuredField: true, fallbackCurrency: job.salary_currency || job.currency });
  } else if (job.budget !== undefined && job.budget !== null && String(job.budget).trim()) {
    salary = parseExplicitSalary(job.budget, { isStructuredField: true, fallbackCurrency: job.salary_currency || job.currency });
  } else if (job.budget_raw !== undefined && job.budget_raw !== null && String(job.budget_raw).trim()) {
    salary = parseExplicitSalary(job.budget_raw, { isStructuredField: true, fallbackCurrency: job.salary_currency || job.currency });
  } else if (description) {
    salary = parseExplicitSalary(description, { isStructuredField: false });
  }

  // 6. Language requirements (mandatory vs preferred)
  const mandatoryLangs = new Set();
  const preferredLangs = new Set();
  if (Array.isArray(job.required_languages)) {
    for (const l of job.required_languages) {
      const code = normalizeLanguageCode(l);
      if (code) mandatoryLangs.add(code);
    }
  }
  if (Array.isArray(job.preferred_languages)) {
    for (const l of job.preferred_languages) {
      const code = normalizeLanguageCode(l);
      if (code && !mandatoryLangs.has(code)) preferredLangs.add(code);
    }
  }
  // Extract language clauses from JD sentences
  const sentences = description.replace(/\r\n/g, '\n').split(/[\n.!?;]+/);
  for (const sent of sentences) {
    for (const lang of KNOWN_LANGUAGES) {
      if (!lang.re.test(sent)) continue;
      const isPref = /\b(?:plus|bonus|preferred|nice\s+to\s+have|optional|advantage)\b/i.test(sent);
      const isMand = /\b(?:required|must|mandatory|fluent|native|proficient|business[- ]level|c1|c2|b2|strong\s+written|excellent)\b/i.test(sent);
      if (isPref && !isMand) {
        if (!mandatoryLangs.has(lang.code)) preferredLangs.add(lang.code);
      } else if (isMand) {
        mandatoryLangs.add(lang.code);
        preferredLangs.delete(lang.code);
      }
    }
  }

  return {
    title,
    company,
    required_skills: [...requiredSet],
    preferred_skills: [...preferredSet],
    min_years: minYears,
    max_years: maxYears,
    years_evidence: yearsEvidence,
    seniority,
    role_families: roleFamilies,
    work_mode: workMode,
    locations: jobLocations,
    geo_restriction: geoRestriction,
    salary,
    mandatory_languages: [...mandatoryLangs],
    preferred_languages: [...preferredLangs],
  };
}

// ---------------- 4. Candidate Profile Normalization (Zero PII Exposure) ----------------

export function buildCandidateMatchProfile({
  resumeData = null,
  brief = null,
  preferences = null,
  nowIso = new Date().toISOString(),
} = {}) {
  const rd = isObj(resumeData) ? resumeData : null;
  const br = isObj(brief) ? brief : null;
  const pr = isObj(preferences) ? preferences : null;

  const ownerVerified = Boolean(rd?.owner_verified ?? br?.candidate_profile?.owner_verified ?? false);

  // Build normalized skill map: canonical -> { years, source, verified }
  const skillsMap = new Map();
  const addCandSkill = (rawSkill, years, source, verified) => {
    const canonical = normalizeSkillName(rawSkill);
    if (!canonical) return;
    const key = canonical.toLowerCase();
    const prev = skillsMap.get(key);
    const numYrs = typeof years === 'number' && Number.isFinite(years) ? years : null;
    if (!prev) {
      skillsMap.set(key, { canonical, years: numYrs, source, verified: Boolean(verified) });
    } else {
      if (verified && !prev.verified) {
        prev.verified = true;
        prev.source = source;
      }
      if (numYrs !== null && (prev.years === null || numYrs > prev.years)) {
        prev.years = numYrs;
      }
    }
  };

  if (rd && isObj(rd.skills_with_years)) {
    const inferredClaims = Array.isArray(rd.fact_provenance?.inferred_info)
      ? rd.fact_provenance.inferred_info.map(i => String(i.claim || '').toLowerCase())
      : [];
    for (const [k, yrs] of Object.entries(rd.skills_with_years)) {
      const isInferredYr = inferredClaims.some(c => c.includes(k.toLowerCase()));
      addCandSkill(k, yrs, 'context/resume-data.json', ownerVerified && !isInferredYr);
    }
  }
  if (br?.candidate_profile && isObj(br.candidate_profile.skills_with_years)) {
    for (const [k, yrs] of Object.entries(br.candidate_profile.skills_with_years)) {
      addCandSkill(k, yrs, 'context/brief.json (candidate_profile)', ownerVerified);
    }
  }
  if (Array.isArray(br?.core_stack)) {
    for (const s of br.core_stack) {
      addCandSkill(s, null, 'context/brief.json (core_stack)', ownerVerified);
    }
  }

  // Forbidden / explicitly unverified skills
  const forbiddenSkills = new Set(
    (Array.isArray(br?.forbidden_unverified_claims) ? br.forbidden_unverified_claims : [])
      .map(s => normalizeSkillName(s).toLowerCase())
      .filter(Boolean),
  );

  // Work history & total non-overlapping experience
  const workHistory = Array.isArray(rd?.work_history) ? rd.work_history : [];
  const consistency = workHistory.length > 0 ? checkWorkHistoryConsistency(workHistory, { nowIso }) : null;
  const totalYears = consistency
    ? consistency.total_experience_years
    : (typeof br?.candidate_profile?.experience_years === 'number' ? br.candidate_profile.experience_years : null);
  const experienceSource = consistency
    ? 'context/resume-data.json (work_history)'
    : (typeof br?.candidate_profile?.experience_years === 'number' ? 'context/brief.json (candidate_profile)' : null);
  const experienceVerified = Boolean(ownerVerified && consistency && consistency.ok);

  const headline = String(rd?.headline || br?.headline || '').trim();
  const seniority = br?.candidate_profile?.seniority || detectSeniorityFromText(headline) || detectSeniorityFromText(workHistory.map(r => r.title).join(' ')) || null;
  const seniorityVerified = Boolean(ownerVerified && (br?.candidate_profile?.seniority_verified || detectSeniorityFromText(headline)));

  const candidateRoleFamilies = detectRoleFamilies([headline, ...workHistory.map(r => r.title)].join('\n'));

  // Location & work preferences (strictly honoring remote_ok vs remote_only!)
  const remoteOnly = Boolean(pr?.remote_only ?? br?.constraints?.remote_only ?? false);
  const remoteOk = pr?.remote_ok !== undefined
    ? Boolean(pr.remote_ok)
    : (br?.constraints?.remote_ok !== undefined ? Boolean(br.constraints.remote_ok) : (remoteOnly || br?.constraints?.work_mode === 'remote'));
  const workMode = pr?.work_mode || br?.constraints?.work_mode || (remoteOnly ? 'remote' : null);

  const locationsSet = new Set();
  const addLoc = (val) => {
    const clean = String(val || '').trim();
    if (clean) locationsSet.add(clean);
  };
  for (const loc of (pr?.locations || br?.constraints?.locations || rd?.work_preferences?.preferred_locations || [])) {
    addLoc(loc);
  }
  if (rd?.city) addLoc(rd.city);
  if (rd?.country) addLoc(rd.country);
  if (rd?.city_autocomplete) addLoc(rd.city_autocomplete);

  const relocationOpen = Boolean(pr?.relocation_open ?? rd?.work_preferences?.relocation_open ?? false);

  // Salary floor
  const floorCurrency = normalizeCurrencyCode(pr?.currency || br?.rate_floor?.currency) || 'USD';
  const minBudget = Number.isFinite(Number(pr?.min_budget ?? br?.rate_floor?.min_budget))
    ? Number(pr?.min_budget ?? br?.rate_floor?.min_budget)
    : null;
  const minHourly = Number.isFinite(Number(pr?.min_hourly ?? br?.rate_floor?.min_hourly))
    ? Number(pr?.min_hourly ?? br?.rate_floor?.min_hourly)
    : null;

  // Languages
  const langCodes = new Set();
  if (Array.isArray(rd?.languages)) {
    for (const l of rd.languages) {
      const code = normalizeLanguageCode(typeof l === 'string' ? l : l?.language);
      if (code) langCodes.add(code);
    }
  }
  for (const l of (pr?.languages || br?.constraints?.languages || [])) {
    const code = normalizeLanguageCode(l);
    if (code) langCodes.add(code);
  }

  // Blacklist
  const blacklist = [...new Set(
    (pr?.blacklist || br?.constraints?.blacklist || []).map(b => String(b || '').trim().toLowerCase()).filter(Boolean),
  )];

  return {
    owner_verified: ownerVerified,
    has_resume_data: Boolean(rd),
    has_brief: Boolean(br),
    headline,
    skills: skillsMap,
    forbidden_skills: forbiddenSkills,
    work_history: workHistory,
    total_years: totalYears,
    experience_source: experienceSource,
    experience_verified: experienceVerified,
    seniority,
    seniority_verified: seniorityVerified,
    role_families: candidateRoleFamilies,
    remote_only: remoteOnly,
    remote_ok: remoteOk,
    work_mode: workMode,
    locations: [...locationsSet],
    relocation_open: relocationOpen,
    rate_floor: {
      currency: floorCurrency,
      min_budget: minBudget,
      min_hourly: minHourly,
    },
    languages: [...langCodes],
    blacklist,
  };
}

export function loadCandidateMatchContext(root, { brief = null, resumeData = null, home = os.homedir() } = {}) {
  const resolvedRoot = path.resolve(root);
  let loadedRd = resumeData;
  if (!loadedRd) {
    const rdPath = path.join(resolvedRoot, 'context', 'resume-data.json');
    if (fs.existsSync(rdPath)) {
      try {
        refuseSymlink(rdPath, resolvedRoot, home);
        const parsed = JSON.parse(readFileBoundedSync(rdPath, 2 * 1024 * 1024, 'resume-data.json').toString('utf8'));
        if (isObj(parsed)) loadedRd = parsed;
      } catch { /* ignore invalid json */ }
    }
  }

  let loadedBrief = brief;
  if (!loadedBrief) {
    const briefPath = path.join(resolvedRoot, 'context', 'brief.json');
    if (fs.existsSync(briefPath)) {
      try {
        refuseSymlink(briefPath, resolvedRoot, home);
        const parsed = JSON.parse(readFileBoundedSync(briefPath, 64 * 1024, 'brief.json').toString('utf8'));
        if (isObj(parsed)) loadedBrief = parsed;
      } catch { /* ignore */ }
    }
  }

  return buildCandidateMatchProfile({ resumeData: loadedRd, brief: loadedBrief });
}

// ---------------- 5. Relevant Experience Calculator ----------------

function computeRelevantExperienceYears(candidate, jobReqs, nowIso) {
  if (!Array.isArray(candidate.work_history) || candidate.work_history.length === 0) {
    return {
      relevant_years: null,
      relevant_roles_count: 0,
      basis: candidate.total_years !== null
        ? 'No dated work_history available; only aggregate experience_years from brief.json exists (cannot verify role relevance).'
        : 'No dated work_history in candidate profile.',
    };
  }

  const reqSkills = [...jobReqs.required_skills, ...jobReqs.preferred_skills];
  const jobFams = new Set(jobReqs.role_families);
  const relevantRoles = [];

  for (const role of candidate.work_history) {
    const roleBlob = `${role.title || ''} ${(role.bullets || []).join(' ')}`;
    const roleFams = detectRoleFamilies(role.title || '');
    const famOverlap = roleFams.some(f => jobFams.has(f) || (f === 'fullstack' && (jobFams.has('backend') || jobFams.has('frontend'))) || ((f === 'backend' || f === 'frontend') && jobFams.has('fullstack')));
    let skillHits = 0;
    for (const sk of reqSkills) {
      if (findSkillMentionInText(roleBlob, sk)) skillHits++;
    }
    if (famOverlap || skillHits >= 1 || (jobFams.size === 0 && reqSkills.length === 0)) {
      relevantRoles.push(role);
    }
  }

  if (relevantRoles.length === 0) {
    return {
      relevant_years: 0,
      relevant_roles_count: 0,
      basis: `0 of ${candidate.work_history.length} dated role(s) matched the target role family or required skills.`,
    };
  }

  const merged = checkWorkHistoryConsistency(relevantRoles, { nowIso });
  return {
    relevant_years: merged.total_experience_years,
    relevant_roles_count: relevantRoles.length,
    basis: `Computed from ${relevantRoles.length} relevant dated role(s) in work_history (overlapping dates merged).`,
  };
}

// ---------------- 6. Core Deterministic Matching Engine (`matchCandidateToJob`) ----------------

export function matchCandidateToJob(candidateInput, job = {}, { nowIso = new Date().toISOString() } = {}) {
  const candidate = candidateInput && candidateInput.skills instanceof Map
    ? candidateInput
    : buildCandidateMatchProfile({
        resumeData: candidateInput?.resumeData || candidateInput?.resume_data || null,
        brief: candidateInput?.brief || (candidateInput?.core_stack ? candidateInput : null),
        preferences: candidateInput?.preferences || null,
        nowIso,
      });

  const reqs = extractJobRequirements(job);
  const matchedRequirements = [];
  const missingRequiredSkills = [];
  const missingPreferredSkills = [];
  const missingOther = [];
  const mandatoryFailures = [];
  const dealBreakers = [];
  const unknownOrUnverified = [];

  let confidencePoints = 0;
  const maxConfidencePoints = 100;

  if (candidate.owner_verified) confidencePoints += 20;
  else {
    unknownOrUnverified.push({
      category: 'candidate_verification',
      detail: 'Candidate resume data is not yet marked owner_verified: true.',
      reason: 'Extracted or brief-only facts require human confirmation before form submission.',
    });
  }

  // --- Blacklist check ---
  const companyHay = `${reqs.company || ''} ${job.url || ''} ${reqs.title}`.toLowerCase();
  const matchedBlacklist = candidate.blacklist.find(b => b && companyHay.includes(b)) || null;
  if (matchedBlacklist) {
    const db = {
      code: 'blacklisted_employer',
      severity: 'mandatory',
      message: `Job matches blacklisted employer/domain "${matchedBlacklist}".`,
      evidence: reqs.company || job.url || reqs.title,
    };
    dealBreakers.push(db);
    mandatoryFailures.push(db);
  }

  // --- Dimension 1: Skills (Required: 40 pts, Preferred: 10 pts) ---
  const matchedRequired = [];
  const matchedPreferred = [];
  const forbiddenRequired = [];

  for (const reqSkill of reqs.required_skills) {
    const key = reqSkill.toLowerCase();
    if (candidate.forbidden_skills.has(key)) {
      forbiddenRequired.push(reqSkill);
      missingRequiredSkills.push(reqSkill);
      const mf = {
        code: 'forbidden_unverified_skill',
        severity: 'mandatory',
        message: `Job requires "${reqSkill}", which is explicitly marked as an unverified/forbidden skill on candidate profile.`,
        evidence: `Job required skill "${reqSkill}" vs candidate forbidden_unverified_claims`,
      };
      mandatoryFailures.push(mf);
      dealBreakers.push(mf);
      continue;
    }
    const candEntry = candidate.skills.get(key);
    if (candEntry) {
      matchedRequired.push(reqSkill);
      matchedRequirements.push({
        category: 'required_skill',
        item: reqSkill,
        evidence: `${candEntry.source}${candEntry.years !== null ? ` (${candEntry.years} yrs${candEntry.verified ? ', verified' : ', unverified/inferred'})` : ''}`,
        verified: candEntry.verified,
      });
    } else {
      missingRequiredSkills.push(reqSkill);
    }
  }

  for (const prefSkill of reqs.preferred_skills) {
    const key = prefSkill.toLowerCase();
    const candEntry = candidate.skills.get(key);
    if (candEntry && !candidate.forbidden_skills.has(key)) {
      matchedPreferred.push(prefSkill);
      matchedRequirements.push({
        category: 'preferred_skill',
        item: prefSkill,
        evidence: candEntry.source,
        verified: candEntry.verified,
      });
    } else {
      missingPreferredSkills.push(prefSkill);
    }
  }

  // Also check explicit forbidden skills mentioned in JD even if outside the catalog
  const jdBlob = `${reqs.title}\n${job.description || job.snippet || ''}`;
  for (const fKey of candidate.forbidden_skills) {
    const hit = findSkillMentionInText(jdBlob, fKey);
    if (hit && !forbiddenRequired.some(x => x.toLowerCase() === hit.canonical.toLowerCase())) {
      forbiddenRequired.push(hit.canonical);
      if (!missingRequiredSkills.includes(hit.canonical)) missingRequiredSkills.push(hit.canonical);
      const mf = {
        code: 'forbidden_unverified_skill',
        severity: 'mandatory',
        message: `Job references forbidden/unverified skill "${hit.canonical}".`,
        evidence: `Matched "${hit.matched_term}" in JD vs candidate forbidden_unverified_claims`,
      };
      mandatoryFailures.push(mf);
      dealBreakers.push(mf);
    }
  }

  let requiredSkillScore = 22; // Neutral when JD lists zero detectable required skills
  if (reqs.required_skills.length > 0) {
    confidencePoints += 25;
    requiredSkillScore = Math.round((matchedRequired.length / reqs.required_skills.length) * 40);
  } else {
    unknownOrUnverified.push({
      category: 'skills',
      detail: 'Job description does not list clear required technical skills.',
      reason: 'Neutral skill score applied; inspect full JD manually.',
    });
  }

  let preferredSkillScore = 5; // Neutral when no preferred skills stated
  if (reqs.preferred_skills.length > 0) {
    preferredSkillScore = Math.round((matchedPreferred.length / reqs.preferred_skills.length) * 10);
  }
  const skillScore = requiredSkillScore + preferredSkillScore;

  // --- Dimension 2: Relevant Experience & Seniority (20 pts) ---
  const relExp = computeRelevantExperienceYears(candidate, reqs, nowIso);
  let expScore = 10; // Neutral baseline
  let expStatus = 'unknown';

  if (reqs.min_years !== null) {
    confidencePoints += 15;
    const effectiveYears = relExp.relevant_years !== null ? relExp.relevant_years : candidate.total_years;
    const isRelevantDirect = relExp.relevant_years !== null;
    if (effectiveYears === null) {
      expStatus = 'candidate_experience_unknown';
      expScore = 8;
      unknownOrUnverified.push({
        category: 'experience',
        detail: `Job requires ${reqs.min_years}+ years (${reqs.years_evidence}), but candidate experience years are unavailable.`,
        reason: 'Add dated work_history to context/resume-data.json.',
      });
    } else {
      const gap = reqs.min_years - effectiveYears;
      const verifiedTag = candidate.experience_verified ? 'verified' : 'inferred/unverified';
      if (!candidate.experience_verified) {
        unknownOrUnverified.push({
          category: 'experience',
          detail: `Candidate ${isRelevantDirect ? 'relevant' : 'total'} experience (${effectiveYears} yrs) is ${verifiedTag}.`,
          reason: relExp.basis,
        });
      }
      if (gap <= 0) {
        expStatus = 'meets_requirement';
        expScore = 15;
        matchedRequirements.push({
          category: 'experience',
          item: `${reqs.min_years}+ years required (${effectiveYears} yrs ${isRelevantDirect ? 'relevant' : 'total'}, ${verifiedTag})`,
          evidence: relExp.basis,
          verified: candidate.experience_verified,
        });
      } else if (gap <= 1.5) {
        expStatus = 'close_to_requirement';
        expScore = 10;
        missingOther.push(`Experience slightly below target: ${effectiveYears} yrs ${isRelevantDirect ? 'relevant' : 'total'} vs ${reqs.min_years}+ yrs requested (${verifiedTag})`);
      } else {
        expStatus = 'below_requirement';
        expScore = 2;
        missingOther.push(`Insufficient relevant experience: ${effectiveYears} yrs vs ${reqs.min_years}+ yrs required (${verifiedTag})`);
        if (gap >= 2.5) {
          const mf = {
            code: 'experience_gap_mandatory',
            severity: 'mandatory',
            message: `Relevant experience (${effectiveYears} yrs, ${verifiedTag}) is significantly below required ${reqs.min_years}+ years.`,
            evidence: `${reqs.years_evidence} vs ${relExp.basis}`,
          };
          mandatoryFailures.push(mf);
          dealBreakers.push(mf);
        }
      }
    }
  } else {
    expScore = 10;
  }

  // Seniority & role compatibility (up to 5 pts within the 20-pt experience dimension)
  let roleCompatible = true;
  if (reqs.role_families.length > 0 && candidate.role_families.length > 0) {
    const overlap = reqs.role_families.some(jf =>
      candidate.role_families.includes(jf)
      || (jf === 'fullstack' && (candidate.role_families.includes('backend') || candidate.role_families.includes('frontend')))
      || ((jf === 'backend' || jf === 'frontend') && candidate.role_families.includes('fullstack')),
    );
    roleCompatible = overlap;
    if (overlap) expScore += 3;
    else {
      expScore = Math.max(0, expScore - 4);
      missingOther.push(`Role family mismatch: job targets ${reqs.role_families.join('/')} while candidate background is ${candidate.role_families.join('/')}`);
    }
  } else {
    expScore += 2;
  }

  if (reqs.seniority && candidate.seniority) {
    confidencePoints += 5;
    const diff = Math.abs((SENIORITY_RANK[reqs.seniority] || 0) - (SENIORITY_RANK[candidate.seniority] || 0));
    if (diff === 0) {
      expScore += 2;
      matchedRequirements.push({
        category: 'seniority',
        item: `Seniority alignment: ${reqs.seniority}`,
        evidence: candidate.seniority_verified ? 'verified candidate title/headline' : 'inferred candidate seniority (requires confirmation)',
        verified: candidate.seniority_verified,
      });
    } else if (diff === 1) {
      expScore += 1;
    } else if (diff >= 2) {
      expScore = Math.max(0, expScore - 3);
      missingOther.push(`Seniority gap: job is "${reqs.seniority}" vs candidate "${candidate.seniority}" (${candidate.seniority_verified ? 'verified' : 'inferred'})`);
    }
  }
  expScore = Math.max(0, Math.min(20, expScore));

  // --- Dimension 3: Location & Work Arrangement (15 pts) ---
  let locationScore = 8; // Neutral when unknown
  let locationStatus = 'unknown';

  const candLocationsLower = candidate.locations.map(l => l.toLowerCase());
  const nonRemoteCandLocations = candLocationsLower.filter(l => l !== 'remote');
  const jobLocationsLower = reqs.locations.map(l => l.toLowerCase());
  const locationMatchesCandidate = jobLocationsLower.some(jl =>
    nonRemoteCandLocations.some(cl => jl.includes(cl) || cl.includes(jl)),
  );

  if (reqs.work_mode === 'remote') {
    confidencePoints += 15;
    if (candidate.remote_ok || candidate.remote_only) {
      // Check geo restriction (e.g., "US only" when candidate is in Cairo, Egypt)
      if (reqs.geo_restriction && nonRemoteCandLocations.length > 0) {
        const geoLower = reqs.geo_restriction.toLowerCase();
        const geoOk = nonRemoteCandLocations.some(cl => geoLower.includes(cl))
          || (/\b(?:emea|global|worldwide|anywhere)\b/i.test(geoLower));
        if (!geoOk) {
          locationStatus = 'geo_restricted_mismatch';
          locationScore = 2;
          const mf = {
            code: 'location_geo_restriction',
            severity: 'mandatory',
            message: `Remote role has geographic restriction ("${reqs.geo_restriction}") that does not match candidate locations (${candidate.locations.join(', ')}).`,
            evidence: reqs.geo_restriction,
          };
          mandatoryFailures.push(mf);
          dealBreakers.push(mf);
        } else {
          locationStatus = 'remote_compatible';
          locationScore = 15;
          matchedRequirements.push({
            category: 'location',
            item: 'Remote work arrangement compatible',
            evidence: `Job is remote (${reqs.geo_restriction}); candidate remote_ok=${candidate.remote_ok}`,
            verified: true,
          });
        }
      } else {
        locationStatus = 'remote_compatible';
        locationScore = 15;
        matchedRequirements.push({
          category: 'location',
          item: 'Remote work arrangement compatible',
          evidence: `Job is remote; candidate remote_ok=${candidate.remote_ok}, remote_only=${candidate.remote_only}`,
          verified: true,
        });
      }
    } else {
      locationStatus = 'remote_not_preferred';
      locationScore = 5;
      missingOther.push('Job is remote while candidate preferences set remote_ok: false.');
    }
  } else if (reqs.work_mode === 'hybrid' || reqs.work_mode === 'onsite') {
    confidencePoints += 15;
    if (candidate.remote_only) {
      locationStatus = 'work_mode_mismatch';
      locationScore = 0;
      const mf = {
        code: 'work_mode_mismatch',
        severity: 'mandatory',
        message: `Job requires "${reqs.work_mode}" attendance, but candidate preferences require remote_only: true.`,
        evidence: `Job work_mode="${reqs.work_mode}" vs candidate remote_only=true`,
      };
      mandatoryFailures.push(mf);
      dealBreakers.push(mf);
    } else if (locationMatchesCandidate) {
      locationStatus = `${reqs.work_mode}_location_match`;
      locationScore = 15;
      matchedRequirements.push({
        category: 'location',
        item: `${reqs.work_mode} location matches candidate preferences (${reqs.locations.join(', ')})`,
        evidence: `Candidate locations include ${candidate.locations.join(', ')} (remote_ok: ${candidate.remote_ok} does not exclude local ${reqs.work_mode} roles)`,
        verified: true,
      });
    } else if (reqs.locations.length === 0) {
      locationStatus = `${reqs.work_mode}_location_unknown`;
      locationScore = 7;
      unknownOrUnverified.push({
        category: 'location',
        detail: `Job is "${reqs.work_mode}" but specifies no city/country.`,
        reason: 'Verify office location before applying.',
      });
    } else if (candidate.relocation_open) {
      locationStatus = `${reqs.work_mode}_relocation_possible`;
      locationScore = 10;
      unknownOrUnverified.push({
        category: 'location',
        detail: `Job is ${reqs.work_mode} in ${reqs.locations.join(', ')} (outside current locations, relocation_open=true).`,
        reason: 'Confirm relocation willingness for this city.',
      });
    } else {
      locationStatus = 'location_mismatch';
      locationScore = 2;
      const mf = {
        code: 'location_mismatch',
        severity: 'mandatory',
        message: `Job requires ${reqs.work_mode} presence in "${reqs.locations.join(', ')}", which does not match candidate locations (${candidate.locations.join(', ') || 'unspecified'}).`,
        evidence: `Job locations: ${reqs.locations.join(', ')}`,
      };
      mandatoryFailures.push(mf);
      dealBreakers.push(mf);
    }
  } else {
    unknownOrUnverified.push({
      category: 'location',
      detail: 'Job work arrangement (remote/hybrid/onsite) is not explicitly specified.',
      reason: 'Neutral score applied; verify arrangement on listing.',
    });
  }

  // --- Dimension 4: Salary & Currency (10 pts) ---
  let salaryScore = 5; // Neutral when job salary is missing
  let salaryStatus = 'unknown';

  if (reqs.salary) {
    confidencePoints += 15;
    const jobSal = reqs.salary;
    const floorCur = candidate.rate_floor.currency;
    const candFloor = jobSal.period === 'hour'
      ? candidate.rate_floor.min_hourly
      : candidate.rate_floor.min_budget;

    if (candFloor === null) {
      salaryStatus = 'stated_no_candidate_floor';
      salaryScore = 8;
      matchedRequirements.push({
        category: 'salary',
        item: `Explicit compensation stated: ${jobSal.raw} (${jobSal.currency}${jobSal.period !== 'unknown' ? `/${jobSal.period}` : ''})`,
        evidence: jobSal.source,
        verified: true,
      });
    } else if (jobSal.currency !== floorCur) {
      salaryStatus = 'currency_mismatch_unverified';
      salaryScore = 5;
      unknownOrUnverified.push({
        category: 'salary',
        detail: `Job salary is in ${jobSal.currency} (${jobSal.raw}) while candidate floor is in ${floorCur} (${candFloor}).`,
        reason: 'No live FX conversion invented; compare currencies manually.',
      });
    } else {
      // Compare compatible period (normalize annual vs monthly ONLY when both periods are explicit and unambiguous)
      let comparableJobMax = jobSal.max;
      let comparableFloor = candFloor;
      let periodComparable = true;
      if (jobSal.period === 'year' && candFloor < 20000) {
        // Candidate floor is monthly (e.g., 2500/mo -> 30,000/yr)
        comparableFloor = candFloor * 12;
      } else if (jobSal.period === 'month' && candFloor >= 25000) {
        // Candidate floor is annual
        comparableJobMax = jobSal.max * 12;
      } else if (jobSal.period === 'hour' && candidate.rate_floor.min_hourly === null) {
        periodComparable = false;
      }

      if (!periodComparable) {
        salaryStatus = 'period_unverified';
        salaryScore = 5;
        unknownOrUnverified.push({
          category: 'salary',
          detail: `Job salary is hourly (${jobSal.raw}) with no candidate min_hourly configured.`,
          reason: 'Set min_hourly in context/preferences.yaml for deterministic comparison.',
        });
      } else if (comparableJobMax >= comparableFloor) {
        salaryStatus = 'meets_floor';
        salaryScore = 10;
        matchedRequirements.push({
          category: 'salary',
          item: `Compensation meets floor: ${jobSal.raw} >= ${floorCur} ${candFloor}`,
          evidence: `${jobSal.source} (${jobSal.currency})`,
          verified: true,
        });
      } else {
        salaryStatus = 'below_floor';
        salaryScore = 0;
        const db = {
          code: 'salary_below_floor',
          severity: 'mandatory',
          message: `Stated compensation (${jobSal.raw}) is below candidate floor (${floorCur} ${candFloor}).`,
          evidence: `Job max ${jobSal.max} ${jobSal.currency} vs floor ${candFloor} ${floorCur}`,
        };
        mandatoryFailures.push(db);
        dealBreakers.push(db);
      }
    }
  } else {
    unknownOrUnverified.push({
      category: 'salary',
      detail: 'No explicit salary or compensation range found in job metadata or description.',
      reason: 'Missing salary is treated as unknown, not as incompatible.',
    });
  }

  // --- Dimension 5: Languages (5 pts) ---
  let langScore = 3; // Neutral when no language requirements specified
  let langStatus = 'not_specified';
  const matchedLangs = [];
  const missingMandLangs = [];
  const missingPrefLangs = [];

  if (reqs.mandatory_languages.length > 0 || reqs.preferred_languages.length > 0) {
    confidencePoints += 5;
    for (const code of reqs.mandatory_languages) {
      if (candidate.languages.includes(code)) {
        matchedLangs.push(languageNameFromCode(code));
        matchedRequirements.push({
          category: 'language',
          item: `Mandatory language matched: ${languageNameFromCode(code)}`,
          evidence: 'Candidate languages profile',
          verified: candidate.owner_verified,
        });
      } else if (candidate.languages.length === 0) {
        unknownOrUnverified.push({
          category: 'language',
          detail: `Job requires ${languageNameFromCode(code)}, but candidate languages are not listed.`,
          reason: 'Add languages to context/resume-data.json or context/preferences.yaml.',
        });
      } else {
        missingMandLangs.push(languageNameFromCode(code));
        missingOther.push(`Missing mandatory language: ${languageNameFromCode(code)}`);
        const mf = {
          code: 'missing_mandatory_language',
          severity: 'mandatory',
          message: `Job requires mandatory language "${languageNameFromCode(code)}", not listed in candidate profile (${candidate.languages.map(languageNameFromCode).join(', ')}).`,
          evidence: `Mandatory language requirement: ${languageNameFromCode(code)}`,
        };
        mandatoryFailures.push(mf);
        dealBreakers.push(mf);
      }
    }
    for (const code of reqs.preferred_languages) {
      if (candidate.languages.includes(code)) {
        matchedLangs.push(languageNameFromCode(code));
      } else {
        missingPrefLangs.push(languageNameFromCode(code));
      }
    }
    if (missingMandLangs.length > 0) {
      langStatus = 'missing_mandatory';
      langScore = 0;
    } else if (matchedLangs.length > 0) {
      langStatus = 'matched';
      langScore = 5;
    } else {
      langStatus = 'unknown';
      langScore = 3;
    }
  }

  // --- Freshness & Prompt-Injection Adjustments ---
  let freshnessAdj = 0;
  if (job.posted_at) {
    const ts = Date.parse(job.posted_at);
    const nowMs = Date.parse(nowIso) || Date.now();
    if (Number.isFinite(ts)) {
      const ageDays = (nowMs - ts) / (1000 * 60 * 60 * 24);
      if (ageDays > 45) {
        freshnessAdj = -15;
        dealBreakers.push({
          code: 'stale_listing',
          severity: 'warning',
          message: `Job posting is ${Math.floor(ageDays)} days old (>45 days; elevated ghost-job risk).`,
          evidence: `posted_at=${job.posted_at}`,
        });
      }
    }
  }
  const injectionPenalty = (Array.isArray(job.injection_flags) ? job.injection_flags.length : 0) * 25;
  if (injectionPenalty > 0) {
    dealBreakers.push({
      code: 'prompt_injection_detected',
      severity: 'mandatory',
      message: `Listing contains untrusted prompt-injection pattern(s): ${job.injection_flags.join(', ')}.`,
      evidence: job.injection_flags.join(', '),
    });
  }

  // Combine deterministic dimension totals
  const rawTotal = skillScore + expScore + locationScore + salaryScore + langScore + freshnessAdj - injectionPenalty;
  // Note: We apply a bounded mandatory penalty while preserving visibility of mandatory_failures even when score is high
  const mandatoryPenalty = mandatoryFailures.length > 0 ? Math.min(20, mandatoryFailures.length * 10) : 0;
  const finalScore = Math.max(0, Math.min(100, Math.round(rawTotal - mandatoryPenalty)));
  const score10 = Math.round((finalScore / 10) * 10) / 10;

  const confidence = Math.max(10, Math.min(maxConfidencePoints, confidencePoints));
  const confidenceLevel = confidence >= 75 ? 'high' : (confidence >= 45 ? 'medium' : 'low');

  const hasMandatoryFailure = mandatoryFailures.length > 0;
  let recommendation = 'weak_match';
  if (hasMandatoryFailure) {
    recommendation = 'reject_dealbreaker';
  } else if (finalScore >= 75) {
    recommendation = 'strong_match';
  } else if (finalScore >= 55) {
    recommendation = 'conditional_match';
  }

  // Build concise, traceable human-readable explanation
  const explanationParts = [];
  if (reqs.required_skills.length > 0) {
    explanationParts.push(`Required skills: ${matchedRequired.length}/${reqs.required_skills.length} matched${matchedRequired.length ? ` (${matchedRequired.join(', ')})` : ''}${missingRequiredSkills.length ? `; missing: ${missingRequiredSkills.join(', ')}` : ''}.`);
  }
  if (reqs.preferred_skills.length > 0) {
    explanationParts.push(`Preferred skills: ${matchedPreferred.length}/${reqs.preferred_skills.length} matched${missingPreferredSkills.length ? ` (missing: ${missingPreferredSkills.join(', ')})` : ''}.`);
  }
  if (reqs.min_years !== null) {
    const effY = relExp.relevant_years !== null ? relExp.relevant_years : candidate.total_years;
    explanationParts.push(`Experience: ${effY !== null ? `${effY} yrs (${candidate.experience_verified ? 'verified' : 'inferred/unverified'})` : 'unknown'} vs ${reqs.min_years}+ yrs required.`);
  }
  if (locationStatus !== 'unknown') {
    explanationParts.push(`Work mode/location: ${locationStatus.replace(/_/g, ' ')}.`);
  }
  if (salaryStatus !== 'unknown') {
    explanationParts.push(`Salary: ${salaryStatus.replace(/_/g, ' ')}${reqs.salary ? ` (${reqs.salary.raw})` : ''}.`);
  }
  if (hasMandatoryFailure) {
    explanationParts.push(`MANDATORY FAILURE(S): ${mandatoryFailures.map(m => m.message).join(' | ')}`);
  }
  if (unknownOrUnverified.length > 0) {
    explanationParts.push(`Unknown/unverified: ${unknownOrUnverified.map(u => u.category).join(', ')}.`);
  }

  return {
    score: finalScore,
    score_10: score10,
    confidence,
    confidence_level: confidenceLevel,
    recommendation,
    has_mandatory_failure: hasMandatoryFailure,
    matched_requirements: matchedRequirements,
    missing_requirements: {
      required_skills: missingRequiredSkills,
      preferred_skills: missingPreferredSkills,
      other: missingOther,
    },
    mandatory_failures: mandatoryFailures,
    deal_breakers: dealBreakers,
    unknown_or_unverified: unknownOrUnverified,
    dimensions: {
      skills: {
        score: skillScore,
        max: 50,
        required_score: requiredSkillScore,
        preferred_score: preferredSkillScore,
        matched_required: matchedRequired,
        missing_required: missingRequiredSkills,
        matched_preferred: matchedPreferred,
        missing_preferred: missingPreferredSkills,
        forbidden_required: forbiddenRequired,
      },
      experience: {
        score: expScore,
        max: 20,
        status: expStatus,
        relevant_years: relExp.relevant_years,
        total_years: candidate.total_years,
        experience_verified: candidate.experience_verified,
        required_min_years: reqs.min_years,
        candidate_seniority: candidate.seniority,
        candidate_seniority_verified: candidate.seniority_verified,
        job_seniority: reqs.seniority,
        role_compatible: roleCompatible,
      },
      location: {
        score: locationScore,
        max: 15,
        status: locationStatus,
        job_work_mode: reqs.work_mode,
        job_locations: reqs.locations,
        job_geo_restriction: reqs.geo_restriction,
        candidate_work_mode: candidate.work_mode,
        candidate_remote_ok: candidate.remote_ok,
        candidate_remote_only: candidate.remote_only,
      },
      salary: {
        score: salaryScore,
        max: 10,
        status: salaryStatus,
        job_salary: reqs.salary,
        candidate_floor: candidate.rate_floor,
      },
      languages: {
        score: langScore,
        max: 5,
        status: langStatus,
        matched: matchedLangs,
        missing_mandatory: missingMandLangs,
        missing_preferred: missingPrefLangs,
      },
    },
    explanation: explanationParts.join(' '),
    privacy_safe: true,
  };
}

// ---------------- 7. Scoped CLI Runner (`veycraft match <jd-file-or-json> [--json]`) ----------------

export function runJobMatchCli(root, rawArgs = [], { home = os.homedir(), cwd = process.cwd() } = {}) {
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  let json = false;
  let help = false;
  let titleOverride = null;
  let companyOverride = null;
  let locationOverride = null;
  let salaryOverride = null;
  const positionals = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') json = true;
    else if (a === '--help' || a === '-h') help = true;
    else if (a === '--title') { titleOverride = args[++i]; if (!titleOverride) throw new Error('Option --title requires a value.'); }
    else if (a === '--company') { companyOverride = args[++i]; if (!companyOverride) throw new Error('Option --company requires a value.'); }
    else if (a === '--location') { locationOverride = args[++i]; if (!locationOverride) throw new Error('Option --location requires a value.'); }
    else if (a === '--salary') { salaryOverride = args[++i]; if (!salaryOverride) throw new Error('Option --salary requires a value.'); }
    else if (a.startsWith('-')) throw new Error(`Unknown option for \`veycraft match\`: "${a}".`);
    else positionals.push(a);
  }

  if (help || positionals.length === 0) {
    return {
      json,
      exitCode: help ? 0 : 1,
      data: { ok: help, usage: 'veycraft match <jd.txt|jd.md|job.json> [--title <t>] [--company <c>] [--location <l>] [--salary <s>] [--json]' },
      lines: [
        'Veycraft Structured Candidate-to-Job Matching CLI (Zero-Dependency · Local-First):',
        '  veycraft match <jd.txt|jd.md|job.json> [--title <t>] [--company <c>] [--location <l>] [--salary <s>] [--json]',
        'Evaluates a job description against context/resume-data.json and context/brief.json with deterministic scores, provenance, and mandatory deal-breaker visibility.',
      ],
    };
  }

  const resolvedRoot = path.resolve(root);
  const target = positionals[0];
  const absTarget = path.isAbsolute(target) ? path.resolve(target) : path.resolve(cwd, target);
  if (!isWithinDir(absTarget, resolvedRoot)) {
    throw new Error(`Refusing JD file outside workspace boundary: ${target}`);
  }
  refuseSymlink(absTarget, resolvedRoot, home);
  if (!fs.existsSync(absTarget)) {
    throw new Error(`JD file not found: ${absTarget}`);
  }

  const rawContent = readFileBoundedSync(absTarget, 512 * 1024, 'JD file').toString('utf8');
  let jobObj;
  if (absTarget.toLowerCase().endsWith('.json')) {
    jobObj = JSON.parse(rawContent);
  } else {
    const firstLine = rawContent.split(/\r?\n/).map(l => l.replace(/^#+\s*/, '').trim()).find(Boolean) || '';
    jobObj = {
      title: titleOverride || firstLine.slice(0, 110),
      company: companyOverride || null,
      location: locationOverride || null,
      salary: salaryOverride || null,
      description: rawContent,
    };
  }
  if (titleOverride) jobObj.title = titleOverride;
  if (companyOverride) jobObj.company = companyOverride;
  if (locationOverride) jobObj.location = locationOverride;
  if (salaryOverride) jobObj.salary = salaryOverride;

  const candidate = loadCandidateMatchContext(resolvedRoot, { home });
  const result = matchCandidateToJob(candidate, jobObj);
  const data = {
    ok: true,
    source: path.relative(resolvedRoot, absTarget).replace(/\\/g, '/'),
    job: {
      title: jobObj.title || '',
      company: jobObj.company || null,
    },
    ...result,
  };

  const lines = [
    `Match Score: ${result.score}/100 (${result.score_10}/10) | Confidence: ${result.confidence}% (${result.confidence_level}) | Recommendation: ${result.recommendation}`,
    `Explanation: ${result.explanation}`,
    ...(result.mandatory_failures.length ? [`Mandatory Failures (${result.mandatory_failures.length}):`, ...result.mandatory_failures.map(m => `  - [${m.code}] ${m.message}`)] : []),
    ...(result.unknown_or_unverified.length ? [`Unknown / Unverified (${result.unknown_or_unverified.length}):`, ...result.unknown_or_unverified.map(u => `  - [${u.category}] ${u.detail}`)] : []),
  ];
  return { json, exitCode: 0, data, lines };
}
