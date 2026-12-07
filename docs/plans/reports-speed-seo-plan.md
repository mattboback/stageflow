# StageFlow Improvement Plan: Faster Scans, Deep SEO Checks & Richer Reports

[Overview](../../README.md) · [Architecture](../architecture.md) · [CLI](../cli.md) · [Contributing](../../CONTRIBUTING.md)

## Goal Description

Upgrade StageFlow across three tightly connected pillars while preserving all security boundaries (rootless Podman isolation, `isolate=strict` job networks, SSRF connect/redirect guards, literal credential redaction) and contract/regression guarantees:

1. **Make Scans 3–5× Faster (Single-Job Latency & Multi-Job Throughput)**: Eliminate redundant Chromium instances, redundant page navigations, discarded full-page screenshots, multi-tick orchestrator sleeps, uncached per-subresource DNS lookups, and lockstep link-check sleeps; consolidate Playwright DOM scanners into a shared single-pass container (`dom-suite`); wake workers/SSE via PostgreSQL `LISTEN/NOTIFY`; and replace global 1-job locking with dynamic memory-budget admission.
2. **Add Deep Technical, Cross-Page, Crawler-File & AI-Search SEO Scans**: Fix existing `seo` rule-outcome and cross-scanner deduplication bugs, and expand the built-in `seo` scanner with per-page, cross-page, and origin-level checks (`JSON-LD` / Schema.org, `X-Robots-Tag` & `noindex` conflicts, canonical target health/loops, `robots.txt` & `sitemap.xml` cross-checking, duplicate metadata/H1s, full BCP-47 `hreflang` reciprocity, internal link/orphan checks, social image reachability, and `llms.txt` / AI crawler visibility) with zero extra container memory overhead.
3. **Make Reports Dramatically Clearer, Visual & Actionable**: Extend `UnifiedReportV2` (`2.3.0`, backward-compatible) with domain sub-scores, origin-scoped server findings, and per-page SEO/Security snapshots; add Google SERP & Social Card previews, merged visual screenshot pins for non-Axe issues, DOM `contextHtml` + structured `scannerData` evidence cards, copyable HTML/server-config fixes, nearest-passing contrast swatches, unlocked 1-click `"Verify this fix"` across all scanners, `@media print` PDF support, and overhauled CLI terminal, GitHub PR/Step Summary Markdown, and SARIF 2.1.0 outputs.

---

## Key Architectural Decisions

> [!IMPORTANT]
> **Shared-Browser DOM Suite (`dom-suite`) & Fault Isolation**: When a job selects 2 or more Playwright DOM scanners (`axe`, `seo`, `security-headers`, `link-checker`), the orchestrator launches them together in one pod-scoped container (`scanner-dom-suite-<jobId>`, `3,584 MB` cap) alongside `scanner-lighthouse-<jobId>` (`2,048 MB` cap), cutting Chromium instances per 5-scanner job from **6 → 2**, page navigations per URL from **8 → 2**, and peak job memory from **9,728 MB → 5,632 MB**. Each scanner module still writes its own `/out/<scanner>/progress.jsonl`, `results.json`, and `outcome.json`. If `dom-suite` ever crashes or OOMs on Attempt 1, Attempt 2 automatically falls back to isolated per-scanner containers so one hostile page cannot permanently take down sibling modules.

> [!NOTE]
> **Score & Origin-Scoped Header Calibration**: Server-wide missing headers (`security-headers`) and origin crawler files (`robots.txt`, `sitemap.xml`) are tagged with `scope: "origin"` so scoring and `FixTheseFirst` count origin-wide defects **once per origin** (while keeping per-page linkage for coverage/verification), synthetic container HTTP response-header checks are skipped on `static` `.zip` builds served by StageFlow's internal extractor container, and **Domain Sub-Scores** (`Accessibility`, `SEO`, `Security`, `Links`) are added alongside the overall score.

---

## Target Runtime & Data-Flow Architecture

```mermaid
flowchart LR
    subgraph Intake["Platform API"]
        D["POST /discover (Keep-Alive + 6x Pool + Sitemap Fast-Path)"]
        S["POST /jobs/urls (Deduped DNS + PG NOTIFY)"]
        SSE["GET /jobs/:id/events (Shared PG LISTEN Hub)"]
    end

    subgraph Control["Orchestrator (Dynamic 10 GiB Memory Admission)"]
        R["Single-Pass Reconciler (0-Sleep State Advance + Parallel Launch)"]
        AGG["Aggregator v2.3 (Axe + SEO Dedup, Merged Pins, Sub-Scores)"]
    end

    subgraph Pod["Podman Job Pod (isolate=strict)"]
        DOM["scanner-dom-suite (1x Chromium, 1x Login, 1x Load/Settle)"]
        LH["scanner-lighthouse (1x Chrome, CPU Burst, No Duplicate Shots)"]
        DOM -->|"Parallel Read-Only Passes"| M1["axe + seo + security-headers + link-checker"]
        M1 -->|"1x Batched evaluate + 1x 1.5x WebP"| SHOT["Shared PageOverview + All Element Pins"]
        M1 -->|"Post-Page Hook"| SITE["Cross-Page SEO + robots.txt / sitemap.xml / llms.txt"]
    end

    S -->|"NOTIFY stageflow_jobs"| R
    R --> DOM
    R --> LH
    DOM --> AGG
    LH --> AGG
    AGG -->|"UnifiedReportV2 (2.3.0)"| SSE
```

---

## Proposed Changes

### 1. Shared Report Contract ([`libs/contracts/report`](../../libs/contracts/report))

Backward-compatible additive extensions to `UnifiedReportV2` (`version: "2.3.0"`, matching existing `^2\.\d+\.\d+$` pattern so v2.2 baseline files remain 100% valid for `stageflow diff` and offline imports).

#### [MODIFY] [`unified-report.v2.schema.json`](../../libs/contracts/report/schema/unified-report.v2.schema.json)
- **`ReportSummary` & `ReportAssessment`**:
  - Add optional `categoryScores: CategoryScoreSummary[]` (`category`: `"accessibility" | "seo" | "security" | "links" | "best-practices"`, `label`, `score` `0–100`, `scoreGrade`, `issueCount`, `passCount`).
  - Add optional `passedRulesCount` (`integer >= 0`) to surface audit coverage confidence.
- **`PageSummary`**:
  - Add optional `seo: PageSEOSnapshot` (`title`, `description`, `canonical`, `robots`, `language`, `wordCount`, `ogTags`, `twitterTags`, `headings: [{ level, text }]`, `structuredDataTypes: string[]`, `internalLinks`, `externalLinks`).
  - Add optional `securityHeaders: PageSecuritySnapshot` (`statusCode`, `presentHeaders: Record<string, string>`, `missingHeaders: string[]`).
  - Add optional `lighthouseCategories: LighthouseCategorySummary[]` (per-page Lighthouse scores).
- **`IssueDetail`**:
  - Add optional `scope: "element" | "page" | "origin"` (distinguishes element findings, document-level findings, and origin/server-wide findings).
  - Add optional `remediation: IssueRemediation` (`summary`, `beforeCode`, `afterCode`, `language`, `snippets?: [{ label, language, code }]`).
- Run `devtools/scripts/generate-contracts.sh` to regenerate [`report_schema.go`](../../libs/contracts/report/generated/go/report_schema.go), [`unified-report.v2.ts`](../../libs/contracts/report/generated/typescript/unified-report.v2.ts), and [`unified-report.v2.json`](../../clients/web/public/schemas/unified-report.v2.json).

---

### 2. Scanner Runner Core, Fast Pipeline & `dom-suite` Consolidation ([`services/scanner-runner`](../../services/scanner-runner))

#### [MODIFY] [`target-validation.ts`](../../services/scanner-runner/src/core/target-validation.ts)
- Add a per-job bounded TTL DNS cache (`Map<string, { expiresAt: number; promise: Promise<string[]> }>`, 30s TTL, max 2,000 hosts) inside `defaultResolver` with in-flight promise deduplication so hundreds of subresource checks per page wave do not serialize on Node's 4-thread `UV_THREADPOOL`.

#### [MODIFY] [`browser-manager.ts`](../../services/scanner-runner/src/core/browser-manager.ts)
- Remove duplicate `page.route('**/*')` registration (relying on the single `context.route('**/*')` handler and tracking blocked navigation errors per page URL/frame).
- Capture main-document navigation metadata (`status`, `headers`, `redirectChain`) during `navigateToPage` and expose it on `ScanContext` so `security-headers` and `seo` read HTTP response headers (`CSP`, `HSTS`, `X-Robots-Tag`, `Link`) with **zero** extra network requests.
- Support optional subresource blocking (`image`, `media`, `font`) when running non-visual-only jobs (when neither `axe` nor fallback screenshots are enabled).

#### [MODIFY] [`page-settle.ts`](../../services/scanner-runner/src/core/page-settle.ts)
- Install an in-page DOM/text mutation timestamp tracker *before* `waitForLoadState('networkidle')` so Playwright's `500ms` network-quiet window and the `300ms` DOM-stability window overlap instead of running sequentially (cutting the minimum settle floor on fast pages from `~1,650ms` down to `~500–550ms`, and fast-pathing `provenance.mode === 'static'` pages with no active scripts).

#### [NEW] `dom-suite-runner.ts` (in [`services/scanner-runner/src/core/`](../../services/scanner-runner/src/core/))
- Multi-scanner coordinator invoked when `SCANNER_TYPE=dom-suite` with `DOM_SUITE_SCANNERS` (comma-separated subset of `axe,link-checker,security-headers,seo`) and `DOM_SUITE_OPTIONS_JSON`:
  1. Launches **1 Playwright Chromium** (`deviceScaleFactor: 1.5` when screenshots are enabled) and hydrates auth **once** (saving `/out/.shared/storage-state.json` when `auth.mode === 'form'` so sibling `lighthouse` can reuse it without logging in a second time).
  2. Iterates pages (`concurrency: 4`) via `PageIterator`:
     - Navigates & settles each page **once**.
     - Executes active read-only scanner passes (`seo`, `security-headers`, `link-checker` DOM pass, `axe.analyze`) concurrently in isolated `try/catch` blocks **before** any screenshot style preparation.
     - Collects target selectors across **all** active scanners (`axe`, `link-checker`, `seo`), resolves bounding boxes in **one batched `page.evaluate`**, and captures **one** full-page WebP screenshot (`axe` output dir when `axe` is active, or primary scanner otherwise), attaching percentage-based `pageOverview.elements` to each scanner's page result.
     - Dispatches `link-checker` link checks and `seo` canonical/`og:image` probes through a **shared per-job HTTP validation cache** (`SharedUrlProbePool`: concurrency `12`, per-origin cap `3`, `0ms` delay on cache hits).
     - Streams page completion to every constituent `/out/<scanner>/progress.jsonl`.
  3. Runs post-page hooks (`SEOScanner` cross-page & crawler-file checks, `LinkCheckerScanner` in-flight pool drain) and writes isolated `/out/<scanner>/results.json` + `/out/<scanner>/outcome.json` per scanner.

#### [MODIFY] [`worker.ts`](../../services/scanner-runner/src/worker.ts)
- Load only the requested manifest(s) rather than validating all 5 manifests on cold start; dispatch `SCANNER_TYPE=dom-suite` to `DomSuiteRunner` while keeping standalone scanner execution identical for single-scanner runs, unit tests, and isolated retries.

#### [MODIFY] [`web-server-formatter.ts`](../../services/scanner-runner/src/core/web-server-formatter.ts) & [`output-budget.ts`](../../services/scanner-runner/src/core/output-budget.ts)
- Fix `elementsTruncated` so 0-node issues emit `false` (`nodes.length > 0 && nodes.length < nodeCount`).
- Forward `page.seo`, `page.securityHeaders`, `page.lighthouseCategories`, `issue.scope`, and `issue.remediation` into `UnifiedReportV2`.
- Replace O(N²) recursive `/out` `lstat` walks per page in `enforceOutputBudget` with O(1) incremental byte tracking + final verification on `writeResults`.

#### [MODIFY] [`axe/index.ts`](../../services/scanner-runner/src/scanners/axe/index.ts), [`page-preparation.ts`](../../services/scanner-runner/src/screenshots/axe/page-preparation.ts) & [`page-overview.ts`](../../services/scanner-runner/src/screenshots/axe/page-overview.ts)
- Narrow `waitForLoadingIndicators` to indeterminate/busy indicators (`[role="progressbar"]:not([aria-valuenow])`, `[aria-busy="true"]`) to eliminate `3,000ms` timeouts on static progress meters.
- Batch `extractContextSnippet` and `pageOverview` `boundingBox` queries into single `page.evaluate` calls (falling back to `page.locator` only when `target.length > 1` for iframes/shadow roots).
- Remove unused `querySelectorAll('*')` `getComputedStyle` pass in `page-preparation.ts`, skip `preScroll` when `scrollHeight <= viewportHeight`, and execute multi-step `preScroll` inside one in-page `page.evaluate`.

#### [MODIFY] [`lighthouse/index.ts`](../../services/scanner-runner/src/scanners/lighthouse/index.ts), [`lighthouse-invoker.ts`](../../services/scanner-runner/src/scanners/lighthouse/lighthouse-invoker.ts) & [`lighthouse/manifest.json`](../../libs/go/scannercatalog/manifests/lighthouse/manifest.json)
- Stop launching a parallel Playwright browser for page iteration and delete `renavigateAfterLighthouse`: validate each URL via `validateTargetURLForPolicy`, run `lighthouse()` directly against `this.chrome` (`chrome-launcher`), hydrate auth storage state over CDP **once** at Chrome startup (reusing shared storage state if `dom-suite` already hydrated form login, or running a 1-time Playwright login then closing Playwright before launching `chrome-launcher`).
- When `SCAN_HAS_AXE=true`, skip full-page screenshot capture in `lighthouse` and skip DOM snippet enrichment on `accessibility` audits replaced by `axe`; record per-page `lighthouseCategories` on each `PageSummary`.
- Lower `lighthouse` manifest `maxMemoryMB` from `2560` → `2048` (reflecting removal of the second Chromium instance) and bump `cpus` ceiling from `2.5` → `4.0`.

#### [MODIFY] [`link-checker/index.ts`](../../services/scanner-runner/src/scanners/link-checker/index.ts) & [`validation.ts`](../../services/scanner-runner/src/scanners/link-checker/validation.ts)
- Merge `extractLinks`, `checkEmptyLinks`, and `checkLinksWithoutText` into 1 `page.evaluate`, capturing actual `<a ...>` outerHTML snippets (`node.html`) instead of stuffing raw URLs into `node.html`.
- Replace lockstep chunks of 5 + unconditional `setTimeout(100)` with the sliding worker pool (`0ms` sleep on `linkCache` hits, per-host concurrency cap on cache misses), read cookies once per origin, reduce `REQUEST_TIMEOUT` from `10_000ms` → `5_000ms`, and skip `GET` retry when `HEAD` failed due to DNS (`ENOTFOUND` / `EAI_AGAIN`) or connect timeout (`AbortError`).
- Skip full-page screenshot capture when `SCAN_HAS_AXE=true` while retaining lightweight percentage bounding boxes so broken/empty links get visual pins on `axe`'s screenshot.

#### [MODIFY] [`security-headers/index.ts`](../../services/scanner-runner/src/scanners/security-headers/index.ts)
- Read status, redirect chain, and response headers directly from `context.navigationResponse` (eliminating the second `page.request.fetch` HTML download per page).
- Populate `PageSecuritySnapshot` (`presentHeaders`, `missingHeaders`), tag server-level header issues with `scope: "origin"`, attach stack-tabbed `remediation.snippets` (`Nginx`, `Caddy`, `Cloudflare _headers`, `Next.js`), and skip synthetic container HTTP header checks when `provenance.mode === 'static'` (still checking HTML `<meta>` / mixed-content rules if applicable).

---

### 3. Expanded `seo` Scanner Suite ([`services/scanner-runner/src/scanners/seo`](../../services/scanner-runner/src/scanners/seo))

All new checks live inside the existing `seo` scanner (`maxMemoryMB: 640`), combining fast per-page DOM/header analysis with post-iteration cross-page and origin-level checks via `SEOScanner.buildResults`.

#### [MODIFY] [`seo/index.ts`](../../services/scanner-runner/src/scanners/seo/index.ts), [`types.ts`](../../services/scanner-runner/src/scanners/seo/types.ts), [`extract.ts`](../../services/scanner-runner/src/scanners/seo/extract.ts) & [`fix-guidance.ts`](../../services/scanner-runner/src/scanners/seo/fix-guidance.ts)
- **Fix Rule Outcomes**: Return `{ passed: true, message: '' }` when a check applies and passes, reserving `null` (`'inapplicable'`) strictly for inapplicable preconditions (e.g., `images-missing-alt` when `images.length === 0`, `title-length` when `title === null`).
- **Rich Extraction**: Capture raw `<script type="application/ld+json">` text + parse errors + CSS selectors, `<link rel="canonical">` count/locations (`<head>` vs `<body>`), `<link rel="alternate" hreflang>` tags, main-document HTTP `X-Robots-Tag` and `Link` headers, DOM `nodes` (`selector`, `html`, `contextHtml`) for element-backed findings, and emit `PageSEOSnapshot` on each `PageScanResult`.
- **Post-Page Hook (`buildResults`)**:
  - Group scanned pages by origin and run origin-level checks once per origin via SSRF-safe `followValidatedRedirects`, attaching origin findings (`scope: "origin"`) to the deterministic lexicographically-first page URL per origin.
  - Run cross-page uniqueness, `hreflang` return-link, and internal link graph checks across successful pages. When `SCAN_PURPOSE=verification` or `successfulPages.length < 2`, emit `outcome: 'incomplete'` for multi-page-only rules so 1-page verification and partial diffs never falsely mark cross-page issues "fixed".

#### [NEW] `structured-data.ts` (in [`services/scanner-runner/src/scanners/seo/checks/`](../../services/scanner-runner/src/scanners/seo/checks/))
- `seo-invalid-structured-data` (`serious`): Malformed JSON in `<script type="application/ld+json">` with exact parse error and element snippet (replaces silent `catch {}` in `extract.ts`).
- `seo-malformed-schema-org` (`moderate`): Validates `@context` (`schema.org`), non-empty `@type` (supporting `@graph` arrays), and required Google Rich Result properties for `Article` / `BlogPosting` / `NewsArticle`, `Product`, `Organization`, `LocalBusiness`, `BreadcrumbList`, `FAQPage`, and `WebSite`.

#### [MODIFY] [`technical.ts`](../../services/scanner-runner/src/scanners/seo/checks/technical.ts) & [NEW] `indexing.ts` (in [`services/scanner-runner/src/scanners/seo/checks/`](../../services/scanner-runner/src/scanners/seo/checks/))
- `seo-noindex-detected` (`serious` in `production`, `disposition: "expected"` in `staging`): Detects `noindex` across `<meta name="robots">`, bot-specific `<meta name="googlebot|bingbot">`, and HTTP `X-Robots-Tag` headers (catching single-bot `googlebot` blocks that Lighthouse misses).
- `seo-conflicting-robots` (`serious`): Flags contradictory directives (`index, noindex`, `follow, nofollow`, or `<meta name="robots">` vs `X-Robots-Tag` conflict).
- `seo-invalid-canonical` (`serious`): Flags relative canonical URLs, `#fragment` canonicals, `http://` canonical on `https://` page (skipped in `static` ZIP mode), multiple conflicting `<link rel="canonical">` tags, or canonical tags placed inside `<body>`.
- `seo-canonical-target-unhealthy` (`serious`): Probes canonical target URL via shared job HTTP cache (non-static mode) and flags `4xx` / `5xx` targets, redirecting canonicals (`301` / `302`), or cross-page canonical chains/loops (`A → B → A`).
- `seo-noindex-non-self-canonical` (`moderate`): Flags pages combining `noindex` with a canonical pointing to another URL.

#### [NEW] `crawler-files.ts` (in [`services/scanner-runner/src/scanners/seo/checks/`](../../services/scanner-runner/src/scanners/seo/checks/))
- **Origin-level `robots.txt` checks**: `seo-robots-txt-missing` (`minor`), `seo-robots-txt-invalid` (`serious`, syntax/5xx/HTML-fallback detection), `seo-robots-missing-sitemap` (`minor`), and `seo-robots-blocks-indexing` (`serious` in `production`, `expected` in `staging` when `*` or `Googlebot` has `Disallow: /`).
- **Origin-level `sitemap.xml` validation & cross-check**: Fetches `Sitemap:` URLs from `robots.txt` (or `/sitemap.xml`, bounded to 5 MiB); emits `seo-sitemap-invalid` (`serious`: malformed XML, wrong namespace, non-200/HTML fallback, invalid `<lastmod>`) and `seo-sitemap-dirty-urls` (`moderate`: `<loc>` entries matching scanned pages that are `noindex`, `4xx` / `5xx`, redirecting, disallowed by `robots.txt`, or non-canonical, plus scanned indexable canonical pages missing from the sitemap).
- **AI / LLM Search Discoverability**:
  - `seo-llms-txt` (`info`): Probes `/llms.txt`; if missing, emits informational guidance; if present, validates `text/plain` or `text/markdown` content-type (catching SPA `index.html` fallbacks!), `# H1` title, `> blockquote` summary, valid link syntax, and `robots.txt` allowlist.
  - `seo-ai-crawler-blocked` (`info`): Reports when `robots.txt` or `X-Robots-Tag` blocks AI search crawlers (`GPTBot`, `OAI-SearchBot`, `ChatGPT-User`, `ClaudeBot`, `PerplexityBot`, `Google-Extended`).

#### [NEW] `cross-page.ts` & `hreflang.ts` (in [`services/scanner-runner/src/scanners/seo/checks/`](../../services/scanner-runner/src/scanners/seo/checks/)), [MODIFY] [`social.ts`](../../services/scanner-runner/src/scanners/seo/checks/social.ts), [`headings.ts`](../../services/scanner-runner/src/scanners/seo/checks/headings.ts) & [`content.ts`](../../services/scanner-runner/src/scanners/seo/checks/content.ts)
- **Cross-page uniqueness & internal linking** (deduplicated by resolved canonical URL so intentional URL aliases don't trigger false positives):
  - `seo-duplicate-title` (`serious`), `seo-duplicate-description` (`moderate`), `seo-duplicate-h1` (`minor`).
  - `seo-orphan-page` (`minor`, multi-page scans where a non-entry page receives 0 incoming internal links from other scanned pages), `seo-dead-end-page` (`minor`, 0 crawlable outgoing internal links), `seo-internal-nofollow` (`minor`), `seo-generic-link-text` (`minor`).
- **Internationalization (`hreflang`)**:
  - `seo-invalid-hreflang` (`serious`: full BCP-47 language + ISO 3166-1 alpha-2 region validation, catching `en-UK` / relative hrefs / duplicate language codes), `seo-hreflang-missing-self` (`moderate`), `seo-hreflang-missing-return-link` (`moderate` across scanned pages), `seo-hreflang-missing-x-default` (`info`).
- **Social & Headings**:
  - `seo-invalid-social-image` (`moderate`: flags relative `og:image` / `twitter:image` URLs, HTTP `4xx` / `5xx`, or non-image `Content-Type` HTML fallbacks) & `seo-incomplete-social-meta` (`minor`: missing `og:url` / canonical mismatch, `og:type`, `twitter:card`).
  - `seo-empty-headings` (`moderate`, suppressed when `axe` succeeds).
  - Generate populated copy-paste `<head>` HTML snippets (`remediation.afterCode`) using each page's actual URL/title/domain.

---

### 4. Platform API, Jobstore, Orchestrator & Aggregator ([`internal/jobstore`](../../internal/jobstore), [`services/platform-api`](../../services/platform-api), [`services/orchestrator`](../../services/orchestrator), [`services/archive-extractor`](../../services/archive-extractor))

#### [NEW] `notify.go` (in [`internal/jobstore/`](../../internal/jobstore/)) & [MODIFY] [`jobs.go`](../../internal/jobstore/jobs.go)
- Emit `pg_notify('stageflow_jobs', jobID)` inside `AdmitJob`, `BeginStage`, `UpdateScannerProgress`, `RecordScannerResult`, and `MarkTerminal`.
- Provide a shared, auto-reconnecting `JobEventListener` (`Listen(ctx)`) for both `orchestrator` and `platform-api` (falling back cleanly to a 5s safety ticker if disconnected).
- Replace `ListJobsByState(AllJobStates...)` + N+1 `loadScanners` in `reconcileDurable` with a single batch query `ListReconcilableJobs(ctx)` (`WHERE state NOT IN ('DONE','FAILED') OR cleanup_pending`).
- **Dynamic Memory-Budget Job Admission (`ClaimNextWithBudget(ctx, maxMemoryMB)`)**:
  - Compute active reserved memory across running jobs from their currently unsettled execution units (`3,584 MB` for active `dom-suite` >=2 scanners, individual manifest `MaxMemoryMB` for single-scanner units, `2,048 MB` for unsettled `lighthouse`, plus `256 MB` for active `zip` extractor).
  - Admit and claim the next `PENDING` job whenever `activeReservedMB + nextJobInitialMB <= maxMemoryMB` (default `10,240 MB`, configurable via `ORCHESTRATOR_MEMORY_BUDGET_MB`), unlocking concurrent multi-job execution and overlap as soon as `dom-suite` exits!

#### [MODIFY] [`scanner_launch_planner.go`](../../services/orchestrator/internal/podman/scanner_launch_planner.go), [`job_runtime.go`](../../services/orchestrator/internal/podman/job_runtime.go), [`containers.go`](../../services/orchestrator/internal/podman/containers.go) & [`job_budget_test.go`](../../services/orchestrator/internal/podman/job_budget_test.go)
- Add `PlanExecutionUnits(ctx, job, unsettledScanners)`:
  - Bundles 2+ unsettled DOM scanners (`attempts == 0`) into `scanner-dom-suite-<job.ID>` (`3,584 MB` RAM, `3.0` CPUs, mounts `/out/<scanner>` for each constituent scanner, `SCAN_HAS_AXE` env var), while keeping `Plan(ctx, job, scanner)` for `lighthouse`, single-scanner jobs, and Attempt 2 per-scanner fallback retries.
- Add cgroup `CPUShares` weight alongside relaxed burst `CPUQuota` so `lighthouse` uses idle cores once `dom-suite` completes.
- Cache `stageflow_data` `VolumeInfo` on `JobRuntime`, prepare job directories + write `provenance.json` **once per job** before launching containers, skip the guaranteed-404 pre-launch `InspectContainer` when absent from the reconcile snapshot, and launch execution units concurrently with `errgroup`.

#### [MODIFY] [`reconcile.go`](../../services/orchestrator/internal/orchestrator/reconcile.go) & [`files.go`](../../services/orchestrator/internal/orchestrator/files.go)
- Advance `PENDING → READY_TO_SCAN → SCANNING → reconcileScanning` (and `PENDING → EXTRACTING → StartExtractionWorker` for ZIP jobs) in a **single reconcile pass** with zero 1s multi-tick sleeps.
- Support settling all constituent scanners of `scanner-dom-suite-<job.ID>` from their individual `/out/<scanner>/outcome.json` + `results.json` files (and incrementing attempts for unsettled constituents if the suite container crashes).
- Skip `UpdateScannerProgress` DB writes when `pages_scanned` is unchanged; pass `TotalIssues` directly out of `BuildAggregatedReport` instead of re-opening/decoding `report.json`; and run `cleanupJob` (`RemovePod` + `MarkCleaned`) immediately inside `aggregate()` / `fail()` to free pod resources without waiting an extra tick.

#### [MODIFY] [`discover.go`](../../services/platform-api/internal/api/discover.go), [`security.go`](../../services/platform-api/internal/api/security.go), [`handlers_sse.go`](../../services/platform-api/internal/api/handlers_sse.go), [`job_status_response.go`](../../services/platform-api/internal/api/job_status_response.go) & [`provenance.go`](../../services/archive-extractor/internal/provenance/provenance.go)
- `discover.go`: Enable HTTP keep-alives + HTTP/2 on the per-request transport (`defer transport.CloseIdleConnections()`, preserving connect-time SSRF validation in `Dialer.Control`), crawl with bounded concurrency (`6` workers), and accept validated sitemap `<loc>` URLs up to `maxPages` without serial 30-page 5 MiB GET crawls.
- `security.go`: Deduplicate hostnames per intake batch before `LookupIPAddr`.
- `handlers_sse.go` & `job_status_response.go`: Subscribe SSE streams to the shared `JobEventListener` fan-out hub instead of 1s per-client `RepeatableRead` polling, and read `job.TotalViolations` + single-decode screenshots on `GET /api/v1/jobs/:id`.
- `provenance.go`: Set `default_wait_for: { type: "domcontentloaded" }` on static ZIP provenance.

#### [MODIFY] [`report_aggregator_aggregate.go`](../../services/orchestrator/internal/aggregate/report_aggregator_aggregate.go), [`report_aggregator_pages.go`](../../services/orchestrator/internal/aggregate/report_aggregator_pages.go), [`report_aggregator_utils.go`](../../services/orchestrator/internal/aggregate/report_aggregator_utils.go), [`report_assessment.go`](../../services/orchestrator/internal/aggregate/report_assessment.go) & [`rule_deduplication.go`](../../services/orchestrator/internal/aggregate/rule_deduplication.go)
- **Specialist SEO Deduplication (`seoReplacesIssue`)**: When `seo` completes with `Status == "success"` and unrestricted configuration, suppress overlapping Lighthouse `seo` audits (`meta-description`, `canonical`, `hreflang`, `is-crawlable`, `robots-txt`, `link-text`) so findings are never double-reported or double-penalized; also suppress `seo-empty-headings` when unrestricted `axe` succeeds, and clean up dead entries in `rule_deduplication.go`.
- **Cross-Scanner Visual Pin & Snapshot Merge**: In `mergeAggregatedPage`, keep `axe`'s screenshot image when present while **merging `PageOverview.elements`** from `link-checker`, `seo`, and `lighthouse` (deduplicated by `(issueId, elementId)`), and merge `page.Seo`, `page.SecurityHeaders`, and `page.LighthouseCategories`.
- **Origin-Scoped Deduplication & Domain Sub-Scores**:
  - Deduplicate `scope == "origin"` findings per origin (anchoring to the origin-representative page while recording affected page count in `scannerData`), preventing server-wide headers from multiplying across every page.
  - Compute `summary.CategoryScores` & `assessment.CategoryScores` (`Accessibility`, `SEO`, `Security`, `Links`, `Best Practices`) + `summary.PassedRulesCount`.
  - Add `seo-noindex-detected` and `seo-robots-blocks-indexing` to `expectedIndexingRestriction` in `report_assessment.go` for `staging` scans.

---

### 5. Web Report, SEO Previews, Offline Viewer & Print/PDF ([`clients/web`](../../clients/web))

#### [MODIFY] [`ReportHeader.tsx`](../../clients/web/app/components/report/ReportHeader.tsx), [`ScoreExplainer.tsx`](../../clients/web/app/components/report/ScoreExplainer.tsx), [`FixTheseFirst.tsx`](../../clients/web/app/components/report/FixTheseFirst.tsx) & [`project.tsx`](../../clients/web/app/routes/project.tsx)
- Display **Domain Sub-Score cards/pills** (`Accessibility`, `SEO`, `Security`, `Links`) alongside the overall score gauge and a `"✓ N checks passed"` coverage pill.
- Make Triage pills (`Actionable`, `Needs review`, `Expected`) and Domain Sub-Score pills click through to `IssuesView` with active filter state.
- Balance `FixTheseFirst` ranking so origin-wide configuration items don't crowd out critical/serious element and page defects, and mount `ScoreHistory` inside individual project workspaces (`project.tsx`).

#### [NEW] `SeoPreviewPanel.tsx` (in [`clients/web/app/components/report/`](../../clients/web/app/components/report/)) & [MODIFY] [`PagesView.tsx`](../../clients/web/app/components/report/PagesView.tsx), [`ReportView.tsx`](../../clients/web/app/components/report/ReportView.tsx) & [`ReportSectionNav.tsx`](../../clients/web/app/components/report/ReportSectionNav.tsx)
- Add an interactive **SEO & Previews** panel (accessible from `ReportSectionNav` when `seo` data is present and per-page from `PagesView`) featuring:
  - **Google SERP Snippet Preview** (Desktop & Mobile tabs with live pixel/character truncation indicators and canonical/robots status badges).
  - **Social Share Card Preview** (Open Graph / X card preview rendering `og:image`, `og:title`, `og:description`, and flagging missing/broken/relative tags visually).
  - **Heading Outline (`H1–H6` tree)** highlighting missing/multiple `H1`s and skipped levels, plus **Structured Data & Crawler File** status badges and **Security Header Scorecard** (`present` vs `missing`).
- Upgrade `PagesView` cards with per-page Lighthouse/domain badges, SVG pin overlays on thumbnails, and direct `"View page findings"` filter links.

#### [MODIFY] [`IssueDetailModal.tsx`](../../clients/web/app/components/report/IssueDetailModal.tsx), [`IssueEvidenceSection.tsx`](../../clients/web/app/components/report/IssueEvidenceSection.tsx), [`VisualReviewPanel.tsx`](../../clients/web/app/components/report/VisualReviewPanel.tsx), [`VerifyContrastTab.tsx`](../../clients/web/app/components/report/verify/VerifyContrastTab.tsx) & [`contextual-fix.ts`](../../clients/web/app/lib/report/contextual-fix.ts)
- **Unlock 1-Click Fix Verification**: Remove `&& canVerifyContrast` in `IssueDetailModal.tsx` so `"Verify this fix"` works for every supported scanner (`axe`, `lighthouse`, `seo`, `security-headers`, `link-checker`) on live reports.
- **Fix `VisualReviewPanel` Empty State**: Auto-select `"Page-level"` tab whenever a page has `0` pinned findings and `> 0` page-level/origin findings.
- **Unified Evidence & Domain Metadata**:
  - Merge redundant single-item `Occurrence` tab into `Evidence`, displaying `ancestorPath` DOM breadcrumbs, `html`, expandable **`contextHtml` (`<!-- TARGET -->` highlighted)**, and rich structured `scannerData` cards for `seo` (length meters, duplicate peer URLs, JSON-LD errors, missing OG tags), `security-headers` (header value, cookie flags, mixed-content URLs), and `link-checker` (HTTP status badge, multi-hop redirect chain visualizer).
  - Replace `"WCAG standard: Not WCAG-mapped"` on non-accessibility issues with domain-native standard badges (`Google Search / Schema.org`, `OWASP / MDN Header`, `HTTP / Crawlability`, `Scope: Origin-wide`), collapse empty `ReviewNotesPanel` behind `+ Add review note`, and add a **`Copy as Markdown`** button for GitHub/Linear/Jira issues.
- **Actionable Code Fixes & Contrast Swatches**:
  - Render copyable **Before / After HTML diffs** and **stack-tabbed server config snippets** (`remediation` + client-side `contextual-fix.ts` fallback for legacy v2.2 reports).
  - Compute and display **nearest-passing AA (`4.5:1` / `3:1`) and AAA (`7:1`) hex color suggestions** preserving hue/lightness direction with 1-click Copy in both `Fix` and `Verify contrast` tabs.

#### [MODIFY] [`filters.ts`](../../clients/web/app/lib/report/filters.ts), [`IssueFilterSidebar.tsx`](../../clients/web/app/components/report/IssueFilterSidebar.tsx), [`issue-kind.ts`](../../clients/web/app/lib/report/issue-kind.ts), [`OfflineAudit.tsx`](../../clients/web/app/offline/OfflineAudit.tsx), [`portable-audit.ts`](../../clients/web/app/lib/portable-audit.ts) & [NEW] `print.css` (in [`clients/web/app/styles/`](../../clients/web/app/styles/))
- Expand search to match selectors, `html` / `contextHtml`, `howToFix`, and `scannerData` values; add **Disposition** (`Actionable`, `Needs review`, `Expected`) and **Review Verdict** filters; map raw category tokens to clean human labels; and fix `IssueKind` classification for `link-checker` URL findings and `origin`-scoped findings.
- Add `ThemeToggle` and clean offline system-font fallback (eliminating offline CSP font warnings) to `OfflineAudit.tsx` / `portable-audit.ts`.
- Add `@media print` stylesheet (`print.css`) + `"Print / Save PDF"` button that expands executive summary, domain sub-scores, SEO/security cards, and grouped findings cleanly without sticky-header collisions or clipped scrollbars.

---

### 6. CLI Terminal, GitHub Markdown, Diff & SARIF ([`clients/cli`](../../clients/cli))

#### [MODIFY] [`filter.go`](../../clients/cli/internal/render/filter.go), [`report_flags.go`](../../clients/cli/internal/render/report_flags.go) & [`output_format.go`](../../clients/cli/internal/render/output_format.go)
- Fix normalized `--category` matching (`accessibility` matches `wcag*`, `accessibility`, `best-practice` from `axe`; `seo` matches `seo`, `meta`, `headings`, `social`, `technical`, `content`, `images`, `structured-data`, `indexing`, `i18n`, `crawler-files`; `security` matches `security*`; `links` matches `links`).
- Unhide `--severity`, `--category`, `--summary-only` on `stageflow scan`, and add `--scanner`, `--page`, and `--format sarif` (SARIF 2.1.0 output for GitHub Code Scanning upload).

#### [MODIFY] [`report_output.go`](../../clients/cli/internal/render/report_output.go), [`report_output_markdown.go`](../../clients/cli/internal/render/report_output_markdown.go), [`diffrender.go`](../../clients/cli/internal/diffrender/diffrender.go) & [NEW] `report_output_sarif.go` (in [`clients/cli/internal/render/`](../../clients/cli/internal/render/))
- **Terminal (`report_output.go`)**: Add TTY-aware ANSI color/bold/dim formatting (`NO_COLOR` & `--no-color` respected), domain sub-scores line, scanner status/timing table, rule-grouped findings (no 24× duplicate header spam), and clean formatted `ScannerData` highlights instead of raw `json.MarshalIndent` dumps.
- **Markdown & CI Step Summary (`report_output_markdown.go`)**: Add an idempotent `<!-- stageflow-report -->` marker, Domain Sub-Scores + Lighthouse Categories table, Scanner Coverage table, separated `Actionable Findings` vs `Needs Manual Review` vs `Expected (Staging)` sections, collapsible `<details>` blocks with affected pages and code/config fix snippets, and passed-checks count.
- **Diff (`diffrender.go`)**: Render **Fixed findings** (`env.Fixed`) in both text and Markdown outputs alongside **New regressions** (`env.New`), include category score deltas, and format Markdown regressions as scannable GFM tables/cards with `howToFix` and report links.

---

### 7. Wave 2 — Dedicated Standalone SEO Scanners & Core Web Vitals (8-Scanner Catalog)

Expand StageFlow's selectable scanner catalog from **5 → 8 first-class scanners** (all bundled inside `scanner-dom-suite` so running all 7 Playwright DOM scanners together adds zero extra Chromium browsers) and enable Lighthouse **Core Web Vitals**:

- **`schema-seo` (*Rich Results & Schema.org*)** — [`libs/go/scannercatalog/manifests/schema-seo/manifest.json`](../../libs/go/scannercatalog/manifests/schema-seo/manifest.json):
  - Deep Google Rich Result & Schema.org entity validation (`LocalBusiness`, `Service`, `FAQPage`, `BreadcrumbList`, `ImageObject`, `Product`, `Article`, `Organization`), storefront vs service-area `streetAddress`/`postalCode` & `priceRange`, E.164 international phone numbers, `sameAs` entity authority links, `ImageObject` license `#fragment` anchor verification, and cross-page `@id` entity graph integrity.
- **`marketing-seo` (*Local & Marketing SEO*)** — [`libs/go/scannercatalog/manifests/marketing-seo/manifest.json`](../../libs/go/scannercatalog/manifests/marketing-seo/manifest.json):
  - Real Chromium Canvas-measured Google SERP pixel-width truncation (`580px` title / `920px` description), local NAP & clickable `tel:` / `mailto:` / conversion CTA checks (`tel:` vs JSON-LD phone consistency), cross-page generic `og:image` reuse on pages with unique content imagery, URL slug ↔ `<title>` ↔ `<h1>` ↔ opening copy alignment, above-the-fold hero LCP (`loading="lazy"` / `fetchpriority="high"`) & `<img>` `width`/`height` CLS checks, and `<main>` internal link anchor diversity.
- **`sitemap-seo` (*Sitemap & Image-Sitemap*)** — [`libs/go/scannercatalog/manifests/sitemap-seo/manifest.json`](../../libs/go/scannercatalog/manifests/sitemap-seo/manifest.json):
  - Deep origin-level audit of `sitemap.xml`, `<sitemapindex>`, and Google Image Sitemap (`xmlns:image` `<image:loc>`, `<image:title>`, `<image:caption>`), probing `<loc>` and `<image:loc>` HTTP status & `image/*` `Content-Type`, canonical mismatches, missing scanned indexable pages, deprecated `<priority>`/`<changefreq>` tags, and uniform boilerplate `<lastmod>` timestamps.
- **Core Web Vitals in `lighthouse`** — [`libs/go/scannercatalog/manifests/lighthouse/manifest.json`](../../libs/go/scannercatalog/manifests/lighthouse/manifest.json):
  - Enable `performance` alongside `accessibility`, `best-practices`, and `seo` by default; record `PageCoreWebVitals` (`lcpMs`, `cls`, `tbtMs`, `fcpMs`, `speedIndexMs`, `ttfbMs`) on `PageSummary.coreWebVitals` and `"performance"` in `DomainCategory`; and surface Core Web Vitals cards across Web and CLI reports.

---

## Phased Execution Order

1. **Phase 1 — Contract Schema (`v2.3.0`)**: Update `unified-report.v2.schema.json`, regenerate Go & TypeScript contract types via `devtools/scripts/generate-contracts.sh`, and update schema validation tests.
2. **Phase 2 — Scanner Speedups, `dom-suite` Runner & Expanded SEO Suite (`services/scanner-runner`)**: Implement DNS cache, single `context.route` header capture, overlapped `page-settle`, `LighthouseScanner` single-browser & no-duplicate-screenshot fast-path, `LinkCheckerScanner` sliding pool, `SecurityHeadersScanner` single-navigation + `PageSecuritySnapshot`, `DomSuiteRunner`, and the full expanded `seo` check suite + unit/integration tests.
3. **Phase 3 — Orchestrator, Jobstore `LISTEN/NOTIFY`, Dynamic Memory Admission, Discovery & Aggregator (`Go services`)**: Implement `pg_notify` + shared listeners, dynamic memory-budget `ClaimNext`, zero-sleep reconcile + parallel `PlanExecutionUnits` (`dom-suite`), fast concurrent `discover.go`, and `Aggregator` v2.3 (`seoReplacesIssue` dedup, merged `PageOverview.elements`, `origin` scope dedup, `categoryScores`).
4. **Phase 4 — Web Report, SEO Previews, Offline Viewer & Print/PDF (`clients/web`)**: Build Domain Sub-Scores, `SeoPreviewPanel` (SERP + Social Card + Heading Outline), merged visual pins, rich `Evidence` + `contextHtml` + `scannerData` cards, copyable code/config diffs, contrast hex suggestions, unlocked `"Verify this fix"`, enhanced filters, Offline dark-mode/font polish, and `print.css`.
5. **Phase 5 — CLI Overhaul, SARIF Export & Golden/Quality Gate Alignment (`clients/cli`, `qa/`, `devtools/`)**: Fix CLI `--category` & add `--scanner` / `--page` / `--format sarif`, upgrade Terminal/Markdown/Diff renderers, update intentional golden fixtures, and run the full quality & dead-code gates.

---

## Verification Plan

### Automated Tests

```bash
# 1. Contract schema generation, drift check, and contract package validation
./devtools/scripts/generate-contracts.sh
./devtools/scripts/check-contracts-generated.sh
(cd libs/contracts/report && bun run build:prepared && bun run typecheck)

# 2. Scanner-runner lint, strict typecheck, runtime smoke, and Vitest suite
(cd services/scanner-runner && bun run ci)

# 3. Go build and full race-enabled test suite
go build ./...
go test -race ./...
go test -race -tags integration ./services/archive-extractor/...

# 4. Web client formatting, lint, strict types, Vitest tests, builds, and Playwright E2E
(cd clients/web && bun run ci)
just web-e2e

# 5. Dead-code, shell, and documentation link gates
node devtools/scripts/check-markdown-links.mjs
just dead-code
just shell-tests
```

### Manual Verification

1. **Web & Demo Report UX**: Run `cd clients/web && bun run dev` and inspect `/demo` and `/projects` (Domain Sub-Scores, **SEO & Previews** SERP/Social/Heading cards, merged screenshot pins, `contextHtml`, `scannerData` cards, copyable fixes, contrast hex swatches, `"Verify this fix"`, Offline HTML dark/light theme, and `Ctrl/Cmd+P` PDF output).
2. **CLI & CI Markdown**: Run `stageflow scan` with `--category seo`, `--category security`, `--format markdown`, `--format sarif`, and `stageflow diff ... --format markdown` to confirm filter accuracy, ANSI terminal styling, fixed-issues listing, and PR/Step Summary tables.
3. **End-to-End Scan Speed**: Run a multi-page URL scan and verify `scanner-dom-suite-<jobId>` + `scanner-lighthouse-<jobId>` launch immediately in parallel with zero multi-tick delays and measure total wall-clock scan duration.
