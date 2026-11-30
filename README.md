# Veycraft

**Zero-dependency CLI, native MCP server, and 56 AI skills (43 core + 13 platform playbooks) for job hunting, global freelancing, and no-clone GitHub operations — inside the AI coding agent you already use.**

Cuts browser and context token usage by **85%–95%** via a local zero-token fast-path (`brief`, `feed-scan`, safe DOM distiller, single-shot batch fill) while enforcing **zero fabricated experience** and **unconditional human `APPROVE` gates**.

[![npm version](https://img.shields.io/npm/v/veycraft?color=cb3837&logo=npm)](https://www.npmjs.com/package/veycraft)
[![npm downloads](https://img.shields.io/npm/dm/veycraft?color=0969da)](https://www.npmjs.com/package/veycraft)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0_runtime_%2F_0_dev-2ea44f)](package.json)
[![CI](https://github.com/redasalem/veycraft/actions/workflows/validate-repo.yml/badge.svg)](https://github.com/redasalem/veycraft/actions/workflows/validate-repo.yml)
[![CodeQL](https://img.shields.io/badge/CodeQL-0_Open_Alerts-2ea44f)](https://github.com/redasalem/veycraft/security/code-scanning)
[![56 Skills](https://img.shields.io/badge/Skills-56_Markdown_Skills-167d60)](skills/REGISTRY.md)
[![8 MCP Tools](https://img.shields.io/badge/MCP-8_Read--Only_Tools-7c3aed)](mcp/README.md)
[![MIT License](https://img.shields.io/badge/License-MIT-2ea44f)](LICENSE)
[![Veycraft MCP server](https://glama.ai/mcp/servers/redasalem/veycraft/badges/score.svg)](https://glama.ai/mcp/servers/redasalem/veycraft)

**[Live on npm ↗](https://www.npmjs.com/package/veycraft)** · **[Interactive Demo ↗](https://redasalem.github.io/veycraft/)** · **[60-Second Quickstart](#60-second-quickstart)** · **[Workflows](#3-real-world-developer-workflows)** · **[CLI Cheat Sheet](#cli--slash-command-cheat-sheet)** · **[Config &amp; Browser](#configuration--browser-requirements)** · **[Security &amp; Limitations](#security--privacy-guarantees)** · **[Troubleshooting](#troubleshooting--contributing)** · **[العربية (RTL)](README.ar.md)**

> *(Formerly `job-hunter-os` — GitHub redirects, existing `~/.job-hunter-os` homes, and `job-hunter` / `job-hunter-os` CLI aliases remain supported.)*

![Veycraft v3.0.0 animated terminal demo: doctor health check, intent routing, and deterministic pre-submit safety gate](assets/demo.svg)

---

## 60-Second Quickstart

**Prerequisites:** **Node.js `>= 22.0.0`** (Windows, macOS, Linux · `0` runtime / `0` dev npm dependencies · built-in WebSocket for native CDP). Local Chrome, Chromium, or Edge is optional (used for PDF generation and native `127.0.0.1` CDP browser assistance); Playwright and Notion MCP are strictly optional.

```bash
# 1. Initialize workspace & link your AI coding IDE non-destructively
npx veycraft init

# 2. Run the 60-second onboarding wizard (compiles < 400-token zero-PII context/brief.json)
npx veycraft onboard

# 3. Extract your existing CV locally into structured resume-data.json (owner_verified: false until confirmed)
npx veycraft resume extract ./path/to/your-cv.pdf --write

# 4. Scan configured RSS/JSON job & freelance feeds locally at 0 LLM tokens
npx veycraft feed-scan --all
```

Practical job-application pipeline (every final submission requires explicit human approval):

```bash
npx veycraft triage list                                # Inspect deduplicated, scored openings
npx veycraft triage shortlist <triage-id>               # Shortlist a role
npx veycraft triage prepare <triage-id> --pdf           # Generate fact-grounded tailored CV package
npx veycraft triage review <triage-id> --mark-reviewed  # Confirm tailored CV before browser assist
npx veycraft assist <triage-id>                         # Fill verified fields & stop at pre-submit read-back
# Review in Chrome, then click Submit manually OR issue a one-time application-bound token:
npx veycraft cdp approve-submit --job-id <id> --company "<company>" --url "<url>" --selector "<sel>"
npx veycraft receipt capture <triage-id> --user-submitted  # Verify receipt & sync ledger/triage/UI
npx veycraft followup list                                 # Track local follow-ups (zero auto-send)
```

Launch the local Mission Control UI (`127.0.0.1`) or wire the native 8-tool MCP server into your IDE in one line:

```bash
npx veycraft ui                          # Local 127.0.0.1 UI: Overview, Triage, Pre-Submit Review, Receipts, Follow-Ups, Skills
npx veycraft sync-mcp --with-veycraft    # Safely registers Veycraft MCP with .veycraft.bak backups
```

| Zero-Token CLI Fast-Path (`brief` · `feed-scan` · `batch-fill` · `eval`) | Local Mission Control UI (`127.0.0.1` · 0 External Requests) |
|---|---|
| ![Veycraft CLI Fast-Path animated demo](https://raw.githubusercontent.com/redasalem/veycraft/main/assets/cli-fast-path.gif) | ![Veycraft Local Web UI animated dashboard demo](https://raw.githubusercontent.com/redasalem/veycraft/main/assets/ui-dashboard.gif) |

<details>
<summary>Alternative Installs (Global npm, GitHub Latest, Source Clone &amp; OS Data Paths)</summary>

```bash
# Global install from npm
npm install -g veycraft
veycraft init --global && veycraft doctor --global

# Latest main directly from GitHub
npx --yes github:redasalem/veycraft doctor

# Source install (zero build step)
git clone https://github.com/redasalem/veycraft.git && cd veycraft
node bin/cli.mjs doctor
```

Inspectable shell installers (`--dry-run` / `--uninstall`): [`scripts/install.sh`](scripts/install.sh) (macOS/Linux) and [`scripts/install.ps1`](scripts/install.ps1) (Windows PowerShell).

| Environment | Default Agent Home &amp; User Data (Preserved on Upgrade) |
|---|---|
| **Windows (PowerShell / CMD)** | `%USERPROFILE%\.veycraft` (preserves `%USERPROFILE%\.job-hunter-os`) |
| **macOS** | `~/.veycraft` (preserves `~/.job-hunter-os`) |
| **Linux** | `~/.veycraft` or `$XDG_DATA_HOME/veycraft` |
| **Custom / Local Mode** | `VEYCRAFT_HOME=/custom/path` or current folder via `veycraft init` |

</details>

---

## How It Works

Veycraft keeps deterministic I/O, deduplication, SSRF-safe feed parsing, and DOM extraction in pure Node.js so your LLM spends tokens **only on judgment, tailoring, and grounded writing**:

```mermaid
flowchart LR
    L0["Layer 0 · Zero-Token CLI<br/>veycraft brief (&lt;400 tok)<br/>veycraft feed-scan --all"] --> L1["Layer 1 · Safe DOM Distiller<br/>browser-script distill-feed / distill-form<br/>(&lt;600 tok · honeypot + CAPTCHA guard)"]
    L1 --> L2["Layer 2 · Any AI Agent<br/>Scores, tailors &amp; drafts from verified facts<br/>(0 hallucinations · True Gaps isolated)"]
    L2 --> L3["Layer 3 · Single-Shot Fill + Gate<br/>browser-script batch-fill (never submits)<br/>Live Read-Back → Human APPROVE Gate"]
```

### Token Footprint Comparison

*Measured on local repository fixtures and workspace profiles (illustrative local measurements, not an external benchmark):*

| Workflow Stage | Standard Browser-Agent Approach | Veycraft Fast-Path | Measured Reduction |
|---|---|---|---|
| **Recurring Candidate Context** | Re-reading `cv.md` + `profile.md` + `github-projects.md` (`~3,500–5,500` tokens/turn) | Cached zero-PII `context/brief.json` via `veycraft brief` (`< 400` tokens, `<= 1,550` bytes) | **~86%–92% fewer tokens** |
| **Job &amp; Freelance Feed Discovery** | Raw multi-page `browser_snapshot` trees (`~25,000–40,000` tokens/scan) | `veycraft feed-scan --all` local dedup &amp; shortlist (`~150` tokens/item + `logs/radar/YYYY-MM-DD.md`) | **~90%–95% fewer tokens** |
| **Multi-Field Form Inspection &amp; Fill** | Full accessibility tree + per-field tool loops (`~15,000–25,000` tokens/form) | `browser-script distill-form` + single-shot `batch-fill` (`~600–1,200` tokens/form, `0` submits) | **~85%–93% fewer tokens** |

<details>
<summary>Synthetic Grounded Tailoring Diff Example (from <code>evals/fixtures/candidate-profile.md</code>)</summary>

```diff
- Built backend APIs for an e-commerce and payments app using Node.js.
+ Built idempotent Node.js and TypeScript webhook processors backed by PostgreSQL and AWS SQS,
+ reducing payment webhook p95 latency by 38% across $4.2M daily settlement volume [verified: candidate-profile.md].
! Blocked claim: "Managed multi-cluster Kubernetes" (0 verified years — isolated under True Gaps)
[ATS Keyword Coverage: 71.4% -> 92.8% (heuristic comparison, not an ATS guarantee)]
[Status: dry_run: true · Awaiting explicit job-specific human APPROVE]
```

</details>

---

## 3 Real-World Developer Workflows

### 1. Job Hunting, Truthful Tailoring, Guided Fill &amp; Receipt Tracking
- **Commands:** `veycraft resume extract` · `veycraft match` · `veycraft feed-scan --all` · `veycraft triage` · `veycraft assist` · `veycraft cdp approve-submit` · `veycraft receipt` · `veycraft followup` *(plus slash workflows `/quick-tailor`, `/tailor-cv`, `/apply-url <url>`, `/daily-run`)*
- **End-to-End Local Pipeline:**
  1. **Resume Ingestion:** `veycraft resume extract <cv.pdf|docx|md|txt|html> --write` parses local CVs into schema-validated `context/resume-data.json` (`owner_verified: false` until you explicitly confirm) and `< 400`-token zero-PII `context/brief.json` without modifying your original CV.
  2. **Structured Matching &amp; Triage:** `veycraft match` and `veycraft feed-scan --all` score jobs deterministically (separating required vs. preferred skills, avoiding substring false positives, and isolating missing gaps) and deduplicate across feeds in `veycraft triage` (`list`, `shortlist`, `reject`, `reset`).
  3. **Job-Specific CV Preparation &amp; Review:** `veycraft triage prepare <id> [--pdf]` generates a fact-grounded per-job package (`resume.md`, `resume.html`, optional `resume.pdf`, `change-report.md`, `missing-info-checklist.md`) requiring explicit user review (`veycraft triage review <id> --mark-reviewed`) before browser filling.
  4. **Guided Browser Form-Fill &amp; Pre-Submit Review:** `veycraft assist <id>` verifies page/job identity, fills supported fields strictly from verified facts, attaches the reviewed job-specific CV, leaves unknown questions and password/honeypot fields untouched, runs live DOM read-back verification, and **always stops before final submission**.
  5. **Explicit Per-Application Human Approval &amp; Receipt Sync:** Autopilot is out of scope. Final submission always requires fresh, one-time human approval bound to the exact job and live form SHA-256 (`veycraft cdp approve-submit` -> `veycraft cdp click <sel> --approval-token <token>`, or manual click in Chrome). Afterward, `veycraft receipt capture <id> --user-submitted` observes confirmation evidence (`submitted_confirmed`, `submitted_unconfirmed`, `submission_failed`, `submission_uncertain`), syncs `logs/applications-log.json`, triage, and Mission Control, and `veycraft followup` tracks local follow-up state without ever inventing dates or sending external messages.
- **ATS Scope &amp; Account-Portal Boundary:** Supported boards &amp; public ATS forms (`LinkedIn`, `Greenhouse`, `Lever`, `Ashby`, `SmartRecruiters`, `Wellfound`, `Wuzzuf`, etc.) automate non-submitting form preparation ahead of explicit human approval. Per-employer account portals (`Workday`, `Taleo`) are intentionally set to `max_per_platform: 0` in [`config/guardrails.yaml`](config/guardrails.yaml) to protect candidate accounts and hand off via a ready-to-upload local package.

### 2. Global Freelancing via Real Browser
- **Commands:** `/freelance-service` ([Skill 55](skills/55-freelance-profile-and-service-publisher.md)) · `/freelance-bid` ([Skill 56](skills/56-freelance-offer-radar-and-batch-bidder.md))
- Works across **Upwork, Fiverr, Freelancer, Malt, Mostaql, Khamsat**, or any custom marketplace URL: drafts SEO service packages + cover images grounded in `context/cv.md` &amp; `context/github-projects.md`, filters open projects by stack/budget/client quality, drafts concise IP-safe bids, logs to gitignored `tracker/freelance-proposals.md`, and gates publishing/bidding behind **`APPROVE PUBLISH`** or **`APPROVE <numbers>`**.

### 3. No-Clone GitHub Repo Operations
- **Commands:** `/github-remote` ([Skill 54](skills/54-github-cli-remote-manager.md)) · `/github-audit` ([Skill 11](skills/11-portfolio-and-github-auditor.md))
- Inspects trees, updates files via REST Contents API, executes atomic multi-file commits via Git Data API, updates repo topics/metadata/visibility, manages PRs/Issues/Actions via `gh` CLI without slow local clones, and extracts code-verified projects into `context/github-projects.md`.

*Also included (all standalone — never forces `/setup`):* **`/demo`** (15s sandbox) · **`/profile-update`** · **`/linkedin-growth`** · **`/build-portfolio`** · **`/portfolio-design`** · **`/weekly-report`** — see [`docs/SKILL_CATALOG.md`](docs/SKILL_CATALOG.md) and [`docs/chat-commands.md`](docs/chat-commands.md).

---

## CLI &amp; Slash-Command Cheat Sheet

Full catalogs: **[56-Skill Catalog](docs/SKILL_CATALOG.md)** · **[Chat &amp; Slash Commands](docs/chat-commands.md)** · **[Native MCP Guide](mcp/README.md)**

| Command | What It Does |
|---|---|
| `veycraft init [--global] [--ide <auto\|all\|name>]` | Non-destructively scaffolds workspace (`~/.veycraft` or local) and links detected IDE skills/rules/MCP |
| `veycraft onboard [--non-interactive \| --stdin]` | 60-second setup wizard creating verified `context/` files + `< 400`-token `context/brief.json` |
| `veycraft resume <extract\|validate> <file> [--write] [--json]` | Local PDF/DOCX/MD/TXT/HTML structured resume extraction (`owner_verified: false` until confirmed) &amp; schema validation |
| `veycraft match <jd.txt\|jd.md\|job.json> [--json]` | Deterministic candidate-to-job matching with required/preferred skills, deal-breakers, and provenance |
| `veycraft feed-scan --all [--json]` | Scans configured RSS/Atom/JSON feeds (`max 4` concurrent, SSRF-safe) → `logs/radar/YYYY-MM-DD.md` + triage store |
| `veycraft triage <list\|show\|shortlist\|reject\|reset\|prepare\|package\|review>` | Unified job deduplication, persistent decisions, tailored CV preparation packages &amp; explicit user review |
| `veycraft assist <triage-id> [--port 9222] [--set "<k>=<v>"] [--review-only]` | Guided non-submitting browser form-fill from verified facts, live DOM read-back &amp; pre-submit review (never submits) |
| `veycraft cdp <status\|login\|close\|open\|snapshot\|eval\|click\|fill\|fill-many\|wait\|upload\|approve-submit>` | Native `127.0.0.1` zero-dependency Chrome CDP engine with mandatory per-application `approve-submit` gate |
| `veycraft receipt <capture\|status\|recover> <id> [--user-submitted] [--json]` | Read-only post-submit receipt capture, strict outcome classification, 4-way lifecycle sync &amp; crash recovery |
| `veycraft followup <list\|update> [id] [--status <st>] [--date YYYY-MM-DD]` | Local follow-up tracking (respects user-configured `follow_up_days`; never invents dates or auto-sends) |
| `veycraft brief [--refresh] [--ensure-baseline-pdf] [--json]` | Compiles/reads cached zero-PII brief (`mtimeMs + sha256`), caches baseline PDF CV &amp; CV strategy thresholds |
| `veycraft browser-script distill-feed\|distill-form\|batch-fill` | Emits zero-interpolation DOM extraction or non-submitting batch-fill JS payloads |
| `veycraft ui [--port <n>] [--no-open]` | Launches local `127.0.0.1` Mission Control UI (Overview, Triage, Pre-Submit Review, Receipts, Follow-Ups, Skills) |
| `veycraft mcp [--global]` | Starts zero-dependency `stdio` MCP server (`8` read-only offline tools + `veycraft://` resources) |
| `veycraft doctor [--global] [--strict] [--json]` | Verifies Node runtime, provenance, 56 skills, 5 gates, PII pre-commit hook &amp; MCP configs |
| `veycraft eval [--baseline \| --journeys]` | Runs deterministic `20/20` eval assertions and the synthetic task-journey test matrix |
| `veycraft route` / `audit` / `verify` / `pre-submit` | Routes natural-language intents, audits CVs offline, verifies outputs, and enforces caps/anti-slop |

<details>
<summary>Advanced CLI Commands (Career Run State Machine, Atomic Ledger, Notion Sync &amp; Maintenance)</summary>

| Command | Purpose |
|---|---|
| `veycraft career summary\|analytics\|dashboard\|next [--json]` | Funnel summary, `MIN_N = 5` deterministic analytics, offline Kanban HTML, and prioritized next actions |
| `veycraft career run-start\|run-triage\|run-enqueue\|prepare\|run-checkpoint\|run-resume\|run-finish` | Deterministic daily-run state machine, Tier A/B/C triage, two-stage approval queue, and session checkpoints |
| `veycraft career record\|reserve\|confirm-submit\|transition\|skip\|cv-register` | Lock-protected (`logs/.ledger.lock`), schema-validated atomic ledger &amp; CV version mutations |
| `veycraft career sync <preview\|status\|verify-schema\|approve\|mark-in-flight\|apply-receipt\|reconcile>` | Fail-closed, one-way local-to-Notion sync planner (`--plan-hash` + 24h TTL; zero external writes from CLI) |
| `veycraft sync-mcp [--with-veycraft] [--dry-run]` / `status` / `proof` / `bundle` / `backup` / `update` | Sync MCP configs (with `.veycraft.bak` backups), inspect caps, regenerate proof cards, export web-chat prompt, or SSH-verified update |

*(Legacy aliases `job-hunter` and `job-hunter-os` map to `bin/cli.mjs`. Place `--global` before `career` for scoped subcommands, e.g., `veycraft --global career sync status`.)*

</details>

---

## Works With Every AI Coding Agent

**Claude Code** · **Gemini CLI** · **OpenAI Codex CLI** · **Cursor** · **Windsurf** · **GitHub Copilot / VS Code** · **Antigravity** · **MCP Hosts** *(plus Devin Desktop, Cline, Roo Code, OpenCode, AWS Kiro, JetBrains Junie, Zed, Goose, and Aider — [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md))*

```bash
# Machine-readable JSON discovery (zero file mutations, zero network)
veycraft --version --json && veycraft doctor --json && veycraft route "scan freelance bids" --json
```

<details>
<summary>Target a Specific AI Tool (<code>--ide</code> Flags &amp; Raw MCP Config)</summary>

```bash
veycraft init --global --ide codex       # ~/.codex/AGENTS.md + config.toml + ~/.agents/skills
veycraft init --global --ide claude      # ~/.claude/commands + ~/.claude/skills + ~/.claude.json
veycraft init --global --ide gemini      # ~/.gemini/GEMINI.md + settings.json + ~/.gemini/skills
veycraft init --global --ide copilot     # ~/.copilot/copilot-instructions.md + mcp-config.json
veycraft init --global --ide cursor      # ~/.cursor/rules/job-hunter.mdc + ~/.cursor/mcp.json
veycraft init --global --ide windsurf    # ~/.windsurf/rules/ + workflows + mcp_config.json
veycraft init --global --ide antigravity # ~/.gemini/antigravity/global_workflows + mcp_config.json
```

Manual `mcpServers` entry:
```json
{ "mcpServers": { "veycraft": { "command": "npx", "args": ["-y", "veycraft", "mcp"] } } }
```

</details>

---

## Configuration &amp; Browser Requirements

- **Safety Guardrails ([`config/guardrails.yaml`](config/guardrails.yaml)):** Ships with `dry_run: true`, `approval_mode: approve_before_submit`, daily/warm-up caps, active-hours checks, and `max_per_platform: 0` for `Workday`/`Taleo`. Only switch `dry_run: false` after inspecting your prepared workspace and verifying all candidate facts.
- **Private Candidate Context (`context/` — gitignored &amp; excluded from npm):**
  - `context/resume-data.json`: Generated by `veycraft resume extract --write` with `owner_verified: false` until you confirm dates, titles, and skills.
  - `context/form-answers.yaml`: Reusable screening, work-authorization, and salary answers; requires explicit `owner_verified: true` before `veycraft assist` will populate sensitive legal/salary fields.
  - `context/preferences.yaml`: Target roles, work modes, currency/salary floor, and optional `follow_up_days` rule (suggested follow-up dates are never invented when omitted).
  - `context/brief.json`: Auto-compiled `< 400`-token zero-PII summary (`veycraft brief`).
- **Browser &amp; Native CDP (`127.0.0.1`):** Uses any local Chrome, Chromium, or Edge binary with an isolated canonical profile at `workspace/.chrome-profile/`. Sign in once privately via `veycraft cdp login` (opens a new tab without closing existing tabs), migrate legacy `browser-profile/` directories via `veycraft cdp migrate-profile`, and audit readiness safely with read-only `veycraft doctor` (add `--fix` only when you want auto-remediation).

---

## Security &amp; Privacy Guarantees

Veycraft separates **deterministic CLI enforcement** from **agent workflow guardrails** ([`docs/execution-safety.md`](docs/execution-safety.md) · [`SECURITY.md`](SECURITY.md)):

- **0 / 0 npm dependencies:** Pure Node.js standard library (`dependencies: {}`, `devDependencies: {}`) — zero supply-chain bloat, zero hosted backend, zero external API keys required.
- **127.0.0.1-only local Mission Control UI:** Loopback-bound offline dashboard with strict CSP, `Host`/`Origin`/`Sec-Fetch-Site` validation, local-only triage &amp; follow-up state updates, and zero external requests or auto-submissions.
- **Zero-PII 8-tool MCP server:** Strictly offline read-only `stdio` contract (`veycraft_doctor`, `veycraft_route`, `veycraft_audit`, `veycraft_verify`, `veycraft_pre_submit`, `veycraft_career_summary`, `veycraft_career_next`, `veycraft_get_skill`) + allowlisted `veycraft://` resources.
- **SSRF DNS-pinning (SEC-01) &amp; hardened parsers (SEC-03/SEC-04):** Every `feed-scan` fetch and redirect hop validates resolved IPs against private/loopback/link-local/CGNAT ranges with bounded `maxBytes` caps; ZIP/DOCX parsing and workspace paths fail closed.
- **Prompt-injection &amp; honeypot defense:** External JDs and freelance listings are stripped of BiDi/invisible Unicode and quarantined as `UNTRUSTED_EXTERNAL_DATA`; hidden honeypot inputs are segregated and left strictly blank.
- **Strict Git &amp; tarball privacy isolation:** `context/*` (except `*.example`), `logs/`, `logs/radar/`, `tracker/`, `*.pdf`, `browser-profile/`, `workspace/.chrome-profile/`, and `.env` are gitignored, blocked by `.git/hooks/pre-commit`, and excluded from npm tarballs (`npm run pack:check`).
- **Unconditional human `APPROVE` gates (Zero Autopilot):** `dry_run: true` by default; Autopilot automatic submission is permanently removed; `assist` and `batch-fill` never invoke `.submit()` or click Submit/Publish; every live submission requires fresh, one-time, application-bound human approval (`authorizePreparedApplication` or `veycraft cdp approve-submit` -> `veycraft submit <id> --approval-token <token>` or manual final click in Chrome). Only switch `dry_run: false` in `config/guardrails.yaml` after inspecting your prepared PDF, consolidated review, and verified facts; until then, preparation and read-back succeed while final Submit blocks cleanly (`blocked_by: dry_run`).

### Known Limitations & Residual Risks
- **Local Single-Attempt Submission vs. External ATS Delivery:** Veycraft enforces **local** single-attempt execution and duplicate prevention (exclusive `.submit.lock`, atomic one-time `approval_token` consumption in `submit-approvals.json`, durable `submission-attempt.json`, and `do_not_retry: true` on uncertain/unconfirmed states). Over HTTP/browser form POSTs, no client can guarantee server-side exactly-once delivery on an external ATS if a WebSocket disconnects, a redirect lacks confirmation evidence, or a server drops mid-response; ambiguous outcomes classify conservatively as `submitted_unconfirmed` or `submission_uncertain` (with `veycraft submit recover <id>` and automatic retry blocked) rather than assuming external idempotency.
- **Verified Mock ATS vs. Unverified External Providers:** End-to-end headless Chrome tests verify the full pipeline against controlled local `127.0.0.1` mock ATS applications (PDF generation/upload, form fill/read-back, post-approval DOM tamper protection, delayed async confirmation, HTTP `200` rejection/non-confirmation, unconfirmed `303` redirects, and CAPTCHA/MFA/login-wall/cross-origin iframe halts). Behavior against live external ATS providers (custom client-side SPAs, external CAPTCHA/bot vendors, email-only confirmations, and `Workday`/`Taleo` which stay blocked at `max_per_platform: 0`) is not exercised by automated live submission tests and falls back safely to `manual_handoff`, `submitted_unconfirmed`, or `submission_uncertain`.
- **Cross-origin / email-only receipts:** Post-submit receipt verification inspects the live rendered page via CDP; confirmations rendered exclusively inside cross-origin iframes or sent solely via email without an on-page confirmation conservatively classify as `submitted_unconfirmed` or `submission_uncertain` until confirmed by the user.
- **Windows File Permission / ACL Residual Risk:** Private logs, attempt journals, approvals, receipts, and session metadata use POSIX `mode: 0o600` on Linux/macOS. On Windows NTFS, Node.js `0o600` does not set restrictive per-file NTFS ACLs (`icacls`), so multi-user Windows host isolation relies on the Windows user-profile boundary, `.gitignore`, pre-commit hooks, and `pack:check` exclusions rather than per-file NTFS ACL hardening.
- **Strictly local follow-ups:** `veycraft followup` and Mission Control track local status and notes only — there is no background notification daemon and zero automatic email/message sending.
- **Enterprise account portals (`Workday` / `Taleo`):** Intentionally capped at `max_per_platform: 0` (`manual_handoff`) in `config/guardrails.yaml` to avoid brittle account-creation flows and protect candidate accounts.
- **Scanned PDFs:** Image-only PDF resumes are detected and blocked from silent empty ingestion; convert via local OCR or provide a text-based PDF, DOCX, or Markdown CV.

![Veycraft Reproducible Proof Card](assets/proof-card.svg)

---

## Troubleshooting &amp; Contributing

| Issue | Resolution |
|---|---|
| **Submit click blocked (`dry_run` or `approval_required`)** | Intentional safety gate. Inspect the live DOM read-back, confirm `dry_run: false` in `config/guardrails.yaml` when ready, and issue a fresh one-time token via `veycraft cdp approve-submit` (or click Submit directly in Chrome). |
| **Chrome profile locked or CDP port busy** | Run `veycraft cdp close` or `veycraft unlock` (refuses active PIDs); `veycraft cdp` also auto-selects a free loopback port if `9222` is occupied. |
| **Login wall or expired ATS session** | Run `veycraft cdp login` to open a non-destructive login tab in your isolated `workspace/.chrome-profile/`, sign in privately, then resume. |
| **Scanned/image-only PDF CV rejected** | Veycraft blocks silent empty ingestion on image-only PDFs. Run local OCR or pass a text-based PDF, DOCX, or Markdown CV to `veycraft resume extract`. |
| **Interrupted post-submit sync or ledger lock** | Run `veycraft receipt recover <triage-id>` for partial post-submit syncs, or `veycraft career lock-status` to inspect stale ledger locks/transactions. |

### Contributing &amp; Local Development

Contributions are welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md). All pull requests must preserve:
- **Zero dependencies** (`dependencies: {}`, `devDependencies: {}`, Node.js `>= 22.0.0`).
- **Zero Autopilot &amp; mandatory per-application human approval** before every final submission.
- **Full local verification passing** (`npm run test:unit && npm run prepublishOnly`).

## Upgrade, Uninstall &amp; Development

Upgrades and CLI uninstalls **never delete or overwrite** your private `context/`, `logs/`, `tracker/`, `config/guardrails.yaml`, `workspace/.chrome-profile/`, or any legacy `browser-profile/`.

```bash
# Upgrade global CLI & refresh IDE playbooks safely
npm update -g veycraft && veycraft update --global

# Uninstall CLI only (keeps ~/.veycraft data intact)
npm uninstall -g veycraft

# Local verification suite (syntax checks, 20/20 evals, journey & unit tests + pack:check)
npm run prepublishOnly
```

- **Docs:** [`AGENTS.md`](AGENTS.md) · [`skills/REGISTRY.md`](skills/REGISTRY.md) · [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/SKILL_CATALOG.md`](docs/SKILL_CATALOG.md) · [`docs/chat-commands.md`](docs/chat-commands.md) · [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md) · [`docs/execution-safety.md`](docs/execution-safety.md) · [`PLATFORMS.md`](PLATFORMS.md) · [`ACCEPTANCE.md`](ACCEPTANCE.md) · [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`CHANGELOG.md`](CHANGELOG.md) · [`HIRED.md`](HIRED.md)

## License &amp; Attribution

Inspired by open-source patterns from [`career-ops-hq/career-ops`](https://github.com/career-ops-hq/career-ops), [`obra/superpowers`](https://github.com/obra/superpowers), and [`anthropics/skills`](https://github.com/anthropics/skills) / [`agentskills.io`](https://agentskills.io/).

Licensed under the [MIT License](LICENSE) — Copyright (c) 2026 Reda Salem (`@redasalem`). See [`NOTICE`](NOTICE), [`AUTHORS.md`](AUTHORS.md), and [`PROVENANCE.json`](PROVENANCE.json).
