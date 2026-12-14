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
			expect(res.rules?.find((r) => r.ruleId === 'schema-seo-review-snippet-policy')?.outcome).toBe(
				'inapplicable'
			);
			expect(res.rules?.find((r) => r.ruleId === 'schema-seo-geo-and-contactpoint')?.outcome).toBe(
				'inapplicable'
			);
		} finally {
			await ctx.close();
		}
	});

	it('validates schema-seo-review-snippet-policy (self-serving LocalBusiness/Organization reviews, out-of-range ratings, missing reviewCount/author) and schema-seo-geo-and-contactpoint', async () => {
		const ctx = await browser.newContext();
		const pInvalid = await ctx.newPage();
		const pValid = await ctx.newPage();

		try {
			await pInvalid.setContent(`<!doctype html>
<html>
<head>
  <title>Invalid Reviews, Geo, ContactPoint, and SearchAction</title>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "ProfessionalService",
        "name": "Acme Security",
        "aggregateRating": {
          "@type": "AggregateRating",
          "ratingValue": 6.4,
          "reviewCount": 0
        },
        "review": {
          "@type": "Review",
          "author": { "@type": "Person", "name": "   " },
          "reviewRating": { "@type": "Rating", "ratingValue": 0, "worstRating": 1, "bestRating": 5 }
        },
        "geo": {
          "@type": "GeoCoordinates",
          "latitude": 94.5,
          "longitude": "not-a-number"
        },
        "areaServed": {
          "@type": "GeoCircle"
        },
        "contactPoint": {
          "@type": "ContactPoint"
        }
      },
      {
        "@type": "WebSite",
        "url": "https://www.acme.example/",
        "potentialAction": {
          "@type": "SearchAction",
          "target": "https://www.acme.example/search?q={search_term_string}",
          "query-input": "required name=wrong_var"
        }
      }
    ]
  }
  </script>
</head>
<body><h1>Invalid Schema Constructs</h1></body>
</html>`);

			await pValid.setContent(`<!doctype html>
<html>
<head>
  <title>Valid Product Reviews, Geo, ContactPoint, and SearchAction</title>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Product",
        "name": "Enterprise Door Controller",
        "image": "https://www.acme.example/controller.jpg",
        "offers": {
          "@type": "Offer",
          "price": "499.00",
          "priceCurrency": "CAD",
          "availability": "https://schema.org/InStock"
        },
        "aggregateRating": {
          "@type": "AggregateRating",
          "ratingValue": 4.9,
          "reviewCount": 38
        },
        "review": {
          "@type": "Review",
          "author": { "@type": "Person", "name": "Jordan Patel" },
          "reviewRating": { "@type": "Rating", "ratingValue": 5 }
        }
      },
      {
        "@type": "GeoCoordinates",
        "latitude": 43.6532,
        "longitude": -79.3832
      },
      {
        "@type": "GeoCircle",
        "geoMidpoint": { "@type": "GeoCoordinates", "latitude": 43.6532, "longitude": -79.3832 },
        "geoRadius": 50000
      },
      {
        "@type": "ContactPoint",
        "contactType": "customer support",
        "telephone": "+1-647-555-0144"
      },
      {
        "@type": "WebSite",
        "url": "https://www.acme.example/",
        "potentialAction": {
          "@type": "SearchAction",
          "target": "https://www.acme.example/search?q={search_term_string}",
          "query-input": "required name=search_term_string"
        }
      }
    ]
  }
  </script>
</head>
<body><h1>Valid Schema Constructs</h1></body>
</html>`);

			const scanner = new SchemaSEOScanner();
			const rInvalid = await scanner.scanPage(
				makeContext(pInvalid, 'p-inv', 'https://www.acme.example/'),
				{ skipSettle: true }
			);
			const rValid = await scanner.scanPage(
				makeContext(pValid, 'p-val', 'https://www.acme.example/products/controller'),
				{ skipSettle: true }
			);

			const reviewIssue = rInvalid.issues.find((i) => i.id === 'schema-seo-review-snippet-policy');
			expect(reviewIssue).toBeDefined();
			expect(reviewIssue?.severity).toBe('serious');
			expect(reviewIssue?.description).toContain('Self-serving review markup');
			expect(reviewIssue?.description).toContain('outside [1, 5]');
			expect(reviewIssue?.description).toContain('reviewCount');
			expect(reviewIssue?.description).toContain('author');

			const geoCpIssue = rInvalid.issues.find((i) => i.id === 'schema-seo-geo-and-contactpoint');
			expect(geoCpIssue).toBeDefined();
			expect(geoCpIssue?.severity).toBe('minor');
			const geoProblems = (geoCpIssue?.metadata?.problems as string[]).join(' | ');
			expect(geoProblems).toContain('GeoCoordinates');
			expect(geoProblems).toContain('GeoCircle');
			expect(geoProblems).toContain('ContactPoint');
			expect(geoProblems).toContain('SearchAction');

			// Valid Product review + valid GeoCoordinates/GeoCircle/ContactPoint/SearchAction pass!
			expect(
				rValid.rules?.find((r) => r.ruleId === 'schema-seo-review-snippet-policy')?.outcome
			).toBe('pass');
			expect(
				rValid.rules?.find((r) => r.ruleId === 'schema-seo-geo-and-contactpoint')?.outcome
			).toBe('pass');
		} finally {
			await ctx.close();
		}
	});

	it('rolls up identical site-wide @id entity failures across >= 3 pages on the same origin into 1 scope:origin anchor issue', async () => {
		const ctx = await browser.newContext();
		const p1 = await ctx.newPage();
		const p2 = await ctx.newPage();
		const p3 = await ctx.newPage();

		try {
			const sharedHeaderJsonLd = `
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "LocalBusiness",
    "@id": "https://www.mnbsecurity.com/#business",
    "name": "MNB Security",
    "url": "https://www.mnbsecurity.com/",
    "telephone": "(647) 995-4215",
    "address": {
      "@type": "PostalAddress",
      "addressLocality": "Toronto",
      "addressRegion": "ON"
    }
  }
  </script>`;

			await p1.setContent(
				`<!doctype html><html><head>${sharedHeaderJsonLd}</head><body><h1>Home</h1></body></html>`
			);
			await p2.setContent(
				`<!doctype html><html><head>${sharedHeaderJsonLd}</head><body><h1>About</h1></body></html>`
			);
			await p3.setContent(`<!doctype html><html><head>${sharedHeaderJsonLd}
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Service",
    "name": "Page-Specific Un-IDed Service"
  }
  </script>
</head><body><h1>Services</h1></body></html>`);

			const scanner = new SchemaSEOScanner();
			const r1 = await scanner.scanPage(makeContext(p1, 'p-home', 'https://www.mnbsecurity.com/'), {
				skipSettle: true
			});
			const r2 = await scanner.scanPage(
				makeContext(p2, 'p-about', 'https://www.mnbsecurity.com/about'),
				{ skipSettle: true }
			);
			const r3 = await scanner.scanPage(
				makeContext(p3, 'p-services', 'https://www.mnbsecurity.com/services'),
				{ skipSettle: true }
			);

			// Before finalization, all 3 pages had duplicate localbusiness-address, phone-format, etc.
			expect(
				[r1, r2, r3].filter((r) =>
					r.issues.some((i) => i.id === 'schema-seo-localbusiness-address')
				)
			).toHaveLength(3);

			const provenance: Provenance = {
				version: '1.0.0',
				job_id: 'schema-rollup-job',
				base_url: 'https://www.mnbsecurity.com',
				pages: [
					{ id: 'p-home', url: 'https://www.mnbsecurity.com/', path: '/' },
					{ id: 'p-about', url: 'https://www.mnbsecurity.com/about', path: '/about' },
					{ id: 'p-services', url: 'https://www.mnbsecurity.com/services', path: '/services' }
				]
			};

			const finalized = await scanner.finalizePageResults(provenance, [r1, r2, r3]);
			const anchor = finalized[0]!;
			const about = finalized[1]!;
			const services = finalized[2]!;

			// Rolled up to 1 origin issue on anchor (https://www.mnbsecurity.com/), removed from non-anchor pages!
			const allAddressIssues = finalized.flatMap((p) =>
				p.issues.filter((i) => i.id === 'schema-seo-localbusiness-address')
			);
			expect(allAddressIssues).toHaveLength(1);

			const anchorAddress = anchor.issues.find((i) => i.id === 'schema-seo-localbusiness-address');
			expect(anchorAddress?.scope).toBe('origin');
			expect(anchorAddress?.metadata).toMatchObject({
				entityIds: ['https://www.mnbsecurity.com/#business'],
				affectedPagesCount: 3,
				affectedPages: [
					'https://www.mnbsecurity.com/',
					'https://www.mnbsecurity.com/about',
					'https://www.mnbsecurity.com/services'
				]
			});

			// Non-anchor pages have rule outcome 'inapplicable' and 0 duplicate #business issues!
			expect(about.issues).toHaveLength(0);
			expect(
				about.rules?.find((r) => r.ruleId === 'schema-seo-localbusiness-address')?.outcome
			).toBe('inapplicable');
			expect(
				anchor.rules?.find((r) => r.ruleId === 'schema-seo-localbusiness-address')?.outcome
			).toBe('fail');

			// Page-specific Service completeness issue on /services stays on /services with scope 'element'
			expect(services.issues.map((i) => i.id)).toEqual(['schema-seo-service-completeness']);
		} finally {
			await ctx.close();
		}
	});
});
