<div dir="rtl" align="right">

# Veycraft

**أداة CLI بصفر تبعيات، خادم MCP أصيل، و56 مهارة ذكاء اصطناعي (43 مهارة أساسية + 13 دليل منصات) للبحث عن الوظائف، العمل الحر العالمي، وإدارة مستودعات GitHub بدون `git clone` — داخل محرّر البرمجة الذي تستخدمه بالفعل.**

تُخفّض استهلاك التوكنز للمتصفح والسياق بنسبة **85%–95%** عبر المسار المحلي السريع بصفر توكنز (`brief`، `feed-scan`، مستخلص DOM الآمن، والتعبئة الفردية `batch-fill`) مع فرض **صفر خبرات مختلقة** و**بوابات موافقة بشرية صارمة (`APPROVE`)**.

[![npm version](https://img.shields.io/npm/v/veycraft?color=cb3837&logo=npm)](https://www.npmjs.com/package/veycraft)
[![npm downloads](https://img.shields.io/npm/dm/veycraft?color=0969da)](https://www.npmjs.com/package/veycraft)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0_runtime_%2F_0_dev-2ea44f)](package.json)
[![CI](https://github.com/redasalem/veycraft/actions/workflows/validate-repo.yml/badge.svg)](https://github.com/redasalem/veycraft/actions/workflows/validate-repo.yml)
[![CodeQL](https://img.shields.io/badge/CodeQL-0_Open_Alerts-2ea44f)](https://github.com/redasalem/veycraft/security/code-scanning)
[![56 Skills](https://img.shields.io/badge/Skills-56_Markdown_Skills-167d60)](skills/REGISTRY.md)
[![8 MCP Tools](https://img.shields.io/badge/MCP-8_Read--Only_Tools-7c3aed)](mcp/README.md)
[![MIT License](https://img.shields.io/badge/License-MIT-2ea44f)](LICENSE)
[![Veycraft MCP server](https://glama.ai/mcp/servers/redasalem/veycraft/badges/score.svg)](https://glama.ai/mcp/servers/redasalem/veycraft)

**[الحزمة على npm ↗](https://www.npmjs.com/package/veycraft)** · **[معاينة تفاعلية ↗](https://redasalem.github.io/veycraft/)** · **[التشغيل في 60 ثانية](#التشغيل-في-60-ثانية)** · **[المسارات](#3-مسارات-عمل-واقعية-للمطورين)** · **[ملخص الأوامر](#ملخص-أوامر-cli-والمسارات)** · **[الإعداد والمتصفح](#الإعداد-ومتطلبات-المتصفح)** · **[الأمان والقيود](#ضمانات-الأمان-والخصوصية)** · **[حل المشكلات والمساهمة](#حل-المشكلات-والمساهمة)** · **[English](README.md)**

> *(سابقًا `job-hunter-os` — تحويلات GitHub، ومجلدات `~/.job-hunter-os` القديمة، وأوامر `job-hunter` و`job-hunter-os` ما زالت مدعومة بالكامل.)*

![عرض طرفية متحرك لأداة Veycraft v3.0.0: فحص doctor وتوجيه route وبوابة الأمان pre-submit](assets/demo.svg)

---

## التشغيل في 60 ثانية

**المتطلبات:** **Node.js `>= 22.0.0`** (Windows وmacOS وLinux · `0` تبعيات تشغيل / `0` تبعيات تطوير · `WebSocket` مدمج لمحرك CDP الأصيل). وجود Chrome أو Chromium أو Edge محليًا اختياري (لتوليد PDF والتعبئة الإرشادية عبر CDP على `127.0.0.1`)؛ وPlaywright وNotion MCP اختياريان تمامًا.

<div dir="ltr" align="left">

```bash
# 1. تهيئة مساحة العمل وربط محرّر الذكاء الاصطناعي بأمان دون حذف إعداداتك
npx veycraft init

# 2. معالج الإعداد في 60 ثانية (ينشئ ملخص context/brief.json خالٍ من PII بأقل من 400 توكن)
npx veycraft onboard

# 3. استخراج سيرتك الذاتية محليًا إلى resume-data.json (owner_verified: false حتى تؤكدها)
npx veycraft resume extract ./path/to/your-cv.pdf --write

# 4. مسح خلاصات الوظائف والفريلانس (RSS/JSON) محليًا بصفر توكنز للـ LLM
npx veycraft feed-scan --all
```

</div>

مثال عملي لمسار التقديم المحلي المتكامل (كل إرسال نهائي يتطلب موافقة بشرية صريحة):

<div dir="ltr" align="left">

```bash
npx veycraft triage list                                   # استعراض الوظائف المقيّمة بعد إزالة التكرار
npx veycraft triage shortlist <triage-id>                  # اختيار وظيفة للقائمة المختصرة
npx veycraft triage prepare <triage-id> --pdf              # توليد حزمة CV مخصصة موثّقة بالحقائق
npx veycraft triage review <triage-id> --mark-reviewed     # مراجعة السيرة المخصصة قبل تعبئة المتصفح
npx veycraft assist <triage-id>                            # تعبئة الحقول المؤكدة والتوقف عند المراجعة الحية
# راجع الحقول في Chrome، ثم اضغط Submit يدويًا أو أصدر رمز موافقة لمرة واحدة لهذا الطلب:
npx veycraft cdp approve-submit --job-id <id> --company "<company>" --url "<url>" --selector "<sel>"
npx veycraft receipt capture <triage-id> --user-submitted  # توثيق الإيصال ومزامنة السجل والفرز والواجهة
npx veycraft followup list                                 # متابعة المواعيد محليًا (بدون إرسال تلقائي)
```

</div>

لتشغيل لوحة التحكم المحلية (`127.0.0.1`) أو ربط خادم MCP الأصيل ذي الـ 8 أدوات بأمر واحد:

<div dir="ltr" align="left">

```bash
npx veycraft ui                          # لوحة تحكم محلية على 127.0.0.1 (الملخص، الفرز، مراجعة ما قبل الإرسال، الإيصالات، المتابعات، 56 مهارة)
npx veycraft sync-mcp --with-veycraft    # ربط خادم Veycraft MCP مع نسخ احتياطية .veycraft.bak تلقائيًا
```

</div>

| المسار السريع لـ CLI بصفر توكنز (`brief` · `feed-scan` · `batch-fill` · `eval`) | لوحة التحكم المحلية (`127.0.0.1` · 0 طلبات خارجية) |
|---|---|
| ![عرض متحرك للمسار السريع في Veycraft CLI](https://raw.githubusercontent.com/redasalem/veycraft/main/assets/cli-fast-path.gif) | ![عرض متحرك للواجهة المحلية Veycraft Web UI](https://raw.githubusercontent.com/redasalem/veycraft/main/assets/ui-dashboard.gif) |

<details>
<summary>خيارات التثبيت البديلة (تثبيت عالمي، GitHub، الاستنساخ المصدري، ومسارات البيانات)</summary>

<div dir="ltr" align="left">

```bash
# تثبيت عالمي من npm
npm install -g veycraft
veycraft init --global && veycraft doctor --global

# أحدث نسخة من فرع main على GitHub
npx --yes github:redasalem/veycraft doctor

# تشغيل مباشر من المصدر (بدون خطوة build)
git clone https://github.com/redasalem/veycraft.git && cd veycraft
node bin/cli.mjs doctor
```

</div>

سكربتات التثبيت القابلة للفحص (`--dry-run` / `--uninstall`): [`scripts/install.sh`](scripts/install.sh) (macOS/Linux) و[`scripts/install.ps1`](scripts/install.ps1) (Windows PowerShell).

| البيئة | المسار الافتراضي لبيانات المستخدم (محفوظة عند التحديث) |
|---|---|
| **Windows (PowerShell / CMD)** | `%USERPROFILE%\.veycraft` (يحتفظ بـ `%USERPROFILE%\.job-hunter-os`) |
| **macOS** | `~/.veycraft` (يحتفظ بـ `~/.job-hunter-os`) |
| **Linux** | `~/.veycraft` أو `$XDG_DATA_HOME/veycraft` |
| **مسار مخصص / الوضع المحلي** | `VEYCRAFT_HOME=/custom/path` أو المجلد الحالي عبر `veycraft init` |

</details>

---

## كيف يعمل

ينفّذ Veycraft عمليات القراءة ومنع التكرار وتحليل الخلاصات المحمي ضد SSRF واستخراج DOM محليًا بـ Node.js الصافي حتى يستهلك نموذج الذكاء الاصطناعي التوكنز **في التقييم والتفصيل والكتابة الموثّقة فقط**:

<div dir="ltr" align="left">

```mermaid
flowchart LR
    L0["Layer 0 · Zero-Token CLI<br/>veycraft brief (&lt;400 tok)<br/>veycraft feed-scan --all"] --> L1["Layer 1 · Safe DOM Distiller<br/>browser-script distill-feed / distill-form<br/>(&lt;600 tok · honeypot + CAPTCHA guard)"]
    L1 --> L2["Layer 2 · Any AI Agent<br/>Scores, tailors &amp; drafts from verified facts<br/>(0 hallucinations · True Gaps isolated)"]
    L2 --> L3["Layer 3 · Single-Shot Fill + Gate<br/>browser-script batch-fill (never submits)<br/>Live Read-Back → Human APPROVE Gate"]
```

</div>

### مقارنة استهلاك التوكنز (قبل وبعد)

*قياسات محلية على بيانات الاختبار وملفات مساحة العمل داخل المستودع (مقارنة محلية توضيحية وليست معيارًا خارجيًا):*

| مرحلة العمل | الأسلوب التقليدي لوكلاء المتصفح | المسار السريع في Veycraft | نسبة التوفير المقاسة |
|---|---|---|---|
| **تحميل سياق المرشّح المتكرر** | إعادة قراءة `cv.md` + `profile.md` + `github-projects.md` (`~3,500–5,500` توكن/دورة) | ملخص `context/brief.json` خالٍ من PII عبر `veycraft brief` (`< 400` توكن، `<= 1,550` بايت) | **توفير ~86%–92%** |
| **اكتشاف وفرز فرص الوظائف والفريلانس** | قراءة شجرة `browser_snapshot` كاملة لعدة صفحات (`~25,000–40,000` توكن/مسح) | رادار `veycraft feed-scan --all` محليًا (`~150` توكن/فرصة + تقرير `logs/radar/YYYY-MM-DD.md`) | **توفير ~90%–95%** |
| **فحص وتعبئة النماذج متعددة الحقول** | شجرة DOM كاملة + تعبئة حقل بحقل (`~15,000–25,000` توكن/نموذج) | `browser-script distill-form` + تعبئة موحدة `batch-fill` (`~600–1,200` توكن/نموذج، `0` إرسال) | **توفير ~85%–93%** |

<details>
<summary>مثال تفصيل موثّق بالحقائق (من بيانات العرض الاصطناعية <code>evals/fixtures/candidate-profile.md</code>)</summary>

<div dir="ltr" align="left">

```diff
- Built backend APIs for an e-commerce and payments app using Node.js.
+ Built idempotent Node.js and TypeScript webhook processors backed by PostgreSQL and AWS SQS,
+ reducing payment webhook p95 latency by 38% across $4.2M daily settlement volume [verified: candidate-profile.md].
! Blocked claim: "Managed multi-cluster Kubernetes" (0 verified years — isolated under True Gaps)
[ATS Keyword Coverage: 71.4% -> 92.8% (heuristic comparison, not an ATS guarantee)]
[Status: dry_run: true · Awaiting explicit job-specific human APPROVE]
```

</div>

</details>

---

## 3 مسارات عمل واقعية للمطورين

### 1. البحث عن الوظائف، تفصيل السيرة الذاتية، التعبئة الإرشادية، وتتبع الإيصالات
- **الأوامر:** `veycraft resume extract` · `veycraft match` · `veycraft feed-scan --all` · `veycraft triage` · `veycraft assist` · `veycraft cdp approve-submit` · `veycraft receipt` · `veycraft followup` *(بالإضافة لمسارات المحادثة `/quick-tailor` و`/tailor-cv` و`/apply-url <url>` و`/daily-run`)*
- **المسار المحلي المتكامل (بدون Autopilot):**
  1. **استخراج السيرة الذاتية محليًا:** أمر `veycraft resume extract <cv.pdf|docx|md|txt|html> --write` يحلّل سيرتك الذاتية محليًا إلى `context/resume-data.json` (بـ `owner_verified: false` حتى تؤكد الحقائق بنفسك) وملخص `context/brief.json` الخالي من PII (`< 400` توكن)، مع كشف ملفات PDF الممسوحة ضوئيًا دون تعديل ملفك الأصلي.
  2. **المطابقة المنظّمة والفرز الدائم:** أوامر `veycraft match` و`veycraft feed-scan --all` و`veycraft triage` (`list`، `shortlist`، `reject`، `reset`) تقيّم الوظائف حتميًا (مع فصل المهارات المطلوبة عن المفضلة ومنع التطابق الجزئي الخاطئ مثل `Go` داخل `Google`) وتدمج التكرارات عبر المصادر.
  3. **تخصيص السيرة الذاتية والمراجعة الصريحة:** أمر `veycraft triage prepare <id> [--pdf]` يُنشئ حزمة مخصصة للوظيفة (`resume.md` و`resume.html` و`resume.pdf` الاختياري وتقرير التغييرات وقائمة النواقص) ويتطلب مراجعة صريحة (`veycraft triage review <id> --mark-reviewed`) قبل أي تعبئة للمتصفح.
  4. **التعبئة الإرشادية والمراجعة قبل الإرسال:** أمر `veycraft assist <id>` يتحقق من هوية الصفحة والوظيفة، ويملأ الحقول المدعومة من الحقائق المؤكدة فقط، ويرفق ملف الـ CV المخصص المراجع، ويترك الأسئلة المجهولة وحقول كلمات المرور والـ honeypot فارغة تمامًا، ويجري قراءة حية لـ DOM (Live Read-Back)، **ويتوقف دائمًا قبل الإرسال النهائي**.
  5. **الموافقة البشرية الصريحة لكل طلب وتوثيق الإيصالات:** وضع Autopilot ملغى تمامًا وخارج النطاق. الإرسال النهائي يتطلب دائمًا موافقة بشرية جديدة لمرة واحدة مرتبطة بهذا الطلب وبصمة النموذج الحية (`veycraft cdp approve-submit` ← `veycraft cdp click <sel> --approval-token <token>`، أو النقر اليدوي في Chrome). بعدها يلتقط `veycraft receipt capture <id> --user-submitted` دليل التأكيد (`submitted_confirmed` أو `submitted_unconfirmed` أو `submission_failed` أو `submission_uncertain`) ويزامن السجل والفرز والواجهة المحلية، بينما يتابع `veycraft followup` خطط المتابعة محليًا دون اختلاق تواريخ أو إرسال رسائل تلقائية.
- **حدود منصات ATS:** المنصات المدعومة ونماذج ATS العامة (`LinkedIn`، `Greenhouse`، `Lever`، `Ashby`، `SmartRecruiters`، `Wellfound`، `Wuzzuf` وغيرها) تدعم التعبئة غير المُرسِلة حتى المراجعة والموافقة البشرية. أما بوابات الحسابات المعقدة (`Workday` و`Taleo`) فمضبوطة عمدًا على `max_per_platform: 0` في [`config/guardrails.yaml`](config/guardrails.yaml) لحماية الحسابات مع تسليم يدوي جاهز.

### 2. العمل الحر العالمي عبر المتصفح الحقيقي
- **الأوامر:** `/freelance-service` ([المهارة 55](skills/55-freelance-profile-and-service-publisher.md)) · `/freelance-bid` ([المهارة 56](skills/56-freelance-offer-radar-and-batch-bidder.md))
- يعمل عبر **Upwork وFiverr وFreelancer وMalt ومستقل وخمسات** أو أي منصة مخصصة: يكتب باقات خدمات محسّنة لـ SEO مع صورة غلاف مخصصة مبنية على `context/cv.md` و`context/github-projects.md`، ويصفّي المشاريع المفتوحة حسب المهارات والميزانية وجودة العميل، ويصيغ عروضًا موجزة تحفظ ملكيتك الفكرية مع تسجيلها في `tracker/freelance-proposals.md` (معزول عن Git)، ولا ينشر أو يقدّم إلا بعد **`APPROVE PUBLISH`** أو **`APPROVE <numbers>`**.

### 3. إدارة مستودعات GitHub عن بُعد بدون `git clone`
- **الأوامر:** `/github-remote` ([المهارة 54](skills/54-github-cli-remote-manager.md)) · `/github-audit` ([المهارة 11](skills/11-portfolio-and-github-auditor.md))
- يتصفح بنية المستودعات، ويعدّل الملفات عبر REST Contents API، وينفّذ commits ذرّية متعددة الملفات عبر Git Data API، ويحدّث المواضيع والإعدادات والـ PRs وActions عبر `gh` CLI دون الحاجة لاستنساخ محلي، ويستخرج مشاريع موثّقة بالكود إلى `context/github-projects.md`.

*مسارات مستقلة إضافية (لا تفرض `/setup`):* **`/demo`** (محاكاة 15 ثانية) · **`/profile-update`** · **`/linkedin-growth`** · **`/build-portfolio`** · **`/portfolio-design`** · **`/weekly-report`** — راجع [`docs/SKILL_CATALOG.md`](docs/SKILL_CATALOG.md) و[`docs/chat-commands.md`](docs/chat-commands.md).

---

## ملخص أوامر CLI والمسارات

الأدلة الكاملة: **[فهرس الـ 56 مهارة](docs/SKILL_CATALOG.md)** · **[أوامر المحادثة](docs/chat-commands.md)** · **[دليل خادم MCP](mcp/README.md)**

| الأمر | الوظيفة |
|---|---|
| `veycraft init [--global] [--ide <auto\|all\|name>]` | تهيئة مساحة العمل (`~/.veycraft` أو محليًا) وربط مهارات المحررات المكتشفة وMCP بأمان |
| `veycraft onboard [--non-interactive \| --stdin]` | معالج إعداد في 60 ثانية ينشئ ملفات `context/` وملخص `context/brief.json` (`< 400` توكن) |
| `veycraft resume <extract\|validate> <file> [--write] [--json]` | استخراج السيرة الذاتية محليًا (PDF/DOCX/MD/TXT/HTML) إلى `resume-data.json` والتحقق من المخطط |
| `veycraft match <jd.txt\|jd.md\|job.json> [--json]` | مطابقة حتمية بين المرشّح والوظيفة (المهارات المطلوبة/المفضلة، الفجوات، الشروط الصارمة) |
| `veycraft feed-scan --all [--json]` | مسح خلاصات RSS/Atom/JSON (`حد أقصى 4` متزامنة، محمي من SSRF) ← `logs/radar/YYYY-MM-DD.md` وسجل الفرز |
| `veycraft triage <list\|show\|shortlist\|reject\|reset\|prepare\|package\|review>` | توحيد الفرز ومنع التكرار وحفظ قراراتك وتوليد ومراجعة حزمة الـ CV المخصصة لكل وظيفة |
| `veycraft assist <triage-id> [--port 9222] [--set "<k>=<v>"] [--review-only]` | تعبئة إرشادية غير مُرسِلة للمتصفح من الحقائق المؤكدة + قراءة حية لـ DOM ومراجعة قبل الإرسال |
| `veycraft cdp <status\|login\|close\|open\|snapshot\|eval\|click\|fill\|fill-many\|wait\|upload\|approve-submit>` | محرك Chrome CDP محلي بصفر تبعيات على `127.0.0.1` مع بوابة موافقة بشرية إلزامية (`approve-submit`) |
| `veycraft receipt <capture\|status\|recover> <id> [--user-submitted] [--json]` | التقاط إيصال التقديم للقراءة فقط، تصنيف النتيجة الصارم، مزامنة السجل والفرز، والاستعادة بعد التوقف |
| `veycraft followup <list\|update> [id] [--status <st>] [--date YYYY-MM-DD]` | تتبع المتابعات محليًا (حسب قاعدة `follow_up_days` أو تاريخ محدد؛ بدون اختلاق تواريخ أو إرسال تلقائي) |
| `veycraft brief [--refresh] [--ensure-baseline-pdf] [--json]` | بناء/قراءة ملخص المرشّح (`mtimeMs + sha256`)، كاش PDF الأساسي، وحدود تخصيص السيرة الذاتية |
| `veycraft browser-script distill-feed\|distill-form\|batch-fill` | توليد سكربتات استخراج DOM أو تعبئة نماذج موحدة آمنة بلا أي إرسال تلقائي |
| `veycraft ui [--port <n>] [--no-open]` | تشغيل لوحة التحكم المحلية على `127.0.0.1` (الملخص، الفرز، مراجعة ما قبل الإرسال، الإيصالات، المتابعات، 56 مهارة) |
| `veycraft mcp [--global]` | تشغيل خادم MCP أصيل عبر `stdio` (`8` أدوات قراءة فقط بلا شبكة + موارد `veycraft://`) |
| `veycraft doctor [--global] [--strict] [--json]` | فحص Node والأصل والـ 56 مهارة والبوابات الـ 5 وخطاف الخصوصية وإعدادات MCP (للقراءة فقط افتراضيًا؛ `--fix` للتصحيح) |
| `veycraft eval [--baseline \| --journeys]` | تشغيل اختبارات التقييم الحتمية (`20/20`) ومصفوفة رحلات العمل |
| `veycraft route` / `audit` / `verify` / `pre-submit` | توجيه الطلبات الطبيعية، تدقيق الـ CV محليًا، التحقق من المخرجات، وفرض الحدود ومنع الكليشيهات |

<details>
<summary>الأوامر المتقدمة (محرك الجلسات، السجل الذرّي، مزامنة Notion، والصيانة)</summary>

| الأمر | الوظيفة |
|---|---|
| `veycraft career summary\|analytics\|dashboard\|next [--json]` | ملخص التقديمات، تحليلات `MIN_N = 5`، لوحة Kanban HTML محلية، وقائمة الأولويات |
| `veycraft career run-start\|run-triage\|run-enqueue\|prepare\|run-checkpoint\|run-resume\|run-finish` | محرك الجلسة اليومية وفرز `Tier A/B/C` وطابور الموافقة المرحلية ونقاط الحفظ |
| `veycraft career record\|reserve\|confirm-submit\|transition\|skip\|cv-register` | تعديلات ذرّية محمية بقفل (`logs/.ledger.lock`) على السجل وإصدارات الـ CV |
| `veycraft career sync <preview\|status\|verify-schema\|approve\|mark-in-flight\|apply-receipt\|reconcile>` | مزامنة أحادية الاتجاه إلى Notion بقاطع أمان حي (`--plan-hash` + صلاحية 24 ساعة؛ بلا كتابة خارجية من CLI) |
| `veycraft sync-mcp [--with-veycraft] [--dry-run]` / `status` / `proof` / `bundle` / `backup` / `update` | مزامنة MCP (مع نسخ `.veycraft.bak`)، فحص الحدود، توليد بطاقة الإثبات، النسخ الاحتياطي، أو التحديث الموقّع بـ SSH |

*(الأسماء البديلة القديمة `job-hunter` و`job-hunter-os` تعمل بنفس الكفاءة. ضع `--global` قبل `career` عند استخدام الأوامر الفرعية مثل `veycraft --global career sync status`.)*

</details>

---

## يعمل مع كل وكلاء البرمجة بالذكاء الاصطناعي

**Claude Code** · **Gemini CLI** · **OpenAI Codex CLI** · **Cursor** · **Windsurf** · **GitHub Copilot / VS Code** · **Antigravity** · **خوادم MCP** *(بالإضافة إلى Devin Desktop وCline وRoo Code وOpenCode وAWS Kiro وJetBrains Junie وZed وGoose وAider — [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md))*

<div dir="ltr" align="left">

```bash
# اكتشاف برمجي منظم عبر JSON (صفر تعديلات على الملفات، صفر شبكة)
veycraft --version --json && veycraft doctor --json && veycraft route "scan freelance bids" --json
```

</div>

<details>
<summary>ربط محرّر محدد (خيارات <code>--ide</code> وإعداد MCP اليدوي)</summary>

<div dir="ltr" align="left">

```bash
veycraft init --global --ide codex       # ~/.codex/AGENTS.md + config.toml + ~/.agents/skills
veycraft init --global --ide claude      # ~/.claude/commands + ~/.claude/skills + ~/.claude.json
veycraft init --global --ide gemini      # ~/.gemini/GEMINI.md + settings.json + ~/.gemini/skills
veycraft init --global --ide copilot     # ~/.copilot/copilot-instructions.md + mcp-config.json
veycraft init --global --ide cursor      # ~/.cursor/rules/job-hunter.mdc + ~/.cursor/mcp.json
veycraft init --global --ide windsurf    # ~/.windsurf/rules/ + workflows + mcp_config.json
veycraft init --global --ide antigravity # ~/.gemini/antigravity/global_workflows + mcp_config.json
```

```json
{ "mcpServers": { "veycraft": { "command": "npx", "args": ["-y", "veycraft", "mcp"] } } }
```

</div>

</details>

---

## الإعداد ومتطلبات المتصفح

- **حواجز الأمان ([`config/guardrails.yaml`](config/guardrails.yaml)):** تأتي مضبوطة افتراضيًا على `dry_run: true` و`approval_mode: approve_before_submit` مع حدود يومية وحدود منصات (`Workday` و`Taleo` = `0`) وساعات عمل. لا تحوّل إلى `dry_run: false` إلا بعد مراجعة مساحة العمل وتأكيد جميع حقائقك.
- **ملفات المرشّح الخاصة (`context/` — محجوبة عن Git وnpm):**
  - `context/resume-data.json`: يولّدها `veycraft resume extract --write` بقيمة `owner_verified: false` حتى تؤكد التواريخ والمسميات والمهارات بنفسك.
  - `context/form-answers.yaml`: إجابات الأسئلة المتكررة وتصريح العمل والراتب؛ تتطلب `owner_verified: true` صراحةً قبل أن يملأ `veycraft assist` حقول الراتب أو الوضع القانوني.
  - `context/preferences.yaml`: الأدوار المستهدفة ونمط العمل والحد الأدنى للراتب وقاعدة `follow_up_days` الاختيارية (لا يتم اختلاق أي تاريخ متابعة إذا كانت غير محددة).
  - `context/brief.json`: ملخص خالٍ من PII بأقل من `400` توكن (`veycraft brief`).
- **المتصفح ومحرك CDP المحلي (`127.0.0.1`):** يعمل مع أي متصفح Chrome أو Chromium أو Edge مثبت محليًا عبر ملف تعريف معزول في `workspace/.chrome-profile/`. سجّل الدخول مرة واحدة بخصوصية عبر `veycraft cdp login` (يفتح تبويبًا جديدًا دون إغلاق تبويباتك)، وانقل أي مجلد `browser-profile/` قديم عبر `veycraft cdp migrate-profile`، وافحص الجاهزية بـ `veycraft doctor` (للقراءة فقط افتراضيًا؛ أضف `--fix` عند الرغبة بالتصحيح التلقائي).

---

## ضمانات الأمان والخصوصية

يفصل Veycraft بوضوح بين **الإنفاذ الحتمي في الكود** و**قواعد عمل الوكيل** ([`docs/execution-safety.md`](docs/execution-safety.md) · [`SECURITY.md`](SECURITY.md)):

- **0 / 0 تبعيات npm:** مبني بمكتبة Node.js القياسية فقط (`dependencies: {}`, `devDependencies: {}`) دون خوادم سحابية أو مفاتيح API خارجية.
- **لوحة تحكم محلية على `127.0.0.1` فقط:** محمية بسياسات CSP صارمة وفحص `Host`/`Origin`/`Sec-Fetch-Site` لتحديث حالات الفرز والمتابعات محليًا فقط دون أي طلبات خارجية أو إرسال تلقائي.
- **خادم MCP خالٍ من PII بـ 8 أدوات قراءة فقط:** اتصال `stdio` محلي بالكامل (`veycraft_doctor`، `veycraft_route`، `veycraft_audit`، `veycraft_verify`، `veycraft_pre_submit`، `veycraft_career_summary`، `veycraft_career_next`، `veycraft_get_skill`) وموارد `veycraft://` المسموحة.
- **حماية SSRF مع تثبيت DNS (`SEC-01`) ومحلات محصّنة (`SEC-03`/`SEC-04`):** كل طلب وإعادة توجيه في `feed-scan` يفحص عناوين IP المحلولة ضد الشبكات الداخلية مع حد أقصى للحجم، مع حماية صارمة لـ ZIP/DOCX ومسارات العمل.
- **الدفاع ضد حقن الأوامر وحقول الفخ (Honeypot):** تنقية أوصاف الوظائف وعروض الفريلانس من محارف BiDi/Unicode الخفية ومعاملتها كـ `UNTRUSTED_EXTERNAL_DATA` مع عزل حقول الـ honeypot وتركها فارغة تمامًا.
- **عزل صارم في Git وحزم npm:** مجلدات `context/*` (عدا `*.example`) و`logs/` و`logs/radar/` و`tracker/` و`*.pdf` و`browser-profile/` و`workspace/.chrome-profile/` و`.env` محجوبة بـ `.gitignore` وخطاف `.git/hooks/pre-commit` وفحص `npm run pack:check`.
- **بوابات موافقة بشرية غير مشروطة (صفر Autopilot):** وضع `dry_run: true` افتراضي، ووضع Autopilot للإرسال التلقائي محذوف تمامًا، وأداتا `assist` و`batch-fill` لا تستدعيان `.submit()` ولا تضغطان Submit/Publish أبدًا، وكل إرسال نهائي يتطلب موافقة بشرية صريحة لمرة واحدة مرتبطة بالطلب وبصمة النموذج (`veycraft cdp approve-submit` ← `cdp click --approval-token <token>` أو النقر اليدوي في Chrome).

### القيود المعروفة
- **إيصالات الإطارات الخارجية أو البريد الإلكتروني فقط:** يفحص التقاط الإيصالات الصفحة المعروضة حيًا عبر CDP؛ وإذا ظهر التأكيد داخل إطار `iframe` من نطاق خارجي فقط أو عبر البريد الإلكتروني دون رسالة تأكيد في الصفحة، يُصنَّف بتحفظ كـ `submitted_unconfirmed` أو `submission_uncertain` حتى يؤكده المستخدم.
- **المتابعات محلية بالكامل:** أوامر `veycraft followup` ولوحة التحكم تسجّل الحالة والملاحظات محليًا فقط دون خدمة إشعارات خلفية ودون أي إرسال تلقائي لرسائل البريد أو LinkedIn.
- **بوابات الحسابات المؤسسية (`Workday` و`Taleo`):** مضبوطة عمدًا على `max_per_platform: 0` (`manual_handoff`) لحماية حسابات المرشح.
- **ملفات PDF الممسوحة ضوئيًا (صور فقط):** تُكتشف وتُحجب عن الاستيراد الصامت الفارغ وتتطلب تشغيل OCR محلي أو تقديم نسخة PDF نصية أو DOCX أو Markdown.

![بطاقة الإثبات القابلة لإعادة الإنتاج لمشروع Veycraft](assets/proof-card.svg)

---

## حل المشكلات والمساهمة

| المشكلة | الحل |
|---|---|
| **حجب النقر على Submit (`dry_run` أو `approval_required`)** | بوابة أمان مقصودة. راجع القراءة الحية لـ DOM، واضبط `dry_run: false` في `config/guardrails.yaml` عند الجاهزية، ثم أصدر رمز موافقة لمرة واحدة عبر `veycraft cdp approve-submit` (أو اضغط Submit يدويًا في Chrome). |
| **ملف تعريف Chrome مقفل أو منفذ CDP مشغول** | شغّل `veycraft cdp close` أو `veycraft unlock` (يرفض إنهاء العمليات النشطة)؛ كما يختار `veycraft cdp` منفذًا بديلًا تلقائيًا إذا كان `9222` مشغولًا. |
| **بوابة تسجيل دخول أو انتهاء الجلسة** | شغّل `veycraft cdp login` لفتح تبويب تسجيل دخول دون إغلاق تبويباتك داخل `workspace/.chrome-profile/`، وسجّل الدخول بخصوصية ثم استكمل العمل. |
| **رفض ملف PDF ممسوح ضوئيًا (صور فقط)** | يحجب Veycraft الاستيراد الصامت الفارغ لملفات الصور. استخرج النص عبر OCR محلي أو مرّر ملف PDF نصي أو DOCX أو Markdown إلى `veycraft resume extract`. |
| **توقف مزامنة الإيصال أو قفل السجل** | شغّل `veycraft receipt recover <triage-id>` لاستكمال المزامنة بأمان، أو `veycraft career lock-status` لفحص الأقفال والمعاملات العالقة. |

### المساهمة والتطوير المحلي

نرحّب بالمساهمات — راجع [`CONTRIBUTING.md`](CONTRIBUTING.md). يجب أن تحافظ كل طلبات الدمج (PRs) على:
- **صفر تبعيات** (`dependencies: {}` و`devDependencies: {}` مع Node.js `>= 22.0.0`).
- **صفر Autopilot وبوابة موافقة بشرية إلزامية لكل تقديم نهائي.**
- **نجاح كامل حزمة التحقق المحلية** (`npm run test:unit && npm run prepublishOnly`).

## التحديث والإزالة والتطوير

التحديث أو إزالة أداة CLI **لا يحذف ولا يستبدل أبدًا** ملفاتك الخاصة في `context/` أو `logs/` أو `tracker/` أو `config/guardrails.yaml` أو `workspace/.chrome-profile/` أو أي `browser-profile/` قديم.

<div dir="ltr" align="left">

```bash
# تحديث الأداة عالميًا وتحديث المهارات بأمان
npm update -g veycraft && veycraft update --global

# إزالة الأداة العالمية فقط (تبقى بياناتك في ~/.veycraft سليمة)
npm uninstall -g veycraft

# تشغيل كامل اختبارات التحقق (فحص الصياغة، 20/20 تقييم، اختبارات الرحلات والوحدات + pack:check)
npm run prepublishOnly
```

</div>

- **فهرس الوثائق:** [`AGENTS.md`](AGENTS.md) · [`skills/REGISTRY.md`](skills/REGISTRY.md) · [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/SKILL_CATALOG.md`](docs/SKILL_CATALOG.md) · [`docs/chat-commands.md`](docs/chat-commands.md) · [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md) · [`docs/execution-safety.md`](docs/execution-safety.md) · [`PLATFORMS.md`](PLATFORMS.md) · [`ACCEPTANCE.md`](ACCEPTANCE.md) · [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`CHANGELOG.md`](CHANGELOG.md) · [`HIRED.md`](HIRED.md)

## الرخصة والأصل

مرخص تحت رخصة [MIT](LICENSE) — Copyright (c) 2026 Reda Salem (`@redasalem`). راجع [`NOTICE`](NOTICE) و[`AUTHORS.md`](AUTHORS.md) و[`PROVENANCE.json`](PROVENANCE.json).

</div>
