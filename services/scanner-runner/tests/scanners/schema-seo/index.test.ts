import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type {
	Provenance,
	ScanContext,
	ScannerConfig,
	ScannerLogger
} from '../../../src/core/types';
import { SchemaSEOScanner } from '../../../src/scanners/schema-seo';

vi.mock('../../../src/core/page-settle', () => ({
	waitForPageSettled: vi.fn().mockResolvedValue(undefined)
}));

const createMockLogger = (): ScannerLogger => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn()
});

const baseConfig: ScannerConfig = {
	jobId: 'schema-seo-test',
	provenancePath: '/tmp/provenance.json',
	resultsDir: '/tmp/results',
	scannerName: 'schema-seo',
	concurrency: 2,
	maxRetries: 1,
	browser: {
		headless: true,
		args: [],
		defaultViewport: { width: 1280, height: 720 },
		deviceScaleFactor: 1,
		defaultTimeout: 30_000,
		pageLoadTimeout: 15_000
	}
};

function makeContext(page: Page, pageId: string, url: string): ScanContext {
	return {
		page,
		context: page.context(),
		pageEntry: { id: pageId, url, path: new URL(url).pathname },
		resultsDir: '/tmp/results',
		config: baseConfig,
		logger: createMockLogger()
	};
}

describe('SchemaSEOScanner', () => {
	let browser: Browser;

	beforeAll(async () => {
		browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
	});

	afterAll(async () => {
		await browser.close();
	});

	it('detects invalid JSON-LD syntax, incomplete LocalBusiness address/recommended fields, non-E.164 phones, and missing sameAs', async () => {
		const ctx = await browser.newContext();
		const page = await ctx.newPage();
		try {
			await page.setContent(`<!doctype html>
<html lang="en">
<head>
  <title>MNB Security Services</title>
  <script id="broken-ld" type="application/ld+json">{ "@context": "https://schema.org", "@type": "WebSite", }</script>
  <script id="biz-ld" type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "ProfessionalService",
    "@id": "https://www.mnbsecurity.com/#business",
    "name": "MNB Security",
    "url": "https://www.mnbsecurity.com/",
    "telephone": "(647) 995-4215",
    "address": {
      "@type": "PostalAddress",
      "addressLocality": "Toronto",
      "addressRegion": "ON",
      "addressCountry": "CA"
    }
  }
  </script>
</head>
<body><h1>MNB Security</h1></body>
</html>`);

			const scanner = new SchemaSEOScanner();
			const res = await scanner.scanPage(
				makeContext(page, 'home', 'https://www.mnbsecurity.com/'),
				{ skipSettle: true }
			);

			expect(res.success).toBe(true);
			const byRule = new Map(res.issues.map((i) => [i.id, i]));

			const syntaxIssue = byRule.get('schema-seo-jsonld-syntax');
			expect(syntaxIssue?.severity).toBe('serious');
			expect(syntaxIssue?.category).toBe('structured-data');
			expect(syntaxIssue?.metadata?.nodes).toBeDefined();

			const addressIssue = byRule.get('schema-seo-localbusiness-address');
			expect(addressIssue?.severity).toBe('moderate');
			expect(addressIssue?.description).toContain('streetAddress');
			expect(addressIssue?.description).toContain('postalCode');
			expect(addressIssue?.remediation?.afterCode).toContain('streetAddress');
			expect(addressIssue?.remediation?.afterCode).toContain('postalCode');

			const recommendedIssue = byRule.get('schema-seo-localbusiness-recommended');
			expect(recommendedIssue?.severity).toBe('minor');
			expect(recommendedIssue?.description).toContain('priceRange');
			expect(recommendedIssue?.description).toContain('openingHoursSpecification');

			const phoneIssue = byRule.get('schema-seo-phone-format');
			expect(phoneIssue?.severity).toBe('minor');
			expect(phoneIssue?.remediation?.beforeCode).toContain('(647) 995-4215');
			expect(phoneIssue?.remediation?.afterCode).toContain('+1-647-995-4215');

			const sameAsIssue = byRule.get('schema-seo-missing-sameas');
			expect(sameAsIssue?.severity).toBe('minor');
			expect(sameAsIssue?.remediation?.afterCode).toContain('sameAs');
		} finally {
			await ctx.close();
		}
	});

	it('resolves cross-page @id references (moderate when defined on another page, serious when undefined anywhere) and verifies cross-page ImageObject #fragment anchors', async () => {
		const ctx = await browser.newContext();
		const homePage = await ctx.newPage();
		const servicePage = await ctx.newPage();
		const workPage = await ctx.newPage();

		try {
			await homePage.setContent(`<!doctype html>
<html>
<head>
  <title>MNB Security</title>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "LocalBusiness",
        "@id": "https://www.mnbsecurity.com/#business",
        "name": "MNB Security",
        "url": "https://www.mnbsecurity.com/",
        "image": "https://www.mnbsecurity.com/logo.jpg",
        "telephone": "+1-647-995-4215",
        "priceRange": "$$",
        "sameAs": ["https://www.linkedin.com/company/mnb-security"],
        "address": {
          "@type": "PostalAddress",
          "streetAddress": "100 King St W",
          "addressLocality": "Toronto",
          "addressRegion": "ON",
          "postalCode": "M5X 1C9",
          "addressCountry": "CA"
        },
        "openingHoursSpecification": [
          { "@type": "OpeningHoursSpecification", "dayOfWeek": ["Monday"], "opens": "08:00", "closes": "18:00" }
        ]
      }
    ]
  }
  </script>
</head>
<body><h1>Home</h1></body>
</html>`);

			// Service page references #business (defined on homePage, NOT on servicePage)
			// AND references ImageObject acquireLicensePage https://www.mnbsecurity.com/work#photo-use (missing on workPage!)
			await servicePage.setContent(`<!doctype html>
<html>
<head>
  <title>Access Control</title>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Service",
        "name": "Access Control Systems",
        "provider": { "@id": "https://www.mnbsecurity.com/#business" }
      },
      {
        "@type": "ImageObject",
        "contentUrl": "https://www.mnbsecurity.com/images/panel.webp",
        "license": "https://www.mnbsecurity.com/work#photo-use",
        "acquireLicensePage": "https://www.mnbsecurity.com/work#photo-use"
      }
    ]
  }
  </script>
</head>
<body><h1>Access Control</h1></body>
</html>`);

			// Work page has id="projects", NOT id="photo-use", AND references a totally non-existent @id!
			await workPage.setContent(`<!doctype html>
<html>
<head>
  <title>Our Work</title>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "WebPage",
    "name": "Our Work",
    "publisher": { "@id": "https://www.mnbsecurity.com/#completely-missing-entity" }
  }
  </script>
</head>
<body><section id="projects"><h1>Our Work</h1></section></body>
</html>`);

			const scanner = new SchemaSEOScanner();
			const rHome = await scanner.scanPage(
				makeContext(homePage, 'p-home', 'https://www.mnbsecurity.com/'),
				{ skipSettle: true }
			);
			const rService = await scanner.scanPage(
				makeContext(
					servicePage,
					'p-service',
					'https://www.mnbsecurity.com/services/access-control'
				),
				{ skipSettle: true }
			);
			const rWork = await scanner.scanPage(
				makeContext(workPage, 'p-work', 'https://www.mnbsecurity.com/work'),
				{ skipSettle: true }
			);

			expect(rHome.issues).toHaveLength(0);

			const provenance: Provenance = {
				version: '1.0.0',
				job_id: 'schema-cross-page',
				base_url: 'https://www.mnbsecurity.com',
				pages: [
					{ id: 'p-home', url: 'https://www.mnbsecurity.com/', path: '/' },
					{
						id: 'p-service',
						url: 'https://www.mnbsecurity.com/services/access-control',
						path: '/services/access-control'
					},
					{ id: 'p-work', url: 'https://www.mnbsecurity.com/work', path: '/work' }
				]
			};

			const finalized = await scanner.finalizePageResults(provenance, [rHome, rService, rWork]);
			const finalService = finalized[1]!;
			const finalWork = finalized[2]!;

			// 1. Service completeness flagged missing description & areaServed
			const svcIssue = finalService.issues.find((i) => i.id === 'schema-seo-service-completeness');
			expect(svcIssue?.severity).toBe('minor');
			expect(svcIssue?.description).toContain('description');
			expect(svcIssue?.description).toContain('areaServed');

			// 2. Unresolved @id on servicePage WAS defined on homePage -> stays moderate & recommends minimal stub with "MNB Security"!
			const serviceUnresolved = finalService.issues.find(
				(i) => i.id === 'schema-seo-unresolved-id-reference'
			);
			expect(serviceUnresolved?.severity).toBe('moderate');
			expect(serviceUnresolved?.metadata?.definedElsewhereIds).toEqual([
				'https://www.mnbsecurity.com/#business'
			]);
			expect(serviceUnresolved?.remediation?.afterCode).toContain('MNB Security');

			// 3. Unresolved @id on workPage was NOT defined on ANY scanned page -> upgraded to serious!
			const workUnresolved = finalWork.issues.find(
				(i) => i.id === 'schema-seo-unresolved-id-reference'
			);
			expect(workUnresolved?.severity).toBe('serious');
			expect(workUnresolved?.metadata?.undefinedEverywhereIds).toEqual([
				'https://www.mnbsecurity.com/#completely-missing-entity'
			]);

			// 4. ImageObject #photo-use fragment missing on scanned /work page -> flagged on servicePage!
			const imgLicenseIssue = finalService.issues.find(
				(i) => i.id === 'schema-seo-image-license-metadata'
			);
			expect(imgLicenseIssue?.severity).toBe('minor');
			expect(imgLicenseIssue?.description).toContain('#photo-use');
			expect(
				finalService.rules?.find((r) => r.ruleId === 'schema-seo-image-license-metadata')?.outcome
			).toBe('fail');
		} finally {
			await ctx.close();
		}
	});

	it('validates FAQPage, BreadcrumbList, Article, and Product Rich Result schemas', async () => {
		const ctx = await browser.newContext();
		const page = await ctx.newPage();
		try {
			await page.setContent(`<!doctype html>
<html>
<head>
  <title>Rich Results Validation</title>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "FAQPage",
        "mainEntity": [
          {
            "@type": "Question",
            "name": "Short answer question?",
            "acceptedAnswer": { "@type": "Answer", "text": "Too short.<iframe src='https://evil.example'></iframe>" }
          }
        ]
      },
      {
        "@type": "BreadcrumbList",
        "itemListElement": [
          { "@type": "ListItem", "position": 1, "name": "Home", "item": "/relative-home" },
          { "@type": "ListItem", "position": 3, "name": "Services" }
        ]
      },
      {
        "@type": "BlogPosting",
        "headline": "${'Very Long Article Headline '.repeat(6)}",
        "datePublished": "not-a-date"
      },
      {
        "@type": "Product",
        "name": "Smart Card Reader",
        "offers": {
          "@type": "Offer",
          "price": "invalid",
          "priceCurrency": "DOLLARS"
        }
      }
    ]
  }
  </script>
</head>
<body><h1>Rich Results</h1></body>
</html>`);

			const scanner = new SchemaSEOScanner();
			const res = await scanner.scanPage(
				makeContext(page, 'p-rich', 'https://example.com/blog/post'),
				{ skipSettle: true }
			);

			const ids = res.issues.map((i) => i.id);
			expect(ids).toEqual(
				expect.arrayContaining([
					'schema-seo-faq-rich-result',
					'schema-seo-breadcrumb-rich-result',
					'schema-seo-article-product-rich-result'
				])
			);

			// inapplicable rules when LocalBusiness / Service / ImageObject are absent
			const lbRule = res.rules?.find((r) => r.ruleId === 'schema-seo-localbusiness-address');
			expect(lbRule?.outcome).toBe('inapplicable');
		} finally {
			await ctx.close();
		}
	});
});
