import { existsSync } from 'node:fs';
import { type Browser, chromium, type Page } from 'playwright';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type {
	Provenance,
	ScanContext,
	ScannerConfig,
	ScannerLogger
} from '../../../src/core/types';
import { ContentSEOScanner } from '../../../src/scanners/content-seo';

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
	jobId: 'content-seo-test',
	provenancePath: '/tmp/provenance.json',
	resultsDir: '/tmp/results',
	scannerName: 'content-seo',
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

function makeContext(
	page: Page,
	pageId: string,
	url: string,
	options?: { status?: number; headers?: Record<string, string> }
): ScanContext {
	return {
		page,
		context: page.context(),
		pageEntry: { id: pageId, url, path: new URL(url).pathname },
		resultsDir: '/tmp/results',
		config: baseConfig,
		logger: createMockLogger(),
		navigationResponse: {
			status: options?.status ?? 200,
			url,
			headers: options?.headers ?? {},
			redirectChain: []
		}
	};
}

function generateUniqueEditorialParagraph(topicPrefix: string, count = 170): string {
	return Array.from(
		{ length: count },
		(_, idx) => `${topicPrefix}uniqueTerm${idx} deliverable${idx}`
	).join(' ');
}

function resolveChromiumExecutablePath(): string | undefined {
	try {
		const bundled = chromium.executablePath();
		if (bundled && existsSync(bundled)) {
			return undefined;
		}
	} catch {
		// Fall through to system Chromium / Chrome discovery
	}
	for (const candidate of [
		'/usr/bin/chromium-browser',
		'/usr/bin/chromium',
		'/usr/bin/google-chrome-stable',
		'/opt/google/chrome/chrome'
	]) {
		if (existsSync(candidate)) {
			return candidate;
		}
	}
	return undefined;
}

describe('ContentSEOScanner', () => {
	let browser: Browser | undefined;
	let heavyPngBuffer: Buffer;
	let lightWebpBuffer: Buffer;
	const originalPurpose = process.env.SCAN_PURPOSE;

	beforeAll(async () => {
		const executablePath = resolveChromiumExecutablePath();
		browser = await chromium.launch({
			headless: true,
			args: ['--no-sandbox'],
			...(executablePath !== undefined ? { executablePath } : {})
		});

		// Deterministic pseudo-random RGB 1200x200 image (> 100 KB PNG) for real ResourceTiming & intrinsic dimension checks
		const width = 1200;
		const height = 200;
		const rawRgb = Buffer.alloc(width * height * 3);
		let seed = 0x12345678;
		for (let i = 0; i < rawRgb.length; i++) {
			seed = (seed * 1664525 + 1013904223) >>> 0;
			rawRgb[i] = seed & 0xff;
		}
		heavyPngBuffer = await sharp(rawRgb, { raw: { width, height, channels: 3 } })
			.png({ compressionLevel: 0 })
			.toBuffer();

		lightWebpBuffer = await sharp({
			create: {
				width: 600,
				height: 400,
				channels: 3,
				background: { r: 24, g: 82, b: 140 }
			}
		})
			.webp({ quality: 75 })
			.toBuffer();
	});

	afterEach(() => {
		if (originalPurpose === undefined) {
			delete process.env.SCAN_PURPOSE;
		} else {
			process.env.SCAN_PURPOSE = originalPurpose;
		}
	});

	afterAll(async () => {
		await browser?.close();
	});

	it('Rule 1 (thin-main-copy): flags thin editorial <main> copy despite heavy chrome, passes >= 150 editorial words, and skips legal/contact-form/noindex endpoints', async () => {
		const ctx = await browser!.newContext({ viewport: { width: 1280, height: 720 } });
		const pThin = await ctx.newPage();
		const pRich = await ctx.newPage();
		const pPrivacy = await ctx.newPage();
		const pContactForm = await ctx.newPage();
		const pNoindex = await ctx.newPage();

		try {
			const chromeWords = Array.from({ length: 220 }, (_, i) => `NavigationMenuLink${i}`).join(' ');
			await pThin.setContent(`<!doctype html>
<html lang="en">
<head><title>Commercial Access Control | Sentinel Security</title></head>
<body>
  <header><nav>${chromeWords}</nav></header>
  <main>
    <h1>Commercial Access Control</h1>
    <p>We install card readers and electric strikes for commercial offices across the city.</p>
    <form><label>Request callback phone number and facility address details</label></form>
  </main>
  <footer><p>Copyright Sentinel Security Inc. All rights reserved across North America.</p></footer>
</body>
</html>`);

			const richEditorial = generateUniqueEditorialParagraph('accessControl', 85); // 85 * 2 = 170 words
			await pRich.setContent(`<!doctype html>
<html lang="en">
<head><title>Enterprise Intrusion Detection | Sentinel Security</title></head>
<body>
  <header><nav><a href="/">Home</a></nav></header>
  <main>
    <h1>Enterprise Intrusion Detection</h1>
    <p>${richEditorial}</p>
  </main>
</body>
</html>`);

			await pPrivacy.setContent(`<!doctype html>
<html><head><title>Privacy Policy</title></head>
<body><main><h1>Privacy Policy</h1><p>Short privacy summary.</p></main></body></html>`);

			const contactEditorial = Array.from({ length: 50 }, (_, i) => `officeDetail${i}`).join(' ');
			await pContactForm.setContent(`<!doctype html>
<html><head><title>Contact Us</title></head>
<body>
  <main>
    <h1>Contact Our Dispatch Team</h1>
    <p>${contactEditorial}</p>
    <form action="/submit"><input type="text" name="email"></form>
  </main>
</body></html>`);

			await pNoindex.setContent(`<!doctype html>
<html><head><title>Staging Preview</title><meta name="robots" content="noindex, follow"></head>
<body><main><h1>Preview</h1><p>Short preview text.</p></main></body></html>`);

			const scanner = new ContentSEOScanner();

			const rThin = await scanner.scanPage(
				makeContext(pThin, 'p-thin', 'https://www.sentinel.test/services/access-control'),
				{ skipSettle: true }
			);
			const thinIssue = rThin.issues.find((i) => i.id === 'content-seo-thin-main-copy');
			expect(thinIssue).toBeDefined();
			expect(thinIssue?.severity).toBe('moderate');
			expect(thinIssue?.category).toBe('content');
			expect(thinIssue?.scope).toBe('page');
			expect(Number(thinIssue?.metadata?.editorialWordCount)).toBeLessThan(30);
			expect(Number(thinIssue?.metadata?.totalWordCount)).toBeGreaterThan(220);
			expect(Number(thinIssue?.metadata?.chromeWordRatio)).toBeGreaterThan(0.8);
			expect(thinIssue?.metadata?.minRecommendedWords).toBe(150);
			expect(thinIssue?.remediation?.afterCode).toContain('<main>');

			const rRich = await scanner.scanPage(
				makeContext(pRich, 'p-rich', 'https://www.sentinel.test/services/intrusion-detection'),
				{ skipSettle: true }
			);
			expect(rRich.issues.some((i) => i.id === 'content-seo-thin-main-copy')).toBe(false);
			expect(rRich.rules?.find((r) => r.ruleId === 'content-seo-thin-main-copy')?.outcome).toBe(
				'pass'
			);

			const rPrivacy = await scanner.scanPage(
				makeContext(pPrivacy, 'p-privacy', 'https://www.sentinel.test/privacy-policy'),
				{ skipSettle: true }
			);
			expect(rPrivacy.rules?.find((r) => r.ruleId === 'content-seo-thin-main-copy')?.outcome).toBe(
				'inapplicable'
			);

			const rContact = await scanner.scanPage(
				makeContext(pContactForm, 'p-contact', 'https://www.sentinel.test/contact'),
				{ skipSettle: true }
			);
			expect(rContact.rules?.find((r) => r.ruleId === 'content-seo-thin-main-copy')?.outcome).toBe(
				'inapplicable'
			);

			const rNoindex = await scanner.scanPage(
				makeContext(pNoindex, 'p-noindex', 'https://www.sentinel.test/services/preview'),
				{ skipSettle: true }
			);
			expect(rNoindex.rules?.find((r) => r.ruleId === 'content-seo-thin-main-copy')?.outcome).toBe(
				'inapplicable'
			);
		} finally {
			await ctx.close();
		}
	});

	it('Rule 2 (image-weight-and-format): flags >100KB legacy PNG via PerformanceResourceTiming, oversized naturalWidth without srcset, raw camera/UUID filenames, and filename alt; passes optimized WebP', async () => {
		expect(heavyPngBuffer.byteLength).toBeGreaterThan(100 * 1024);
		expect(lightWebpBuffer.byteLength).toBeLessThan(50 * 1024);

		const ctx = await browser!.newContext({ viewport: { width: 1280, height: 720 } });
		const richBody = generateUniqueEditorialParagraph('imageAudit', 85);

		await ctx.route('https://www.img-audit.test/**', async (route) => {
			const url = new URL(route.request().url());
			if (url.pathname === '/bad-images') {
				await route.fulfill({
					status: 200,
					contentType: 'text/html; charset=utf-8',
					body: `<!doctype html>
<html lang="en">
<head><title>Project Gallery | Image Audit</title></head>
<body>
  <main>
    <h1>Security Hardware Gallery</h1>
    <p>${richBody}</p>
    <img id="heavy-oversized" src="/assets/lobby-turnstile.png" alt="Lobby turnstile installation" style="width: 300px; height: 50px;">
    <img id="camera-filename" src="/uploads/IMG_4829.webp" alt="door_controller_panel.jpg" width="600" height="400">
    <img id="uuid-filename" src="/uploads/550e8400-e29b-41d4-a716-446655440000.webp" alt="Wall reader" width="600" height="400">
  </main>
</body>
</html>`
				});
				return;
			}
			if (url.pathname === '/good-images') {
				await route.fulfill({
					status: 200,
					contentType: 'text/html; charset=utf-8',
					body: `<!doctype html>
<html lang="en">
<head><title>Optimized Hardware | Image Audit</title></head>
<body>
  <main>
    <h1>Optimized Security Hardware</h1>
    <p>${richBody}</p>
    <img id="clean-webp" src="/assets/commercial-card-reader.webp" srcset="/assets/commercial-card-reader.webp 600w" sizes="600px" alt="Commercial proximity card reader mounted by glass entrance" width="600" height="400">
  </main>
</body>
</html>`
				});
				return;
			}
			if (url.pathname === '/no-images') {
				await route.fulfill({
					status: 200,
					contentType: 'text/html; charset=utf-8',
					body: `<!doctype html><html><head><title>Text Only</title></head><body><main><h1>Text Only</h1><p>${richBody}</p></main></body></html>`
				});
				return;
			}
			if (url.pathname.endsWith('.png')) {
				await route.fulfill({
					status: 200,
					contentType: 'image/png',
					body: heavyPngBuffer
				});
				return;
			}
			if (url.pathname.endsWith('.webp')) {
				await route.fulfill({
					status: 200,
					contentType: 'image/webp',
					body: lightWebpBuffer
				});
				return;
			}
			await route.fulfill({ status: 404, body: 'Not found' });
		});

		const pBad = await ctx.newPage();
		const pGood = await ctx.newPage();
		const pNone = await ctx.newPage();

		try {
			await pBad.goto('https://www.img-audit.test/bad-images', { waitUntil: 'load' });
			await pGood.goto('https://www.img-audit.test/good-images', { waitUntil: 'load' });
			await pNone.goto('https://www.img-audit.test/no-images', { waitUntil: 'load' });

			const scanner = new ContentSEOScanner();

			const rBad = await scanner.scanPage(
				makeContext(pBad, 'p-bad-img', 'https://www.img-audit.test/bad-images'),
				{ skipSettle: true }
			);
			const imgIssue = rBad.issues.find((i) => i.id === 'content-seo-image-weight-and-format');
			expect(imgIssue).toBeDefined();
			expect(imgIssue?.severity).toBe('moderate');
			expect(imgIssue?.category).toBe('images');
			expect(imgIssue?.scope).toBe('element');

			const flaggedImages = imgIssue?.metadata?.flaggedImages as {
				src: string;
				byteWeight: number;
				naturalWidth: number;
				displayWidth: number;
				reasons: string[];
			}[];
			expect(flaggedImages).toHaveLength(3);

			const heavyEntry = flaggedImages.find((f) => f.src.endsWith('/lobby-turnstile.png'));
			expect(heavyEntry).toBeDefined();
			expect(heavyEntry!.byteWeight).toBeGreaterThan(100 * 1024);
			expect(heavyEntry!.naturalWidth).toBe(1200);
			expect(heavyEntry!.displayWidth).toBe(300);
			expect(heavyEntry!.reasons.some((r) => r.includes('WebP or AVIF'))).toBe(true);
			expect(heavyEntry!.reasons.some((r) => r.includes('responsive srcset'))).toBe(true);

			const cameraEntry = flaggedImages.find((f) => f.src.endsWith('/IMG_4829.webp'));
			expect(cameraEntry).toBeDefined();
			expect(cameraEntry!.reasons.some((r) => r.includes('IMG_4829.webp'))).toBe(true);
			expect(cameraEntry!.reasons.some((r) => r.includes('door_controller_panel.jpg'))).toBe(true);

			const uuidEntry = flaggedImages.find((f) =>
				f.src.includes('550e8400-e29b-41d4-a716-446655440000.webp')
			);
			expect(uuidEntry).toBeDefined();

			const nodes = imgIssue?.metadata?.nodes as { selector: string; target: string[] }[];
			expect(nodes).toHaveLength(3);
			const ruleEval = rBad.rules?.find((r) => r.ruleId === 'content-seo-image-weight-and-format');
			expect(ruleEval?.outcome).toBe('fail');
			expect(ruleEval?.subjectIds).toHaveLength(3);

			const rGood = await scanner.scanPage(
				makeContext(pGood, 'p-good-img', 'https://www.img-audit.test/good-images'),
				{ skipSettle: true }
			);
			expect(rGood.issues.some((i) => i.id === 'content-seo-image-weight-and-format')).toBe(false);
			expect(
				rGood.rules?.find((r) => r.ruleId === 'content-seo-image-weight-and-format')?.outcome
			).toBe('pass');

			const rNone = await scanner.scanPage(
				makeContext(pNone, 'p-no-img', 'https://www.img-audit.test/no-images'),
				{ skipSettle: true }
			);
			expect(
				rNone.rules?.find((r) => r.ruleId === 'content-seo-image-weight-and-format')?.outcome
			).toBe('inapplicable');
		} finally {
			await ctx.close();
		}
	});

	it('Rules 3 & 4 (near-duplicate-pages & keyword-cannibalization): flags city-swap doorway boilerplate and cannibalizing non-home titles/H1s while passing distinct pages', async () => {
		const ctx = await browser!.newContext({ viewport: { width: 1280, height: 720 } });
		const pHome = await ctx.newPage();
		const pDoorwayA = await ctx.newPage();
		const pDoorwayB = await ctx.newPage();
		const pDistinct = await ctx.newPage();

		try {
			const makeBoilerplate = (city: string) =>
				`Our licensed technicians deliver twenty four hour emergency commercial locksmith hardware installation master key rekeying panic bar compliance inspections high security mortise cylinder upgrades and electronic door strike maintenance for retail warehouses medical clinics property managers and corporate offices throughout ${city} with rapid mobile van dispatch guaranteed upfront quotes insured workmanship and comprehensive manufacturer parts warranties on every single service call completed by our certified security specialists. Beyond emergency lockouts our uniformed field engineers configure audit trail keypad locks architectural door closers heavy duty continuous hinges fire rated exit devices Mul-T-Lock restricted keyways magnetic vestibule locks and ADA automatic operators tailored to municipal building codes facility safety audits insurance underwriting requirements and multi tenant industrial complexes requiring dependable perimeter protection.`;

			await pHome.setContent(`<!doctype html>
<html>
<head><title>Apex Commercial Locksmith &amp; Security | Apex Lock</title></head>
<body><main><h1>Apex Commercial Locksmith &amp; Security</h1><p>${generateUniqueEditorialParagraph('homeOverview', 85)}</p></main></body>
</html>`);

			await pDoorwayA.setContent(`<!doctype html>
<html>
<head><title>Commercial Locksmith Installation Services | Apex Lock</title></head>
<body><main><h1>Commercial Locksmith Services Installing</h1><p>${makeBoilerplate('Toronto')}</p></main></body>
</html>`);

			await pDoorwayB.setContent(`<!doctype html>
<html>
<head><title>Commercial Locksmith Services Installing | Apex Lock</title></head>
<body><main><h1>Commercial Locksmith Installation</h1><p>${makeBoilerplate('Mississauga')}</p></main></body>
</html>`);

			await pDistinct.setContent(`<!doctype html>
<html>
<head><title>Fire Alarm Monitoring &amp; ULC Certification | Apex Lock</title></head>
<body><main><h1>ULC Fire Alarm Monitoring</h1><p>${generateUniqueEditorialParagraph('fireMonitoring', 85)}</p></main></body>
</html>`);

			const scanner = new ContentSEOScanner();
			const rHome = await scanner.scanPage(
				makeContext(pHome, 'p-home', 'https://www.apexlock.test/'),
				{ skipSettle: true }
			);
			const rDoorA = await scanner.scanPage(
				makeContext(pDoorwayA, 'p-door-a', 'https://www.apexlock.test/locations/toronto-locksmith'),
				{ skipSettle: true }
			);
			const rDoorB = await scanner.scanPage(
				makeContext(
					pDoorwayB,
					'p-door-b',
					'https://www.apexlock.test/locations/mississauga-locksmith'
				),
				{ skipSettle: true }
			);
			const rDistinct = await scanner.scanPage(
				makeContext(
					pDistinct,
					'p-distinct',
					'https://www.apexlock.test/services/fire-alarm-monitoring'
				),
				{ skipSettle: true }
			);

			const provenance: Provenance = {
				version: '1.0.0',
				job_id: 'dup-cannibal-job',
				base_url: 'https://www.apexlock.test',
				pages: [
					{ id: 'p-home', url: 'https://www.apexlock.test/', path: '/' },
					{
						id: 'p-door-a',
						url: 'https://www.apexlock.test/locations/toronto-locksmith',
						path: '/locations/toronto-locksmith'
					},
					{
						id: 'p-door-b',
						url: 'https://www.apexlock.test/locations/mississauga-locksmith',
						path: '/locations/mississauga-locksmith'
					},
					{
						id: 'p-distinct',
						url: 'https://www.apexlock.test/services/fire-alarm-monitoring',
						path: '/services/fire-alarm-monitoring'
					}
				]
			};

			const finalized = await scanner.finalizePageResults(provenance, [
				rHome,
				rDoorA,
				rDoorB,
				rDistinct
			]);

			// Rule 3: Doorway A & B flagged as near-duplicates; Home & Distinct pass!
			const dupA = finalized[1]!.issues.find((i) => i.id === 'content-seo-near-duplicate-pages');
			expect(dupA).toBeDefined();
			expect(dupA?.severity).toBe('serious');
			expect(Number(dupA?.metadata?.maxSimilarityPct)).toBeGreaterThanOrEqual(80);
			expect(dupA?.metadata?.similarPages).toEqual([
				expect.objectContaining({
					url: 'https://www.apexlock.test/locations/mississauga-locksmith'
				})
			]);
			expect(finalized[2]!.issues.some((i) => i.id === 'content-seo-near-duplicate-pages')).toBe(
				true
			);
			expect(
				finalized[0]!.rules?.find((r) => r.ruleId === 'content-seo-near-duplicate-pages')?.outcome
			).toBe('pass');
			expect(
				finalized[3]!.rules?.find((r) => r.ruleId === 'content-seo-near-duplicate-pages')?.outcome
			).toBe('pass');

			// Rule 4: Doorway A & B flagged for keyword cannibalization (after stripping "| Apex Lock");
			// Home is inapplicable; Distinct passes!
			const cannibalA = finalized[1]!.issues.find(
				(i) => i.id === 'content-seo-keyword-cannibalization'
			);
			expect(cannibalA).toBeDefined();
			expect(cannibalA?.severity).toBe('minor');
			expect(cannibalA?.metadata?.primaryKeywordStems).toEqual([
				'commercial',
				'locksmith',
				'install',
				'servic'
			]);
			expect(cannibalA?.metadata?.competingPages).toEqual([
				expect.objectContaining({
					url: 'https://www.apexlock.test/locations/mississauga-locksmith',
					overlapPct: 100
				})
			]);
			expect(
				finalized[0]!.rules?.find((r) => r.ruleId === 'content-seo-keyword-cannibalization')
					?.outcome
			).toBe('inapplicable');
			expect(
				finalized[3]!.rules?.find((r) => r.ruleId === 'content-seo-keyword-cannibalization')
					?.outcome
			).toBe('pass');
		} finally {
			await ctx.close();
		}
	});

	it('Rules 5 & 6 (crawl-depth & chrome-only-orphan): flags depth >= 4 pages and chrome-only commercial pages, ignores nofollow links, and passes contextually linked pages', async () => {
		const ctx = await browser!.newContext({ viewport: { width: 1280, height: 720 } });
		const pages = await Promise.all(Array.from({ length: 7 }, () => ctx.newPage()));
		const [pHome, pHub, pCat, pSub, pDeep, pChromeMoney, pOrphan] = pages as [
			Page,
			Page,
			Page,
			Page,
			Page,
			Page,
			Page
		];

		try {
			const sharedNav = `<header><nav>
				<a href="/">Home</a>
				<a href="/services/biometric-access">Biometric Access</a>
				<a href="/resources/archive/2024/deep-guide" rel="nofollow">Nofollow Shortcut</a>
			</nav></header>`;

			// Depth 0: Home links contextually to /services/hub (depth 1)
			await pHome.setContent(`<!doctype html><html><head><title>Home | GridSec</title></head>
<body>${sharedNav}<main><h1>GridSec Enterprise Security</h1><p>${generateUniqueEditorialParagraph('home', 85)} <a href="/services/hub">Explore Security Hub</a></p></main></body></html>`);

			// Depth 1: Hub links contextually to /guides/category (depth 2)
			await pHub.setContent(`<!doctype html><html><head><title>Security Services Hub | GridSec</title></head>
<body>${sharedNav}<main><h1>Security Services Hub</h1><p>${generateUniqueEditorialParagraph('hub', 85)} <a href="/guides/category">Compliance Guides</a></p></main></body></html>`);

			// Depth 2: Category links contextually to /guides/subtopic (depth 3)
			await pCat.setContent(`<!doctype html><html><head><title>Compliance Guides | GridSec</title></head>
<body>${sharedNav}<main><h1>Compliance Guides</h1><p>${generateUniqueEditorialParagraph('cat', 85)} <a href="/guides/subtopic"> Wiring Standards</a></p></main></body></html>`);

			// Depth 3: Subtopic links contextually to /resources/archive/2024/deep-guide (depth 4)
			await pSub.setContent(`<!doctype html><html><head><title>Wiring Standards | GridSec</title></head>
<body>${sharedNav}<main><h1>Low-Voltage Wiring Standards</h1><p>${generateUniqueEditorialParagraph('sub', 85)} <a href="/resources/archive/2024/deep-guide">Legacy Archive Spec</a></p></main></body></html>`);

			// Depth 4: Deep guide
			await pDeep.setContent(`<!doctype html><html><head><title>Legacy Archive Spec | GridSec</title></head>
<body>${sharedNav}<main><h1>Legacy Archive Specification</h1><p>${generateUniqueEditorialParagraph('deep', 85)}</p></main></body></html>`);

			// Commercial money page (/enterprise-guard) via JSON-LD Service + commercial URL path (/services/biometric-access): linked ONLY in <header><nav> (depth 1 via chrome, 0 contextual links!)
			await pChromeMoney.setContent(`<!doctype html><html><head><title>Biometric Turnstile Access | GridSec</title>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Service","name":"Biometric Turnstile Access"}</script></head>
<body>${sharedNav}<main><h1>Biometric Turnstile Access</h1><p>${generateUniqueEditorialParagraph('bio', 85)}</p></main></body></html>`);

			// Unreachable orphan page (depth undefined -> inapplicable for crawl-depth and chrome-only-orphan)
			await pOrphan.setContent(`<!doctype html><html><head><title>Unlinked Whitepaper | GridSec</title></head>
<body>${sharedNav}<main><h1>Unlinked Security Whitepaper</h1><p>${generateUniqueEditorialParagraph('orphan', 85)}</p></main></body></html>`);

			const scanner = new ContentSEOScanner();
			const entries = [
				{ page: pHome, id: 'p0', url: 'https://www.gridsec.test/' },
				{ page: pHub, id: 'p1', url: 'https://www.gridsec.test/services/hub' },
				{ page: pCat, id: 'p2', url: 'https://www.gridsec.test/guides/category' },
				{ page: pSub, id: 'p3', url: 'https://www.gridsec.test/guides/subtopic' },
				{
					page: pDeep,
					id: 'p4',
					url: 'https://www.gridsec.test/resources/archive/2024/deep-guide'
				},
				{
					page: pChromeMoney,
					id: 'p5',
					url: 'https://www.gridsec.test/services/biometric-access'
				},
				{ page: pOrphan, id: 'p6', url: 'https://www.gridsec.test/whitepaper' }
			];

			const rawResults = [];
			for (const entry of entries) {
				rawResults.push(
					await scanner.scanPage(makeContext(entry.page, entry.id, entry.url), {
						skipSettle: true
					})
				);
			}

			const provenance: Provenance = {
				version: '1.0.0',
				job_id: 'graph-job',
				base_url: 'https://www.gridsec.test',
				pages: entries.map((e) => ({
					id: e.id,
					url: e.url,
					path: new URL(e.url).pathname
				}))
			};

			const finalized = await scanner.finalizePageResults(provenance, rawResults);

			// Rule 5 (crawl-depth): p0..p3 and p5 (depth 1 via nav) pass; p4 (depth 4) fails; p6 (orphan) is inapplicable!
			for (const idx of [0, 1, 2, 3, 5]) {
				expect(
					finalized[idx]!.rules?.find((r) => r.ruleId === 'content-seo-crawl-depth')?.outcome
				).toBe('pass');
			}
			const deepIssue = finalized[4]!.issues.find((i) => i.id === 'content-seo-crawl-depth');
			expect(deepIssue).toBeDefined();
			expect(deepIssue?.severity).toBe('minor');
			expect(deepIssue?.category).toBe('link-graph');
			expect(deepIssue?.metadata?.crawlDepth).toBe(4);
			expect(deepIssue?.metadata?.maxRecommendedDepth).toBe(3);
			expect(deepIssue?.metadata?.shortestPath).toEqual([
				'https://www.gridsec.test/',
				'https://www.gridsec.test/services/hub',
				'https://www.gridsec.test/guides/category',
				'https://www.gridsec.test/guides/subtopic',
				'https://www.gridsec.test/resources/archive/2024/deep-guide'
			]);
			expect(
				finalized[6]!.rules?.find((r) => r.ruleId === 'content-seo-crawl-depth')?.outcome
			).toBe('inapplicable');

			// Rule 6 (chrome-only-orphan):
			// - p5 (/services/biometric-access) has incomingChromeLinks: 6, incomingContextualLinks: 0 -> FAIL!
			// - p1 (/services/hub) is commercial AND receives contextual link from Home -> PASS!
			// - p2 (/guides/category) is non-commercial -> INAPPLICABLE!
			const chromeOrphanIssue = finalized[5]!.issues.find(
				(i) => i.id === 'content-seo-chrome-only-orphan'
			);
			expect(chromeOrphanIssue).toBeDefined();
			expect(chromeOrphanIssue?.severity).toBe('minor');
			expect(chromeOrphanIssue?.category).toBe('link-graph');
			expect(chromeOrphanIssue?.metadata?.incomingContextualLinks).toBe(0);
			expect(chromeOrphanIssue?.metadata?.incomingChromeLinks).toBe(6);
			expect(chromeOrphanIssue?.metadata?.commercialSignal).toContain('commercial-url-path');
			expect(chromeOrphanIssue?.metadata?.commercialSignal).toContain('json-ld:Service');

			expect(
				finalized[1]!.rules?.find((r) => r.ruleId === 'content-seo-chrome-only-orphan')?.outcome
			).toBe('pass');
			expect(
				finalized[2]!.rules?.find((r) => r.ruleId === 'content-seo-chrome-only-orphan')?.outcome
			).toBe('inapplicable');
		} finally {
			await ctx.close();
		}
	});

	it('Rule 7 (trust-and-nap-consistency): flags missing Privacy/Contact trust pages and cross-page JSON-LD / tel: NAP conflicts on origin anchor; passes consistent origin; marks incomplete in verification mode', async () => {
		const ctx = await browser!.newContext({ viewport: { width: 1280, height: 720 } });
		const [b1, b2, b3, g1, g2, g3] = (await Promise.all(
			Array.from({ length: 6 }, () => ctx.newPage())
		)) as [Page, Page, Page, Page, Page, Page];

		try {
			// Bad origin: LocalBusiness schema, NO /privacy link anywhere, conflicting JSON-LD phones & emails across pages, and tel: link never matches JSON-LD
			await b1.setContent(`<!doctype html><html><head>
<title>Home | BrokenNAP Corp</title>
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"LocalBusiness","name":"BrokenNAP","telephone":"+1-416-555-0100","email":"info@brokennap.test"}
</script></head>
<body><main><h1>BrokenNAP Security</h1><p>${generateUniqueEditorialParagraph('bad1', 85)}</p><a href="tel:+19055559999">Call 905-555-9999</a></main></body></html>`);

			await b2.setContent(`<!doctype html><html><head>
<title>Alarm Systems | BrokenNAP Corp</title>
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"LocalBusiness","name":"BrokenNAP","telephone":"+1-416-555-0188","email":"legacy@old-broken.test"}
</script></head>
<body><main><h1>Alarm Systems</h1><p>${generateUniqueEditorialParagraph('bad2', 85)}</p></main></body></html>`);

			await b3.setContent(`<!doctype html><html><head><title>Pricing | BrokenNAP Corp</title></head>
<body><main><h1>Alarm Monitoring Pricing</h1><p>${generateUniqueEditorialParagraph('bad3', 85)}</p></main></body></html>`);

			// Good origin: consistent LocalBusiness phone & email, matching tel: link, reachable /privacy-policy and /about links
			const goodFooter = `<footer><a href="/about">About</a><a href="/contact">Contact</a><a href="/privacy-policy">Privacy Policy</a></footer>`;
			await g1.setContent(`<!doctype html><html><head>
<title>Home | CleanTrust Security</title>
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"LocalBusiness","name":"CleanTrust","telephone":"+1-647-555-0144","email":"hello@cleantrust.test"}
</script></head>
<body><main><h1>CleanTrust Security</h1><p>${generateUniqueEditorialParagraph('good1', 85)}</p><a href="tel:+16475550144">Call (647) 555-0144</a></main>${goodFooter}</body></html>`);

			await g2.setContent(`<!doctype html><html><head>
<title>About CleanTrust | CleanTrust Security</title>
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"LocalBusiness","name":"CleanTrust","telephone":"(647) 555-0144","email":"hello@cleantrust.test"}
</script></head>
<body><main><h1>About Our Licensed Engineers</h1><p>${generateUniqueEditorialParagraph('good2', 85)}</p></main>${goodFooter}</body></html>`);

			await g3.setContent(`<!doctype html><html><head><title>Privacy Policy | CleanTrust Security</title></head>
<body><main><h1>Privacy Policy</h1><p>Privacy terms.</p></main>${goodFooter}</body></html>`);

			const badScanner = new ContentSEOScanner();
			const rb1 = await badScanner.scanPage(makeContext(b1, 'b1', 'https://www.brokennap.test/'), {
				skipSettle: true
			});
			const rb2 = await badScanner.scanPage(
				makeContext(b2, 'b2', 'https://www.brokennap.test/alarms'),
				{ skipSettle: true }
			);
			const rb3 = await badScanner.scanPage(
				makeContext(b3, 'b3', 'https://www.brokennap.test/pricing'),
				{ skipSettle: true }
			);

			const badProvenance: Provenance = {
				version: '1.0.0',
				job_id: 'bad-nap-job',
				base_url: 'https://www.brokennap.test',
				pages: [
					{ id: 'b1', url: 'https://www.brokennap.test/', path: '/' },
					{ id: 'b2', url: 'https://www.brokennap.test/alarms', path: '/alarms' },
					{ id: 'b3', url: 'https://www.brokennap.test/pricing', path: '/pricing' }
				]
			};

			const badFinal = await badScanner.finalizePageResults(badProvenance, [rb2, rb1, rb3]);
			// Anchor is lexicographically smallest URL: https://www.brokennap.test/ (index 1 in [rb2, rb1, rb3])
			const anchorRes = badFinal.find((p) => p.url === 'https://www.brokennap.test/')!;
			const nonAnchorRes = badFinal.find((p) => p.url === 'https://www.brokennap.test/alarms')!;
			expect(
				nonAnchorRes.issues.some((i) => i.id === 'content-seo-trust-and-nap-consistency')
			).toBe(false);

			const trustIssue = anchorRes.issues.find(
				(i) => i.id === 'content-seo-trust-and-nap-consistency'
			);
			expect(trustIssue).toBeDefined();
			expect(trustIssue?.severity).toBe('minor');
			expect(trustIssue?.category).toBe('eeat');
			expect(trustIssue?.scope).toBe('origin');

			const missingTrust = trustIssue?.metadata?.missingTrustSignals as string[];
			const phoneDisc = trustIssue?.metadata?.phoneDiscrepancies as string[];
			const emailDisc = trustIssue?.metadata?.emailDiscrepancies as string[];
			expect(missingTrust.some((m) => m.includes('Privacy Policy'))).toBe(true);
			expect(phoneDisc).toHaveLength(2);
			expect(emailDisc).toHaveLength(1);

			// Good origin passes cleanly
			const goodScanner = new ContentSEOScanner();
			const rg1 = await goodScanner.scanPage(
				makeContext(g1, 'g1', 'https://www.cleantrust.test/'),
				{ skipSettle: true }
			);
			const rg2 = await goodScanner.scanPage(
				makeContext(g2, 'g2', 'https://www.cleantrust.test/about'),
				{ skipSettle: true }
			);
			const rg3 = await goodScanner.scanPage(
				makeContext(g3, 'g3', 'https://www.cleantrust.test/privacy-policy'),
				{ skipSettle: true }
			);

			const goodProvenance: Provenance = {
				version: '1.0.0',
				job_id: 'good-nap-job',
				base_url: 'https://www.cleantrust.test',
				pages: [
					{ id: 'g1', url: 'https://www.cleantrust.test/', path: '/' },
					{ id: 'g2', url: 'https://www.cleantrust.test/about', path: '/about' },
					{
						id: 'g3',
						url: 'https://www.cleantrust.test/privacy-policy',
						path: '/privacy-policy'
					}
				]
			};

			const goodFinal = await goodScanner.finalizePageResults(goodProvenance, [rg1, rg2, rg3]);
			expect(
				goodFinal.some((p) =>
					p.issues.some((i) => i.id === 'content-seo-trust-and-nap-consistency')
				)
			).toBe(false);
			expect(
				goodFinal[0]!.rules?.find((r) => r.ruleId === 'content-seo-trust-and-nap-consistency')
					?.outcome
			).toBe('pass');

			// Verification mode marks all 5 cross-page rules incomplete
			process.env.SCAN_PURPOSE = 'verification';
			const verified = await goodScanner.finalizePageResults(goodProvenance, [
				{ ...rg1, issues: [], rules: [] }
			]);
			for (const crossRuleId of [
				'content-seo-near-duplicate-pages',
				'content-seo-keyword-cannibalization',
				'content-seo-crawl-depth',
				'content-seo-chrome-only-orphan',
				'content-seo-trust-and-nap-consistency'
			]) {
				expect(verified[0]!.rules?.find((r) => r.ruleId === crossRuleId)?.outcome).toBe(
					'incomplete'
				);
			}
		} finally {
			await ctx.close();
		}
	});

	it('does not treat AI-crawler-scoped X-Robots-Tag (GPTBot: noindex) as Googlebot noindex', async () => {
		const ctx = await browser!.newContext({ viewport: { width: 1280, height: 720 } });
		const page = await ctx.newPage();

		try {
			await page.setContent(`<!doctype html>
<html>
<head><title>Short Service Page</title></head>
<body><main><h1>Short Service</h1><p>Brief copy only.</p></main></body>
</html>`);

			const scanner = new ContentSEOScanner();
			const res = await scanner.scanPage(
				makeContext(page, 'p-gptbot', 'https://www.sentinel.test/services/monitoring', {
					headers: { 'x-robots-tag': 'GPTBot: noindex' }
				}),
				{ skipSettle: true }
			);

			// Because GPTBot: noindex does NOT block Googlebot, thin-main-copy must still evaluate (fail), not be skipped as inapplicable!
			expect(res.issues.some((i) => i.id === 'content-seo-thin-main-copy')).toBe(true);
		} finally {
			await ctx.close();
		}
	});
});
