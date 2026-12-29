# Wave 3 Plan: Deeper SEO Suite, Full-Site Utility (100+ Pages) & Behavioral Test Expansion

> [!NOTE]
> **Historical design plan.** Pillar 1 (the `content-seo` scanner and Wave 3 SEO/link rules), Pillar 2 capacity increases (`100` hosted / `250` self-hosted pages), and Pillar 3 behavioral tests were implemented; several planned CLI power-user flags mentioned below (`--sitemap`, `--max-pages`, `--include`/`--exclude`, `-o`/`--output`, `--baseline`, `--format ai-prompt`, `stageflow.yaml`) remain unimplemented. See [docs/cli.md](../cli.md) for the live CLI surface.

[Overview](../../README.md) · [Wave 1 & 2 Plan](reports-speed-seo-plan.md) · [Architecture](../architecture.md) · [CLI](../cli.md)

## Empirical Baseline: Complete 38-Page Audit of an Example Site (`https://www.example-site.example`)

Scanning all **38 URLs** from `https://www.example-site.example/sitemap.xml` across all 8 active scanners (two batched runs covering pages `1–25` and `/` + pages `26–38`, **6,985 checks passed**) surfaced both actionable site findings and concrete StageFlow engine upgrades:

### A. Full-Site Findings on the 38-Page Dogfood Site
- **Core Web Vitals (`lighthouse`)**: All 38 pages pass in the **Good** tier (`LCP 124–386 ms`, slowest `/brands/partner-a` at `386 ms`; `CLS 0.00` on 37/38 pages and `0.0038` on `/services`; `TBT 0–13.5 ms`; `TTFB 30–255 ms`).
- **SERP Meta Description Pixel Overflow (`marketing-seo`)**: **35 of 38 pages** render at `921.5px–1,022.5px` in `14px Arial` (exceeding Google's `920px` desktop snippet budget), even though 37/38 pass naive `<= 160`-char checks.
- **Boilerplate Social Card Reuse (`marketing-seo`)**: **10 landing pages** (`/services/fiber-optics`, `/services/fire-alarm`, `/industries`, `/work`, `/about`, `/partners`, `/subcontractors`, `/quote`, `/faq`, `/privacy`) reuse generic `site-social-card.png` despite pages like `/services/fiber-optics`, `/about`, and `/partners` having unique field photos.
- **Slug ↔ `<title>` / `<h1>` / Intro Alignment (`marketing-seo` & `seo`)**: **13 pages** omit primary slug keywords from `<title>`/`<h1>`/opening copy (`/services/video-surveillance`, `/industries/automotive`, `/industries/industrial-logistics`, `/industries/multi-residential`, `/partners`, `/industries`, `/services`, `/work`), `/privacy` has a 29-char `<title>`, and `/services/gate-barrier-systems` has a 62-char `<title>`.
- **Schema.org / Rich Results (`schema-seo`)**: Shared layout `LocalBusiness` omits `streetAddress`/`postalCode`, `priceRange`, and `sameAs`; uses `"(555) 010-0199"` instead of E.164 `"+1-555-010-0199"`; and nested `hasOfferCatalog` `Service` items omit `description`, `provider`, and `areaServed`.
- **Origin Redirects, Sitemap & `llms.txt` Hygiene**:
  - `http://example-site.example/` takes **2 redirect hops** (`http://example-site.example/` → `308 https://example-site.example/` → `308 https://www.example-site.example/`) instead of 1 direct hop.
  - `sitemap.xml` uses uniform build-stamped `<lastmod>2026-12-02</lastmod>` + `<priority>` across all 38 `<url>` entries.
  - `llms.txt` links to `https://www.example-site.example/quote#for=service` and `/sitemap.xml` while omitting `/privacy`.
- **CSP & Asset Delivery (`lighthouse`)**: `errors-in-console` on **all 38 pages** (analytics script blocked by `script-src 'self'`), `image-delivery-insight` on **29/38 pages**, and `forced-reflow-insight` on `/services/alarm-systems`.

### B. StageFlow Engine Friction Discovered During the 38-Page Dogfood Run
1. **25-Page Hosted Cap Split the Site in Two**: `PLATFORM_API_MAX_PAGES=25` in [`infra/quadlets/stageflow-platform-api.container.in`](../../infra/quadlets/stageflow-platform-api.container.in) + `MAX_SCAN_PAGES = 25` in [`clients/web/app/lib/scan-policy.ts`](../../clients/web/app/lib/scan-policy.ts) cut off 13 critical pages (`/about`, `/quote`, `/faq`, `/partners`, `/subcontractors`, `/privacy`, and 7 `/brands/*` pages).
2. **False `auth-wall-detected` × 7 Scanners on `/subcontractors`**: `/subcontractors` is an `86 KB` public onboarding landing page containing a trade-roster signup form (`autocomplete="new-password"`, `contactName`, `companyName`, `phone`) with `final_url === requested_url`, yet [`services/scanner-runner/src/core/auth-wall.ts`](../../services/scanner-runner/src/core/auth-wall.ts) treated `<input type="password">` as a login wall and emitted 7 duplicate `auth-wall-detected` issues across all 7 DOM scanners.
3. **Global Layout `@id` Schema Multiplication**: Because `LocalBusiness` (`@id: "https://www.example-site.example/#business"`) is in the shared `<head>` layout, 5 missing properties spawned `5 × 38 = 190` findings instead of rolling up identical site-wide `@id` entities (`scope: "origin"`).
4. **CLI `--format json` Silently Truncated at `DefaultMaxIssues = 200`**: Dropped issues `#201–#448` on Batch 1 and causes `stageflow diff` to reject the saved baseline unless `--max-issues 0` is manually passed.
5. **Precision Gaps**: `apple-touch-icon.png` appeared in `candidatePageImages`, `/faq` didn't match `"Frequently asked questions"`, `seo-title-length`/`seo-description-length` weren't suppressed when `marketing-seo` pixel checks ran, [`clients/web/app/components/report/SeoPreviewPanel.tsx`](../../clients/web/app/components/report/SeoPreviewPanel.tsx) checked only Lighthouse's `robots-txt` ID, [`clients/web/app/offline/OfflineAudit.tsx`](../../clients/web/app/offline/OfflineAudit.tsx) omitted `sourceUrlMode="label"`, and [`services/scanner-runner/src/core/dom-suite-runner.ts`](../../services/scanner-runner/src/core/dom-suite-runner.ts) blocked `image` loading whenever `axe` was omitted.

---

## Pillar 1: More SEO Capabilities (9th Scanner `content-seo` + 17 New Rules + Precision Fixes)

### 1.1 New Standalone Selectable Scanner: `content-seo` (*Content, Authority & Link Graph SEO*)
- **Manifest & Memory Budget**:
  - Add `content-seo` (`maxMemoryMB: 512`, `categories: ["seo"]`, `aliases: ["content", "link-graph", "eeat"]`, `exportName: "ContentSEOScanner"`).
  - Rebalance worst-case isolated fallback budgets in [`libs/go/scannercatalog/manifests/seo/manifest.json`](../../libs/go/scannercatalog/manifests/seo/manifest.json) (`640 → 512`), [`libs/go/scannercatalog/manifests/security-headers/manifest.json`](../../libs/go/scannercatalog/manifests/security-headers/manifest.json) (`640 → 512`), and [`libs/go/scannercatalog/manifests/link-checker/manifest.json`](../../libs/go/scannercatalog/manifests/link-checker/manifest.json) (`2048 → 1792`) so `256 + sum(9 manifests) = 10,112 MB <= 10,240 MB`.
- **7 Rules in `content-seo`**:
  1. `content-seo-thin-main-copy` (`moderate`, `page`): Editorial `<main>` / `<article>` word count excluding header/nav/footer/form chrome (`< 150` words).
  2. `content-seo-near-duplicate-pages` (`serious`, `page`): Deterministic 4-word shingle Jaccard similarity across normalized `<main>` copy (`>= 80%` doorway/city-swap similarity).
  3. `content-seo-keyword-cannibalization` (`minor`, `page`): Distinct canonical pages competing with near-identical normalized `<title>` + `<h1>` primary keyword stems.
  4. `content-seo-crawl-depth` (`minor`, `page`): BFS internal link distance from `/` flagging indexable pages at `>= 4` clicks.
  5. `content-seo-chrome-only-orphan` (`minor`, `page`): Commercial `/services/*`, `/industries/*`, `/brands/*`, `/solutions/*`, `/locations/*`, or `Service`/`Product` pages with `0` contextual `<main>` incoming links across `>= 5`-page scans.
  6. `content-seo-image-weight-and-format` (`moderate`, `element`): Zero-Lighthouse `PerformanceResourceTiming` + DOM geometry audit flagging `> 100 KB` legacy PNG/JPEG assets, `> 2.2x` intrinsic oversize without `srcset`/`sizes`, and raw camera/UUID filenames (`IMG_1234.jpg`) or filename-stuffed `alt` text.
  7. `content-seo-trust-and-nap-consistency` (`minor`, `origin`): Verifies Privacy + About/Contact reachability and cross-page NAP phone/email consistency across all scanned pages vs JSON-LD.

### 1.2 New Technical, AI-Search, SERP Icon, Conversion & Schema Rules Across Existing Scanners
- **In `seo` ([`services/scanner-runner/src/scanners/seo`](../../services/scanner-runner/src/scanners/seo))**:
  8. `seo-origin-canonicalization` (`serious`, `origin`): Probes `http://apex`, `http://www`, `https://apex`, `https://www` to flag multi-hop origin redirect chains, `302` protocol upgrades, or split-host `200 OK` duplicates.
  9. `seo-trailing-slash-consistency` (`minor`, `origin`): Flags mixed trailing-slash canonicals or duplicate `200 OK` slash variants.
  10. `seo-internal-link-redirects` (`minor`, `element`): Flags internal `<a href>` links triggering 1–2 hop `301`/`302` redirects or pointing to non-canonical URLs.
  11. `seo-crawl-budget-hygiene` (`moderate`, `page`): Flags uncompressed `> 10 KB` HTML responses or main-document `TTFB > 1500 ms`.
  12. `seo-serp-site-icon` (`moderate`, `origin`): Validates Google Search SERP favicon rules (`>= 48×48px` square / `<svg viewBox>`, HTTP 200 `image/*`, `robots.txt` allowlist, `apple-touch-icon`, Web App Manifest icons).
  13. `seo-social-image-metadata` (`minor`, `page`): Validates `og:image` dimensions (`>= 600×315`, recommended `1200×630`, non-SVG) and `og:image:width`/`height`/`alt`.
  14. `seo-llms-txt-links-and-coverage` (`minor`, `origin`): Verifies every Markdown link target inside `/llms.txt` resolves (`200`, non-`noindex`, valid `#fragment`) and checks depth-1 page coverage.
- **In `link-checker` ([`services/scanner-runner/src/scanners/link-checker`](../../services/scanner-runner/src/scanners/link-checker))**:
  15. `link-checker-broken-fragment` (`moderate`, `element`): Validates same-page `#id` and cross-page `/path#id` anchor targets across all scanned pages.
- **In `marketing-seo` ([`services/scanner-runner/src/scanners/marketing-seo`](../../services/scanner-runner/src/scanners/marketing-seo))**:
  16. `marketing-seo-lead-form-friction` (`moderate`, `element`): Audits lead/quote `<form>` inputs (`type="email"|"tel"`, `autocomplete`, submit plumbing, `> 7` required fields).
- **In `schema-seo` ([`services/scanner-runner/src/scanners/schema-seo`](../../services/scanner-runner/src/scanners/schema-seo))**:
  17. `schema-seo-review-snippet-policy` (`serious`, `element`): Flags prohibited self-serving `AggregateRating`/`Review` on `LocalBusiness`/`Organization` and invalid rating bounds.
  18. `schema-seo-geo-and-contactpoint` (`minor`, `element`): Validates `GeoCoordinates`, `GeoCircle`, `ContactPoint`, and `WebSite` `SearchAction` `{search_term_string}` templates.

### 1.3 Dogfood Precision & Deduplication Fixes
- Fix signup/onboarding false-positive in [`services/scanner-runner/src/core/auth-wall.ts`](../../services/scanner-runner/src/core/auth-wall.ts) (`autocomplete="new-password"` / registration fields + public `<main>` content when `finalUrl === requestedUrl`) and deduplicate `auth-wall-detected` per page in [`services/orchestrator/internal/aggregate/report_aggregator_aggregate.go`](../../services/orchestrator/internal/aggregate/report_aggregator_aggregate.go).
- Roll up identical site-wide `@id` JSON-LD findings (`>= 3` pages) to `scope: "origin"` in [`services/scanner-runner/src/scanners/schema-seo/post-page.ts`](../../services/scanner-runner/src/scanners/schema-seo/post-page.ts).
- Suppress `seo-title-length` / `seo-description-length` when unrestricted `marketing-seo` runs; filter icons/`< 400px` images from `candidatePageImages`; add acronym expansion (`faq`, `cctv`, `hvac`, `av`, `b2b`) to `slug-topic-alignment`; and match `seo-robots-*` in [`clients/web/app/components/report/SeoPreviewPanel.tsx`](../../clients/web/app/components/report/SeoPreviewPanel.tsx).

---

## Pillar 2: Full-Site Capacity (100+ Pages) & CLI / Web Workflow Utility

1. **Full-Site Single-Job Capacity (`25 → 100` Hosted / `250` Self-Hosted)**:
   - Raise `PLATFORM_API_MAX_PAGES` to `100` in [`infra/quadlets/stageflow-platform-api.container.in`](../../infra/quadlets/stageflow-platform-api.container.in) and `MAX_SCAN_PAGES = 100` in [`clients/web/app/lib/scan-policy.ts`](../../clients/web/app/lib/scan-policy.ts), and raise self-hosted max to `250` across [`services/platform-api/cmd/server/config.go`](../../services/platform-api/cmd/server/config.go), [`services/platform-api/internal/api/handlers_jobs_url_submit.go`](../../services/platform-api/internal/api/handlers_jobs_url_submit.go), [`services/orchestrator/internal/orchestrator/reconcile.go`](../../services/orchestrator/internal/orchestrator/reconcile.go), and [`services/orchestrator/internal/orchestrator/files.go`](../../services/orchestrator/internal/orchestrator/files.go).
   - Upgrade [`services/platform-api/internal/api/discover.go`](../../services/platform-api/internal/api/discover.go) (`120` HTML fetches, depth `4`, `25` child sitemaps, non-fatal 404 candidate warnings) and raise `sitemap-seo` probe caps (`15` child sitemaps, `100` `<loc>` probes, `60` `<image:loc>` probes).
   - Scale `dom-suite` output budget to `384 MiB` with `maxHeight: 16_000` CSS px on full-page WebP screenshots, keep images loaded when `marketing-seo`/`content-seo`/`seo` run without `axe`, and expose `ORCHESTRATOR_SCAN_TIMEOUT` (`45m` default).
2. **CLI Power-User Flags & `stageflow.yaml`**:
   - Add `--sitemap [url]`, `--max-pages <N>`, `--include` / `--exclude <glob>`, `-o / --output <path>` (repeatable multi-format writer while keeping terminal summary on stdout), automatic `MaxIssues = 0` on JSON/SARIF, `--baseline <file.json>` inline diff on `scan`, multi-page path replay on `stageflow diff baseline.json <origin>`, and declarative `stageflow.yaml` project config support.
3. **Copy / Export AI Fix Prompts**:
   - Add `--format ai-prompt` (and `-o fixes.prompt.md`) in CLI plus **"Copy AI Fix Prompt"** / **"Download JSON"** / **"Download AI Fix Markdown"** actions in [`clients/web/app/components/report/IssuesView.tsx`](../../clients/web/app/components/report/IssuesView.tsx), [`clients/web/app/components/report/SeoPreviewPanel.tsx`](../../clients/web/app/components/report/SeoPreviewPanel.tsx), [`clients/web/app/components/report/PagesView.tsx`](../../clients/web/app/components/report/PagesView.tsx), and [`clients/web/app/components/report/ReportJobActions.tsx`](../../clients/web/app/components/report/ReportJobActions.tsx).

---

## Pillar 3: High-Signal Behavioral & Integration Test Expansion

1. **Real-Browser & SSRF Scanner Integration Tests (`services/scanner-runner/tests/integration/`)**:
   - `seo-scanners-real-browser.test.ts`: Real Playwright Chromium + local `node:http` fixture server running full `scanner.run()` across all 5 SEO scanners + SSRF blocked-listener proof (`0` hits to forbidden loopback/metadata targets) + public signup form vs login auth-wall regression test.
   - `dom-suite-real-browser.test.ts`: All 8 real DOM scanner classes in `DomSuiteRunner` (1 navigation/page, shared `linkCache`, shared WebP + secondary bounding-box projection, 1-scanner crash isolation, SEO-only image loading, and `Ajv` schema validation).
   - Expand [`services/scanner-runner/tests/integration/specialist-rule-coverage.test.ts`](../../services/scanner-runner/tests/integration/specialist-rule-coverage.test.ts) → Go aggregator golden contract round-trip for all 5 SEO scanners + `CoreWebVitals`.
2. **Go Backend & CLI Behavioral Tests**:
   - New `v23_seo_diff_test.go` in [`libs/go/diff/`](../../libs/go/diff/) (`element`/`page`/`origin` SEO diffing, `'incomplete'` cross-page rule guard against false `"Fixed"`, 5-vs-9 scanner baseline compatibility).
   - 9-scanner `dom-suite` OOM partial fallback → Attempt 2 isolated recovery in [`services/orchestrator/internal/orchestrator/reconcile_test.go`](../../services/orchestrator/internal/orchestrator/reconcile_test.go) & Attempt 2 memory expansion / ZIP / FIFO tests in [`internal/jobstore/jobs_test.go`](../../internal/jobstore/jobs_test.go).
   - `> 50`-page multi-child `<sitemapindex>` discovery + 100-page job submission + CLI E2E tests (`--sitemap`, `-o`, `--baseline`, `stageflow.yaml`, `--format ai-prompt` / `sarif`).
3. **Web Playwright E2E & Offline Zero-Network Suite (`clients/web/e2e/`)**:
   - `playground.spec.ts` (9-scanner grouped rack & discovery intake), `seo-cwv-report.spec.ts` (`CoreWebVitalsStrip`, `SeoPreviewPanel` tabs → `IssueDetailModal`, `"Copy AI Fix Prompt"`), expanded [`clients/web/e2e/verification.spec.ts`](../../clients/web/e2e/verification.spec.ts), and [`clients/web/e2e/offline-audit.spec.ts`](../../clients/web/e2e/offline-audit.spec.ts) (`sourceUrlMode="label"` in `OfflineAudit.tsx`, `networkRequests === []` on offline `SEO & Previews`).
