# Agent Queue & Manual-Handoff Reference Playbook

Load on demand during multi-job queue runs (`/daily-run`, `/apply-url`) when handling external ATS redirects, login walls, or `manual_handoff` cards.

## 1. Queue Reliability & Exhaustion Ladder
1. **Preflight Before Tailoring (`< 5 s`):** Confirm the role is still open (no `"No longer accepting applications"` banner), not a 60-day duplicate (`job_url` or `company::role`), and free of Step 2.5 dealbreakers or anti-AI traps before generating any tailored PDF. Closed or Step 2.5-disqualified roles (`skip_filter`) skip with zero tailoring.
2. **Apply-First 4-Path Exhaustion Ladder (`fit >= 6.5/10`):**
   - **(a)** Prefer `"Apply as Guest"` / `"Continue without account"` / `"Apply manually without sign-in"` over login walls.
   - **(b)** Follow external ATS redirects and newly opened tabs (`--url-match` / `new_tab_target_id`); if `cdp snapshot` reports a cross-origin ATS iframe (`boards.greenhouse.io`, `jobs.ashbyhq.com`, `jobs.lever.co`), open the iframe `src` URL directly via `node ./bin/cli.mjs cdp open "<src>"` and fill all fields in one shot via `node ./bin/cli.mjs cdp fill-many --stdin`.
   - **(c)** On validation/interaction failure, inspect `validation_errors` from `cdp snapshot --fields-only` and try up to **3 distinct strategies** (trusted mouse click -> `<label>` click -> `--combobox` / keyboard) before stopping; use `node ./bin/cli.mjs cdp wait --selector ...` between wizard steps.
   - **(d)** If a portal is broken/blocked and the JD lists a direct hiring email (`careers@` / `jobs@`), prepare a concise ready-to-send email draft (`DRAFT_ONLY`) + exact PDF path.
3. **30-Second `manual_handoff` Card (Human-Only Gates):**
   - Separate `skip_filter` (failed eligibility) from `manual_handoff` (qualified open role hitting CAPTCHA, 2FA/OTP, forced Workday/Taleo account creation, or pre-application take-home).
   - `manual_handoff` roles still generate/verify their PDF (`tailor_pdf` or `baseline-cv.pdf`), log to `logs/skipped-jobs.json`, advance the queue, and print a compact card containing:
     1. Deepest resolved Direct Form URL.
     2. Exact human-only gate encountered.
     3. Folder path + full absolute PDF path for the OS file dialog.
     4. Pre-computed screening answers + Dynamic Recruiter compensation figure (`skills/09-offer-negotiator.md`).
     5. 1-word logging hook (`"submitted <company>"` / `"قدمت على <company>"` -> `career confirm-submit`).

## 2. Dynamic Recruiter Compensation Quick Reference (`skills/09-offer-negotiator.md`)
- Default `salary_expectations.mode: dynamic_recruiter` (honoring `static_overrides` / `min_acceptable_floor` if set in `context/`).
- Match exact requested unit & currency (`hourly` / `monthly` / `annual`); enter pure digits in numeric inputs.
- **Posted JD band positioning by verified fit:** `8.5–10` -> `55–70%` of band; `7.0–8.4` -> `35–50%`; `6.0–6.9` -> `20–30%` (never `0%` or `> 100%`).
- **Unlisted band:** calibrate from HQ market tier, company stage, verified CV years, and FTE vs. contractor (`+15–25%` B2B buffer), and include a 1-line **Recruiter Rationale** on the review card.
