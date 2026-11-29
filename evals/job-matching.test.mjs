import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

const {
  normalizeSkillName,
  findSkillMentionInText,
  parseExplicitSalary,
  extractJobRequirements,
  buildCandidateMatchProfile,
  matchCandidateToJob,
} = await import(pathToFileURL(path.join(BIN_DIR, 'job-matching.mjs')).href);

const {
  scanPublicFeeds,
  compileCandidateBrief,
} = await import(pathToFileURL(path.join(BIN_DIR, 'fast-ops.mjs')).href);

function makeVerifiedCandidate(overrides = {}) {
  const resumeData = {
    owner_verified: true,
    verified_at: '2026-11-29T00:00:00Z',
    source: 'context/cv.md',
    first_name: 'Nadia',
    last_name: 'Mansour',
    headline: 'Senior Backend Node.js & TypeScript Engineer',
    email: 'private-nadia@example.invalid',
    phone_country_code: '+20',
    phone_national: '100 555 0144',
    city: 'Cairo',
    country: 'Egypt',
    city_autocomplete: 'Cairo, Egypt',
    linkedin_url: 'https://linkedin.com/in/nadia-mansour',
    github_url: 'https://github.com/nadia-mansour',
    portfolio_url: 'https://nadiamansour.dev',
    work_history: [
      {
        employer: 'Nile Cloud Systems',
        title: 'Senior Backend Engineer',
        start_date: '2022-01',
        end_date: null,
        current: true,
        bullets: [
          'Built TypeScript and Node.js payment APIs backed by PostgreSQL and Redis.',
          'Automated CI/CD pipelines with Docker and GitHub Actions.',
        ],
      },
      {
        employer: 'Delta Fintech',
        title: 'Backend Software Engineer',
        start_date: '2020-01',
        end_date: '2021-12',
        current: false,
        bullets: [
          'Developed Node.js and Express microservices using PostgreSQL.',
        ],
      },
      {
        employer: 'Retail Operations Co',
        title: 'Operations Coordinator',
        start_date: '2016-01',
        end_date: '2019-12',
        current: false,
        bullets: [
          'Managed warehouse inventory schedules and vendor deliveries.',
        ],
      },
    ],
    education: [
      { institution: 'Cairo University', degree: 'B.Sc.', field_of_study: 'Computer Science', start_date: '2012', end_date: '2016' },
    ],
    skills_with_years: {
      'Node.js': 6,
      TypeScript: 5,
      PostgreSQL: 5,
      Redis: 4,
      Docker: 4,
      Express: 5,
      'CI/CD': 4,
    },
    languages: [
      { language: 'Arabic', proficiency: 'Native' },
      { language: 'English', proficiency: 'Fluent' },
    ],
    fact_provenance: {
      verified_facts: [{ claim: 'Node.js (6 years)', source: 'context/cv.md', verified_at: '2026-11-29T00:00:00Z' }],
      user_confirmed_facts: [],
      inferred_info: [],
      missing_info: [],
      proposed_improvements: [],
    },
    ...(overrides.resumeData || {}),
  };

  const brief = {
    schema_version: 1,
    headline: resumeData.headline,
    core_stack: ['TypeScript', 'Node.js', 'PostgreSQL', 'Redis', 'Docker'],
    rate_floor: { currency: 'USD', min_budget: 3500, min_hourly: 40 },
    constraints: {
      remote_only: false,
      remote_ok: true,
      locations: ['Cairo', 'Remote', 'Dubai'],
      languages: ['en', 'ar'],
      blacklist: ['ToxicAgency'],
    },
    forbidden_unverified_claims: ['Kubernetes', 'Solidity'],
    ...(overrides.brief || {}),
  };

  return buildCandidateMatchProfile({
    resumeData,
    brief,
    preferences: overrides.preferences || null,
    nowIso: '2026-11-29T00:00:00Z',
  });
}

test('1. Exact skill matches, aliases, and strict substring false-positive prevention (Go vs Google, Java vs JavaScript, Git vs GitHub, SQL vs NoSQL)', () => {
  // Canonicalization & aliases
  assert.equal(normalizeSkillName('postgres'), 'PostgreSQL');
  assert.equal(normalizeSkillName('nodejs'), 'Node.js');
  assert.equal(normalizeSkillName('reactjs'), 'React');
  assert.equal(normalizeSkillName('nextjs'), 'Next.js');
  assert.equal(normalizeSkillName('k8s'), 'Kubernetes');
  assert.equal(normalizeSkillName('golang'), 'Go');
  assert.equal(normalizeSkillName('TS'), 'TypeScript');

  // Substring false-positive prevention
  assert.equal(findSkillMentionInText('We partner with Google Cloud and go to market quickly, going global.', 'Go'), null);
  assert.ok(findSkillMentionInText('Backend services written in Go, PostgreSQL, and Docker.', 'Go'));
  assert.ok(findSkillMentionInText('Strong Golang experience required.', 'Go'));

  assert.equal(findSkillMentionInText('Build modern JavaScript applications with React.', 'Java'), null);
  assert.ok(findSkillMentionInText('Enterprise Java and Spring Boot backend.', 'Java'));

  assert.equal(findSkillMentionInText('Share your GitHub profile and digital portfolio.', 'Git'), null);
  assert.ok(findSkillMentionInText('Daily version control with Git and CI/CD.', 'Git'));

  assert.equal(findSkillMentionInText('Experience with NoSQL and PostgreSQL databases.', 'SQL'), null);
  assert.ok(findSkillMentionInText('Write complex SQL queries and optimize indexes.', 'SQL'));

  // Alias matching in full job match
  const cand = makeVerifiedCandidate();
  const res = matchCandidateToJob(cand, {
    title: 'Senior Backend Engineer',
    description: 'Requirements:\n- Strong NodeJS, TS, and Postgres skills.\n- Experience with Docker and GitHub Actions.\n',
    work_mode: 'remote',
    salary: '$5,000/month',
  }, { nowIso: '2026-11-29T00:00:00Z' });
  assert.ok(res.dimensions.skills.matched_required.includes('Node.js'));
  assert.ok(res.dimensions.skills.matched_required.includes('TypeScript'));
  assert.ok(res.dimensions.skills.matched_required.includes('PostgreSQL'));
  assert.ok(res.dimensions.skills.matched_required.includes('Docker'));
  assert.ok(res.dimensions.skills.matched_required.includes('CI/CD'));
  assert.equal(res.missing_requirements.required_skills.length, 0);
});

test('2. Separates required skills from preferred skills and tracks missing required vs missing preferred independently', () => {
  const cand = makeVerifiedCandidate();
  const jd = [
    'Senior Backend Engineer',
    'Requirements:',
    '- Proficient in Node.js, TypeScript, PostgreSQL, and GraphQL.',
    'Nice to have:',
    '- Experience with Kafka and Terraform is a plus.',
  ].join('\n');

  const reqs = extractJobRequirements({ title: 'Senior Backend Engineer', description: jd });
  assert.ok(reqs.required_skills.includes('Node.js'));
  assert.ok(reqs.required_skills.includes('GraphQL'));
  assert.equal(reqs.required_skills.includes('Kafka'), false);
  assert.ok(reqs.preferred_skills.includes('Kafka'));
  assert.ok(reqs.preferred_skills.includes('Terraform'));

  const res = matchCandidateToJob(cand, { title: 'Senior Backend Engineer', description: jd, work_mode: 'remote' }, { nowIso: '2026-11-29T00:00:00Z' });
  assert.deepEqual(res.missing_requirements.required_skills, ['GraphQL']);
  assert.ok(res.missing_requirements.preferred_skills.includes('Kafka'));
  assert.ok(res.missing_requirements.preferred_skills.includes('Terraform'));
  assert.equal(res.missing_requirements.required_skills.includes('Kafka'), false);
});

test('3. Evaluates RELEVANT experience (not just total years), seniority compatibility, and never presents inferred experience as verified', () => {
  // Candidate has 4 yrs unrelated Operations Coordinator (2016-2019) + 6.9 yrs Backend (2020-2026) = 10.9 total yrs, ~6.9 relevant yrs
  const verifiedCand = makeVerifiedCandidate();
  const resRelevant = matchCandidateToJob(verifiedCand, {
    title: 'Senior Backend Engineer',
    description: 'Requirements:\n- 5+ years of backend Node.js and PostgreSQL experience.',
    work_mode: 'remote',
  }, { nowIso: '2026-11-29T00:00:00Z' });
  assert.ok(resRelevant.dimensions.experience.total_years > 10);
  assert.ok(resRelevant.dimensions.experience.relevant_years >= 6.5 && resRelevant.dimensions.experience.relevant_years < 8, 'Relevant years must exclude unrelated 2016-2019 operations role');
  assert.equal(resRelevant.dimensions.experience.experience_verified, true);
  assert.equal(resRelevant.dimensions.experience.status, 'meets_requirement');

  // Unverified candidate (owner_verified: false) MUST NEVER be presented as verified experience
  const unverifiedCand = makeVerifiedCandidate({
    resumeData: { owner_verified: false, verified_at: null },
  });
  const resUnverified = matchCandidateToJob(unverifiedCand, {
    title: 'Senior Backend Engineer',
    description: 'Requirements:\n- 5+ years of Node.js experience.',
    work_mode: 'remote',
  }, { nowIso: '2026-11-29T00:00:00Z' });
  assert.equal(resUnverified.dimensions.experience.experience_verified, false);
  assert.ok(resUnverified.unknown_or_unverified.some(u => u.category === 'experience' && /inferred\/unverified/i.test(u.detail)));
  assert.ok(resUnverified.unknown_or_unverified.some(u => u.category === 'candidate_verification'));
  assert.ok(resUnverified.confidence < resRelevant.confidence);
});

test('4. Location & work arrangement respect remote_ok: true (NOT remote-only) and configured locations', () => {
  // Candidate has remote_ok: true, remote_only: false, locations: ['Cairo', 'Remote', 'Dubai']
  const flexCand = makeVerifiedCandidate();

  const remoteJob = matchCandidateToJob(flexCand, {
    title: 'Senior Backend Engineer',
    required_skills: ['Node.js', 'TypeScript'],
    work_mode: 'remote',
  }, { nowIso: '2026-11-29T00:00:00Z' });
  assert.equal(remoteJob.dimensions.location.status, 'remote_compatible');
  assert.equal(remoteJob.dimensions.location.score, 15);

  const cairoHybridJob = matchCandidateToJob(flexCand, {
    title: 'Senior Backend Engineer',
    required_skills: ['Node.js', 'TypeScript'],
    work_mode: 'hybrid',
    location: 'Cairo, Egypt',
  }, { nowIso: '2026-11-29T00:00:00Z' });
  assert.equal(cairoHybridJob.dimensions.location.status, 'hybrid_location_match');
  assert.equal(cairoHybridJob.dimensions.location.score, 15);
  assert.equal(cairoHybridJob.has_mandatory_failure, false);

  const berlinOnsiteJob = matchCandidateToJob(flexCand, {
    title: 'Senior Backend Engineer',
    required_skills: ['Node.js', 'TypeScript'],
    work_mode: 'onsite',
    location: 'Berlin, Germany',
  }, { nowIso: '2026-11-29T00:00:00Z' });
  assert.equal(berlinOnsiteJob.dimensions.location.status, 'location_mismatch');
  assert.ok(berlinOnsiteJob.mandatory_failures.some(m => m.code === 'location_mismatch'));

  const usOnlyRemote = matchCandidateToJob(flexCand, {
    title: 'Senior Backend Engineer',
    required_skills: ['Node.js', 'TypeScript'],
    work_mode: 'remote',
    description: '100% remote, US only residents.',
  }, { nowIso: '2026-11-29T00:00:00Z' });
  assert.equal(usOnlyRemote.dimensions.location.status, 'geo_restricted_mismatch');
  assert.ok(usOnlyRemote.mandatory_failures.some(m => m.code === 'location_geo_restriction'));

  // Candidate with remote_only: true rejects hybrid Cairo job
  const remoteOnlyCand = makeVerifiedCandidate({
    brief: { constraints: { remote_only: true, remote_ok: true, locations: ['Remote'], languages: ['en'], blacklist: [] } },
  });
  const rejectedHybrid = matchCandidateToJob(remoteOnlyCand, {
    title: 'Senior Backend Engineer',
    required_skills: ['Node.js'],
    work_mode: 'hybrid',
    location: 'Cairo, Egypt',
  }, { nowIso: '2026-11-29T00:00:00Z' });
  assert.equal(rejectedHybrid.dimensions.location.status, 'work_mode_mismatch');
  assert.ok(rejectedHybrid.mandatory_failures.some(m => m.code === 'work_mode_mismatch'));
});

test('5. Salary parsing captures explicit ranges/currencies, rejects arbitrary JD numbers, and treats missing salary as unknown', () => {
  // Arbitrary numbers in prose MUST NEVER be parsed as salary
  for (const nonSalary of [
    'We serve 2,000,000 users across 40 countries with 99.99% uptime.',
    '5+ years of experience in a team of 15 engineers. ISO 27001 certified. 30 days PTO.',
    'Series B startup that raised $25M in funding and processes $4.2M daily volume.',
  ]) {
    assert.equal(parseExplicitSalary(nonSalary), null, `Must reject arbitrary number as salary: ${nonSalary}`);
  }

  // Explicit salaries parsed with currency and period preserved
  const usdAnnual = parseExplicitSalary('Compensation: $120,000 - $150,000/year plus equity.');
  assert.equal(usdAnnual?.min, 120000);
  assert.equal(usdAnnual?.max, 150000);
  assert.equal(usdAnnual?.currency, 'USD');
  assert.equal(usdAnnual?.period, 'year');

  const eurAnnual = parseExplicitSalary('Salary range: 75k - 90k EUR annually.');
  assert.equal(eurAnnual?.min, 75000);
  assert.equal(eurAnnual?.max, 90000);
  assert.equal(eurAnnual?.currency, 'EUR');
  assert.equal(eurAnnual?.period, 'year');

  const usdHourly = parseExplicitSalary('Rate: $65/hr');
  assert.equal(usdHourly?.min, 65);
  assert.equal(usdHourly?.currency, 'USD');
  assert.equal(usdHourly?.period, 'hour');

  const cand = makeVerifiedCandidate();
  // Missing salary -> unknown (NOT incompatible!)
  const missingSal = matchCandidateToJob(cand, {
    title: 'Senior Backend Engineer',
    description: 'Serving 2,000,000 users with Node.js and PostgreSQL. 5+ years experience.',
    work_mode: 'remote',
  }, { nowIso: '2026-11-29T00:00:00Z' });
  assert.equal(missingSal.dimensions.salary.status, 'unknown');
  assert.equal(missingSal.has_mandatory_failure, false);
  assert.ok(missingSal.unknown_or_unverified.some(u => u.category === 'salary'));

  // Currency mismatch -> currency_mismatch_unverified (no fake FX!)
  const eurJob = matchCandidateToJob(cand, {
    title: 'Senior Backend Engineer',
    required_skills: ['Node.js', 'TypeScript'],
    work_mode: 'remote',
    salary: '€75,000 - €90,000/year',
  }, { nowIso: '2026-11-29T00:00:00Z' });
  assert.equal(eurJob.dimensions.salary.status, 'currency_mismatch_unverified');
  assert.ok(eurJob.unknown_or_unverified.some(u => u.category === 'salary' && /EUR.*USD/i.test(u.detail)));

  // Below floor in same currency -> mandatory deal-breaker
  const lowSal = matchCandidateToJob(cand, {
    title: 'Senior Backend Engineer',
    required_skills: ['Node.js', 'TypeScript'],
    work_mode: 'remote',
    salary: '$1,500/month',
  }, { nowIso: '2026-11-29T00:00:00Z' });
  assert.equal(lowSal.dimensions.salary.status, 'below_floor');
  assert.ok(lowSal.mandatory_failures.some(m => m.code === 'salary_below_floor'));
});

test('6. Mandatory requirement failure stays visible even when skill overlap is high, and output is deterministic & PII-free', () => {
  const cand = makeVerifiedCandidate();
  const job = {
    title: 'Senior Backend Node.js Engineer',
    company: 'BerlinTech GmbH',
    work_mode: 'remote',
    salary: '$5,500/month',
    description: [
      'Requirements:',
      '- Strong Node.js, TypeScript, PostgreSQL, Redis, Docker, and CI/CD.',
      '- Fluent German required (C1 level mandatory).',
    ].join('\n'),
  };

  const run1 = matchCandidateToJob(cand, job, { nowIso: '2026-11-29T00:00:00Z' });
  const run2 = matchCandidateToJob(cand, job, { nowIso: '2026-11-29T00:00:00Z' });

  // Strict determinism
  assert.deepEqual(run1, run2);

  // High skill match (6/6) yet mandatory German failure remains prominently visible!
  assert.equal(run1.dimensions.skills.matched_required.length, 6);
  assert.equal(run1.has_mandatory_failure, true);
  assert.equal(run1.recommendation, 'reject_dealbreaker');
  assert.ok(run1.mandatory_failures.some(m => m.code === 'missing_mandatory_language' && /German/i.test(m.message)));
  assert.match(run1.explanation, /MANDATORY FAILURE.*German/i);

  // Zero private PII leaked in match report
  const serialized = JSON.stringify(run1);
  assert.equal(serialized.includes('private-nadia@example.invalid'), false);
  assert.equal(serialized.includes('100 555 0144'), false);
  assert.equal(serialized.includes('Nadia'), false);
  assert.equal(run1.privacy_safe, true);
});

test('7. Integrated job discovery (`scanPublicFeeds`) and CLI (`veycraft match`) use structured matching while preserving backward compatibility', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p12-int-'));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'veycraft-p12-home-'));
  try {
    fs.mkdirSync(path.join(ws, 'context'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'tracker'), { recursive: true });

    const cand = makeVerifiedCandidate();
    // Write real resume-data.json + preferences.yaml + cv.md + brief.json
    fs.writeFileSync(path.join(ws, 'context', 'cv.md'), '# Senior Backend Node.js Engineer\nSkills: TypeScript, Node.js, PostgreSQL, Redis, Docker\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'context', 'preferences.yaml'), 'work_mode: hybrid\nremote_ok: true\nlocations: ["Cairo", "Remote"]\ncurrency: USD\nmin_budget: 3500\nlanguages: ["en", "ar"]\n', 'utf8');
    fs.writeFileSync(
      path.join(ws, 'context', 'resume-data.json'),
      JSON.stringify({
        owner_verified: true,
        verified_at: '2026-11-29T00:00:00Z',
        source: 'context/cv.md',
        first_name: 'Nadia',
        last_name: 'Mansour',
        headline: 'Senior Backend Node.js Engineer',
        email: 'private-nadia@example.invalid',
        phone_country_code: '+20',
        phone_national: '100 555 0144',
        city: 'Cairo',
        country: 'Egypt',
        city_autocomplete: 'Cairo, Egypt',
        linkedin_url: 'https://linkedin.com/in/nadia-mansour',
        github_url: 'https://github.com/nadia-mansour',
        portfolio_url: 'https://nadiamansour.dev',
        work_history: cand.work_history,
        education: [{ institution: 'Cairo University', degree: 'B.Sc.', field_of_study: 'Computer Science' }],
        skills_with_years: { 'Node.js': 6, TypeScript: 5, PostgreSQL: 5, Redis: 4, Docker: 4 },
        languages: [{ language: 'English', proficiency: 'Fluent' }, { language: 'Arabic', proficiency: 'Native' }],
      }, null, 2),
      'utf8',
    );
    compileCandidateBrief(ws, { refresh: true, write: true, home: fakeHome });

    const feedPath = path.join(ws, 'jobs.json');
    fs.writeFileSync(feedPath, JSON.stringify({
      jobs: [
        {
          title: 'Senior Node.js & Postgres Engineer',
          company: 'NileCloud',
          url: 'https://jobs.example/1',
          work_mode: 'remote',
          salary: '$5,000/month',
          description: 'Requirements: NodeJS, TS, Postgres, Docker. 4+ years backend experience. Nice to have: Kafka.',
        },
        {
          title: 'Senior Node.js Engineer (German Required)',
          company: 'MunichCo',
          url: 'https://jobs.example/2',
          work_mode: 'remote',
          salary: '$5,000/month',
          description: 'Requirements: Node.js, TypeScript, PostgreSQL. Fluent German required.',
        },
      ],
    }), 'utf8');

    const scanRes = await scanPublicFeeds(ws, { file: 'jobs.json', top: 5, home: fakeHome });
    assert.equal(scanRes.ok, true);
    assert.equal(scanRes.returned_count, 2);
    // Clean strong match ranks #1 ahead of mandatory-failure role #2
    assert.equal(scanRes.items[0].title, 'Senior Node.js & Postgres Engineer');
    assert.equal(scanRes.items[0].has_mandatory_failure, false);
    assert.equal(scanRes.items[0].recommendation, 'strong_match');
    assert.ok(scanRes.items[0].confidence >= 75);
    assert.ok(scanRes.items[0].matched_skills.includes('PostgreSQL'));
    assert.ok(scanRes.items[0].missing_preferred_skills.includes('Kafka'));
    assert.ok(scanRes.items[0].match_explanation);

    assert.equal(scanRes.items[1].title, 'Senior Node.js Engineer (German Required)');
    assert.equal(scanRes.items[1].has_mandatory_failure, true);
    assert.equal(scanRes.items[1].recommendation, 'reject_dealbreaker');

    // CLI `veycraft match` against a plain-text JD file
    const jdPath = path.join(ws, 'sample-jd.md');
    fs.writeFileSync(jdPath, '# Senior Backend Engineer\nRemote | $4,800/month\nRequirements:\n- Node.js, TypeScript, PostgreSQL\n- 5+ years of backend experience\nNice to have:\n- GraphQL\n', 'utf8');
    const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, VEYCRAFT_HOME: path.join(fakeHome, '.veycraft'), NO_COLOR: '1' };
    const cliMatch = spawnSync(process.execPath, [CLI_PATH, 'match', 'sample-jd.md', '--json'], { cwd: ws, env, encoding: 'utf8' });
    assert.equal(cliMatch.status, 0, cliMatch.stderr);
    const parsed = JSON.parse(cliMatch.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.recommendation, 'strong_match');
    assert.ok(parsed.score >= 80);
    assert.equal(parsed.privacy_safe, true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
