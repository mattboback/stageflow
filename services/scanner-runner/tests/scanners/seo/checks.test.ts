import { describe, expect, it } from 'vitest';

import type { PageSEOData } from '../../../src/scanners/seo/types';

import { SEO_CHECKS } from '../../../src/scanners/seo/checks';
import { parseBlockedAiCrawlersFromPage } from '../../../src/scanners/seo/checks/indexing';
import { SEO_FIXES } from '../../../src/scanners/seo/fix-guidance';

function baseData(overrides: Partial<PageSEOData> = {}): PageSEOData {
	return {
		title: 'A reasonably sized title for search engines',
		description:
			'A meta description that is long enough to satisfy typical search result snippets.',
		canonical: 'https://example.com/page',
		robots: null,
		viewport: 'width=device-width, initial-scale=1',
		charset: 'utf-8',
		language: 'en',
		headings: [{ level: 1, text: 'Heading', selector: 'body > h1', html: '<h1>Heading</h1>' }],
		images: [
			{
				src: 'https://example.com/a.png',
				alt: 'Alt',
				width: 10,
				height: 10,
				selector: 'body > img',
				html: '<img src="https://example.com/a.png" alt="Alt">'
			}
		],
		links: [
			{
				href: '/internal',
				resolvedUrl: 'https://example.com/internal',
				text: 'Internal Documentation',
				isInternal: true,
				hasNofollow: false,
				selector: 'nav > a',
				html: '<a href="/internal">Internal Documentation</a>'
			}
		],
		ogTags: {
			'og:title': 'OG Title',
			'og:description': 'OG Desc',
			'og:image': 'https://example.com/og.png',
			'og:url': 'https://example.com/page',
			'og:type': 'website'
		},
		twitterTags: {
			'twitter:card': 'summary_large_image'
		},
		structuredData: [
			{
				'@context': 'https://schema.org',
				'@type': 'WebSite',
				name: 'Example',
				url: 'https://example.com'
			}
		],
		structuredDataBlocks: [
			{
				raw: '{"@context":"https://schema.org","@type":"WebSite","name":"Example","url":"https://example.com"}',
				parsed: {
					'@context': 'https://schema.org',
					'@type': 'WebSite',
					name: 'Example',
					url: 'https://example.com'
				},
				selector: 'head > script',
				html: '<script type="application/ld+json">...</script>'
			}
		],
		wordCount: 500,
		url: 'https://example.com/page',
		...overrides
	};
}

function getCheck(id: string) {
	const check = SEO_CHECKS.find((c) => c.id === id);
	if (!check) {
		throw new Error(`missing check: ${id}`);
	}

	return check;
}

describe('SEO checks', () => {
	it('has SEO_FIXES guidance for every registered per-page SEO check', () => {
		for (const check of SEO_CHECKS) {
			expect(SEO_FIXES[check.id]).toBeDefined();
			expect(SEO_FIXES[check.id]!.length).toBeGreaterThan(10);
		}
	});

	// === META CHECKS ===
	describe('meta checks', () => {
		it('flags a missing title with before/after head remediation', () => {
			const result = getCheck('missing-title').check(baseData({ title: null }));
			expect(result?.passed).toBe(false);
			expect(result?.remediation?.afterCode).toContain('<title>');
		});

		it('passes (outcome: pass) when title exists, and marks title-length inapplicable when missing', () => {
			expect(getCheck('missing-title').check(baseData())).toEqual({ passed: true, message: '' });
			expect(getCheck('title-length').check(baseData({ title: null }))).toBeNull();
		});

		it('flags title too short and too long, and passes optimal length', () => {
			const shortRes = getCheck('title-length').check(baseData({ title: 'Short' }));
			expect(shortRes?.passed).toBe(false);
			expect(shortRes?.message).toContain('too short');

			const longRes = getCheck('title-length').check(baseData({ title: 'A'.repeat(70) }));
			expect(longRes?.passed).toBe(false);
			expect(longRes?.message).toContain('too long');

			expect(getCheck('title-length').check(baseData({ title: 'A'.repeat(55) }))).toEqual({
				passed: true,
				message: ''
			});
		});

		it('handles missing and invalid-length meta descriptions cleanly', () => {
			expect(getCheck('missing-description').check(baseData({ description: null }))?.passed).toBe(
				false
			);
			expect(getCheck('description-length').check(baseData({ description: null }))).toBeNull();
			expect(
				getCheck('description-length').check(baseData({ description: 'Too short' }))?.passed
			).toBe(false);
			expect(
				getCheck('description-length').check(baseData({ description: 'A'.repeat(180) }))?.passed
			).toBe(false);
			expect(getCheck('description-length').check(baseData())).toEqual({
				passed: true,
				message: ''
			});
		});
	});

	// === SOCIAL CHECKS ===
	describe('social checks', () => {
		it('flags missing og:image and passes when required og tags present', () => {
			const missingImg = getCheck('missing-og-tags').check(
				baseData({ ogTags: { 'og:title': 'T', 'og:description': 'D' } })
			);
			expect(missingImg?.passed).toBe(false);
			expect(missingImg?.message).toContain('og:image');

			expect(getCheck('missing-og-tags').check(baseData())).toEqual({ passed: true, message: '' });
		});

		it('validates invalid-social-image and incomplete-social-meta', () => {
			expect(
				getCheck('invalid-social-image').check(baseData({ ogTags: {}, twitterTags: {} }))
			).toBeNull();

			const relImg = getCheck('invalid-social-image').check(
				baseData({ ogTags: { ...baseData().ogTags, 'og:image': '/relative.png' } })
			);
			expect(relImg?.passed).toBe(false);
			expect(relImg?.remediation?.afterCode).toContain('https://example.com/relative.png');

			expect(getCheck('invalid-social-image').check(baseData())).toEqual({
				passed: true,
				message: ''
			});

			const incomplete = getCheck('incomplete-social-meta').check(
				baseData({
					ogTags: { 'og:title': 'T', 'og:url': 'https://example.com/other' },
					twitterTags: {}
				})
			);
			expect(incomplete?.passed).toBe(false);
			expect(incomplete?.message).toContain('does not match canonical');
			expect(incomplete?.message).toContain('missing og:type');
			expect(incomplete?.message).toContain('missing twitter:card');
		});

		it('validates social-image-metadata for SVG format, missing alt text, and missing or undersized dimensions', () => {
			// Inapplicable when og:image is missing or relative (handled by missing-og-tags / invalid-social-image)
			expect(
				getCheck('social-image-metadata').check(
					baseData({ ogTags: { 'og:title': 'T', 'og:description': 'D' } })
				)
			).toBeNull();
			expect(
				getCheck('social-image-metadata').check(
					baseData({ ogTags: { ...baseData().ogTags, 'og:image': '/relative.png' } })
				)
			).toBeNull();

			// Flags SVG og:image, missing alt, and undersized dimensions
			const badMeta = getCheck('social-image-metadata').check(
				baseData({
					ogTags: {
						...baseData().ogTags,
						'og:image': 'https://example.com/brand-card.svg',
						'og:image:width': '400',
						'og:image:height': '200'
					},
					twitterTags: {}
				})
			);
			expect(badMeta?.passed).toBe(false);
			expect(badMeta?.details).toMatchObject({
				ogImage: 'https://example.com/brand-card.svg',
				width: 400,
				height: 200,
				hasAlt: false
			});
			expect(badMeta?.message).toContain('SVG');
			expect(badMeta?.message).toContain('alt text');
			expect(badMeta?.message).toContain('400x200');
			expect(badMeta?.remediation?.afterCode).toContain('property="og:image:width"');

			// Passes with raster image, >= 600x315 dimensions, and alt text (either og:image:alt or twitter:image:alt)
			const goodMeta = getCheck('social-image-metadata').check(
				baseData({
					ogTags: {
						...baseData().ogTags,
						'og:image': 'https://example.com/share-card.webp',
						'og:image:width': '1200',
						'og:image:height': '630',
						'og:image:alt': 'Product dashboard overview'
					}
				})
			);
			expect(goodMeta).toEqual({ passed: true, message: '' });
		});
	});

	// === TECHNICAL & CANONICAL CHECKS ===
	describe('technical checks', () => {
		it('checks missing-canonical, missing-viewport, missing-language, missing-structured-data', () => {
			expect(
				getCheck('missing-canonical').check(baseData({ canonical: null, canonicalTags: [] }))
					?.passed
			).toBe(false);
			expect(getCheck('missing-canonical').check(baseData())).toEqual({
				passed: true,
				message: ''
			});
			expect(getCheck('missing-viewport').check(baseData({ viewport: null }))?.passed).toBe(false);
			expect(getCheck('missing-language').check(baseData({ language: null }))?.passed).toBe(false);
			expect(
				getCheck('missing-structured-data').check(
					baseData({ structuredData: [], structuredDataBlocks: [] })
				)?.passed
			).toBe(false);
			expect(getCheck('missing-structured-data').check(baseData())).toEqual({
				passed: true,
				message: ''
			});
		});

		it('flags relative, fragmented, http-on-https, body-placed, and conflicting canonical tags', () => {
			expect(
				getCheck('invalid-canonical').check(baseData({ canonical: null, canonicalTags: [] }))
			).toBeNull();

			const badCanonical = getCheck('invalid-canonical').check(
				baseData({
					url: 'https://example.com/page',
					canonical: '/page#top',
					canonicalTags: [
						{
							href: '/page#top',
							inHead: false,
							selector: 'body > link',
							html: '<link rel="canonical" href="/page#top">'
						},
						{
							href: 'http://example.com/different',
							inHead: true,
							selector: 'head > link',
							html: '<link rel="canonical" href="http://example.com/different">'
						}
					]
				})
			);

			expect(badCanonical?.passed).toBe(false);
			expect(badCanonical?.message).toContain('outside <head>');
			expect(badCanonical?.message).toContain('relative canonical');
			expect(badCanonical?.message).toContain('#fragment');
			expect(badCanonical?.message).toContain('insecure http://');
			expect(badCanonical?.message).toContain('conflicting canonical');
			expect(badCanonical?.nodes).toHaveLength(2);
		});

		it('validates crawl-budget-hygiene (inapplicable in static mode or without headers; flags slow TTFB or >10KB uncompressed HTML)', () => {
			// No navigation headers (e.g. page.setContent()) -> inapplicable
			expect(getCheck('crawl-budget-hygiene').check(baseData())).toBeNull();
			expect(
				getCheck('crawl-budget-hygiene').check(
					baseData({
						hasNavigationHeaders: false,
						htmlByteLength: 85_000,
						contentEncoding: null
					})
				)
			).toBeNull();

			// Static mode -> inapplicable even if headers exist
			expect(
				getCheck('crawl-budget-hygiene').check(
					baseData({
						provenanceMode: 'static',
						hasNavigationHeaders: true,
						htmlByteLength: 85_000,
						contentEncoding: null
					})
				)
			).toBeNull();

			// Flags uncompressed > 10 KB HTML and slow TTFB > 1500ms
			const slowUncompressed = getCheck('crawl-budget-hygiene').check(
				baseData({
					hasNavigationHeaders: true,
					statusCode: 200,
					ttfbMs: 1840,
					contentEncoding: null,
					htmlByteLength: 42_000
				})
			);
			expect(slowUncompressed?.passed).toBe(false);
			expect(slowUncompressed?.details).toMatchObject({
				ttfbMs: 1840,
				contentEncoding: null,
				htmlByteLength: 42_000
			});
			expect(slowUncompressed?.message).toContain('1840ms');
			expect(slowUncompressed?.message).toContain('42000 bytes');

			// Passes when compressed and fast TTFB
			const healthy = getCheck('crawl-budget-hygiene').check(
				baseData({
					hasNavigationHeaders: true,
					statusCode: 200,
					ttfbMs: 210,
					contentEncoding: 'br',
					htmlByteLength: 64_000
				})
			);
			expect(healthy).toEqual({ passed: true, message: '' });
		});
	});

	// === STRUCTURED DATA CHECKS ===
	describe('structured-data checks', () => {
		it('catches invalid JSON-LD syntax with parseError and <script> DOM node', () => {
			const res = getCheck('invalid-structured-data').check(
				baseData({
					structuredData: [],
					structuredDataBlocks: [
						{
							raw: '{"@context": "https://schema.org",}',
							parseError: 'Unexpected token } in JSON',
							selector: 'head > script:nth-of-type(1)',
							html: '<script type="application/ld+json">{"@context": "https://schema.org",}</script>'
						}
					]
				})
			);
			expect(res?.passed).toBe(false);
			expect(res?.nodes?.[0]?.selector).toBe('head > script:nth-of-type(1)');
		});

		it('validates @context, @type, @graph, and Rich Result fields for Article, Product, Organization, BreadcrumbList, FAQPage, WebSite', () => {
			const badArticle = getCheck('malformed-schema-org').check(
				baseData({
					structuredData: [{ '@context': 'https://schema.org', '@type': 'Article' }],
					structuredDataBlocks: []
				})
			);
			expect(badArticle?.passed).toBe(false);
			expect(badArticle?.message).toContain('headline');

			const badProduct = getCheck('malformed-schema-org').check(
				baseData({
					structuredData: [
						{ '@context': 'https://schema.org', '@type': 'Product', name: 'Widget' }
					],
					structuredDataBlocks: []
				})
			);
			expect(badProduct?.passed).toBe(false);
			expect(badProduct?.message).toContain('offers');

			const validGraph = getCheck('malformed-schema-org').check(
				baseData({
					structuredData: [
						{
							'@context': 'https://schema.org',
							'@graph': [
								{ '@type': 'Organization', name: 'Acme', url: 'https://acme.example' },
								{
									'@type': 'BreadcrumbList',
									itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Home' }]
								},
								{
									'@type': 'FAQPage',
									mainEntity: [{ '@type': 'Question', name: 'Q1' }]
								}
							]
						}
					],
					structuredDataBlocks: []
				})
			);
			expect(validGraph).toEqual({ passed: true, message: '' });
		});
	});

	// === INDEXING CHECKS ===
	describe('indexing checks', () => {
		it('compares directives only for overlapping crawlers', () => {
			const check = getCheck('conflicting-robots');
			expect(
				check.check(baseData({ xRobotsTag: 'googlebot: index, bingbot: noindex' }))?.passed
			).toBe(true);
			expect(
				check.check(baseData({ xRobotsTag: 'googlebot: index, noindex, bingbot: follow' }))?.passed
			).toBe(false);
			expect(
				getCheck('noindex-detected').check(
					baseData({ xRobotsTag: 'GPTBot: noindex, googlebot: index' })
				)?.passed
			).toBe(true);
		});
		it('flags noindex in meta robots or X-Robots-Tag, conflicting directives, and noindex + non-self canonical', () => {
			const noindexRes = getCheck('noindex-detected').check(
				baseData({ xRobotsTag: 'googlebot: noindex' })
			);
			expect(noindexRes?.passed).toBe(false);

			// GPTBot-only X-Robots-Tag does NOT false-positive search noindex!
			const aiOnly = getCheck('noindex-detected').check(
				baseData({ xRobotsTag: 'GPTBot: noindex' })
			);
			expect(aiOnly?.passed).toBe(true);

			const conflictRes = getCheck('conflicting-robots').check(
				baseData({
					metaRobotsTags: [{ name: 'robots', content: 'index, follow', selector: 'head > meta' }],
					xRobotsTag: 'noindex'
				})
			);
			expect(conflictRes?.passed).toBe(false);
			expect(conflictRes?.message).toContain('X-Robots-Tag');

			const nonSelfNoindex = getCheck('noindex-non-self-canonical').check(
				baseData({
					robots: 'noindex',
					url: 'https://example.com/page-a',
					canonical: 'https://example.com/page-b'
				})
			);
			expect(nonSelfNoindex?.passed).toBe(false);
		});

		it('detects comma-joined AI crawler X-Robots-Tag directives, scopes noindex-detected to googlebot, and deduplicates unscoped robots conflicts', () => {
			expect(
				parseBlockedAiCrawlersFromPage(
					baseData({ xRobotsTag: 'googlebot: index, GPTBot: noindex, ClaudeBot: noai' })
				)
			).toEqual(['GPTBot', 'ClaudeBot']);

			// Bingbot-only noindex does not trigger Googlebot-scoped noindex-detected
			expect(
				getCheck('noindex-detected').check(baseData({ xRobotsTag: 'bingbot: noindex' }))?.passed
			).toBe(true);

			// Unscoped conflict reported once under 'robots:', not repeated for both googlebot and bingbot
			const unscopedConflict = getCheck('conflicting-robots').check(
				baseData({
					metaRobotsTags: [{ name: 'robots', content: 'index, follow', selector: 'head > meta' }],
					xRobotsTag: 'noindex'
				})
			);
			expect(unscopedConflict?.passed).toBe(false);
			const conflictList = unscopedConflict?.details?.conflicts as string[] | undefined;
			expect(conflictList).toHaveLength(1);
			expect(conflictList?.[0]).toContain('robots:');
		});
	});

	// === HREFLANG CHECKS ===
	describe('hreflang checks', () => {
		it('accepts UN M.49 3-digit numeric region subtags like es-419', () => {
			const res = getCheck('invalid-hreflang').check(
				baseData({
					url: 'https://example.com/es-419',
					canonical: 'https://example.com/es-419',
					hreflangTags: [
						{ hreflang: 'es-419', href: 'https://example.com/es-419' },
						{ hreflang: 'x-default', href: 'https://example.com/es-419' }
					]
				})
			);
			expect(res).toEqual({ passed: true, message: '' });
		});
		it('catches en-UK -> en-GB, relative hrefs, duplicate codes, missing self, and missing x-default', () => {
			const invalidUk = getCheck('invalid-hreflang').check(
				baseData({
					hreflangTags: [
						{
							hreflang: 'en-UK',
							href: '/uk/page',
							selector: 'head > link:nth-of-type(1)',
							html: '<link rel="alternate" hreflang="en-UK" href="/uk/page">'
						},
						{
							hreflang: 'en-uk',
							href: 'https://example.com/uk',
							selector: 'head > link:nth-of-type(2)',
							html: '<link rel="alternate" hreflang="en-uk" href="https://example.com/uk">'
						}
					]
				})
			);
			expect(invalidUk?.passed).toBe(false);
			expect(invalidUk?.message).toContain('en-GB');
			expect(invalidUk?.message).toContain('non-absolute href');
			expect(invalidUk?.message).toContain('duplicate');

			const missingSelfAndDefault = baseData({
				url: 'https://example.com/en',
				canonical: 'https://example.com/en',
				hreflangTags: [
					{ hreflang: 'es', href: 'https://example.com/es' },
					{ hreflang: 'fr', href: 'https://example.com/fr' }
				]
			});
			expect(getCheck('hreflang-missing-self').check(missingSelfAndDefault)?.passed).toBe(false);
			expect(getCheck('hreflang-missing-x-default').check(missingSelfAndDefault)?.passed).toBe(
				false
			);

			const completeHreflang = baseData({
				url: 'https://example.com/en',
				canonical: 'https://example.com/en',
				hreflangTags: [
					{ hreflang: 'en-GB', href: 'https://example.com/en' },
					{ hreflang: 'es-ES', href: 'https://example.com/es' },
					{ hreflang: 'x-default', href: 'https://example.com/en' }
				]
			});
			expect(getCheck('invalid-hreflang').check(completeHreflang)).toEqual({
				passed: true,
				message: ''
			});
			expect(getCheck('hreflang-missing-self').check(completeHreflang)).toEqual({
				passed: true,
				message: ''
			});
			expect(getCheck('hreflang-missing-x-default').check(completeHreflang)).toEqual({
				passed: true,
				message: ''
			});
		});
	});

	// === IMAGE & HEADING & CONTENT/LINK CHECKS ===
	describe('image, heading, and link/content checks', () => {
		it('handles inapplicable preconditions (null) vs passing ({ passed: true }) and attaches DOM nodes', () => {
			expect(getCheck('images-missing-alt').check(baseData({ images: [] }))).toBeNull();
			expect(getCheck('images-missing-alt').check(baseData())).toEqual({
				passed: true,
				message: ''
			});

			const missingAlt = getCheck('images-missing-alt').check(
				baseData({
					images: [
						{ src: 'https://example.com/a.png', alt: '', width: 10, height: 10 },
						{
							src: 'https://example.com/b.png',
							alt: null,
							width: 10,
							height: 10,
							selector: 'main > img',
							html: '<img src="https://example.com/b.png">'
						}
					]
				})
			);
			expect(missingAlt?.passed).toBe(false);
			expect(missingAlt?.nodes?.[0]?.selector).toBe('main > img');

			expect(
				getCheck('heading-hierarchy').check(baseData({ headings: [{ level: 1, text: 'Only' }] }))
			).toBeNull();
			expect(
				getCheck('heading-hierarchy').check(
					baseData({
						headings: [
							{ level: 1, text: 'H1' },
							{ level: 2, text: 'H2' }
						]
					})
				)
			).toEqual({ passed: true, message: '' });

			const emptyHeading = getCheck('empty-headings').check(
				baseData({
					headings: [
						{ level: 1, text: 'Valid' },
						{ level: 2, text: '', isEmpty: true, selector: 'main > h2', html: '<h2></h2>' }
					]
				})
			);
			expect(emptyHeading?.passed).toBe(false);
			expect(emptyHeading?.nodes?.[0]?.selector).toBe('main > h2');

			// Dead-end page, internal-nofollow, generic-link-text
			expect(getCheck('dead-end-page').check(baseData({ links: [] }))?.passed).toBe(false);
			expect(
				getCheck('internal-nofollow').check(
					baseData({
						links: [
							{
								href: '/docs',
								text: 'Docs',
								isInternal: true,
								hasNofollow: true,
								selector: 'a.nf',
								html: '<a class="nf" href="/docs" rel="nofollow">Docs</a>'
							}
						]
					})
				)?.nodes?.[0]?.selector
			).toBe('a.nf');

			const genericLink = getCheck('generic-link-text').check(
				baseData({
					links: [
						{
							href: '/pricing',
							text: 'Click here!',
							isInternal: true,
							hasNofollow: false,
							selector: 'a.cta',
							html: '<a class="cta" href="/pricing">Click here!</a>'
						}
					]
				})
			);
			expect(genericLink?.passed).toBe(false);
			expect(genericLink?.nodes?.[0]?.selector).toBe('a.cta');

			expect(getCheck('thin-content').check(baseData({ wordCount: 42 }))?.passed).toBe(false);
			expect(getCheck('thin-content').check(baseData({ wordCount: 267 }))).toEqual({
				passed: true,
				message: ''
			});
		});
	});
});
