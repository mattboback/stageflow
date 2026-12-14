import { SEO_FIXES } from '../fix-guidance';
import {
	buildCheckNodes,
	cleanCanonicalUrl,
	escapeHtmlAttr,
	escapeHtmlText,
	htmlRemediation,
	normalizeUrlForComparison
} from '../remediation';
import type { CanonicalTagData, SEOCheck } from '../types';

export const TECHNICAL_CHECKS: SEOCheck[] = [
	{
		id: 'missing-canonical',
		title: 'Missing Canonical URL',
		severity: 'moderate',
		category: 'technical',
		helpUrl: 'https://moz.com/learn/seo/canonicalization',
		check: (data) => {
			const hasAnyCanonical =
				Boolean(data.canonical) ||
				Boolean(data.canonicalTags?.some((tag) => tag.href.trim().length > 0));
			if (!hasAnyCanonical) {
				const preferred = cleanCanonicalUrl(data.url);
				return {
					passed: false,
					message: 'Page is missing a canonical URL. This helps prevent duplicate content issues.',
					scope: 'page',
					remediation: htmlRemediation({
						summary: SEO_FIXES['missing-canonical'] ?? 'Add a canonical <link> inside <head>.',
						afterCode: `<link rel="canonical" href="${escapeHtmlAttr(preferred)}">`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'invalid-canonical',
		title: 'Invalid Canonical Tag',
		severity: 'serious',
		category: 'technical',
		helpUrl:
			'https://developers.google.com/search/docs/crawling-indexing/consolidate-duplicate-urls',
		check: (data) => {
			const tags: CanonicalTagData[] =
				data.canonicalTags && data.canonicalTags.length > 0
					? data.canonicalTags
					: data.canonical !== null
						? [{ href: data.canonical, inHead: true, source: 'html' }]
						: [];

			if (tags.length === 0) {
				return null;
			}

			const problems: string[] = [];
			const badTagSet = new Set<CanonicalTagData>();

			for (const tag of tags) {
				const rawHref = tag.href.trim();
				if (!tag.inHead) {
					problems.push('<link rel="canonical"> placed outside <head> (ignored by search engines)');
					badTagSet.add(tag);
				}
				if (!rawHref) {
					problems.push('empty canonical href attribute');
					badTagSet.add(tag);
					continue;
				}
				if (!/^https?:\/\//i.test(rawHref)) {
					problems.push(`relative canonical URL "${rawHref}" (use an absolute https:// URL)`);
					badTagSet.add(tag);
				}
				if (rawHref.includes('#')) {
					problems.push(`canonical URL "${rawHref}" contains a #fragment`);
					badTagSet.add(tag);
				}
				try {
					const parsed = new URL(rawHref, data.url);
					if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
						problems.push(`unsupported canonical scheme "${parsed.protocol}"`);
						badTagSet.add(tag);
					} else if (
						data.provenanceMode !== 'static' &&
						data.url.startsWith('https://') &&
						parsed.protocol === 'http:'
					) {
						problems.push(`insecure http:// canonical "${rawHref}" on an https:// page`);
						badTagSet.add(tag);
					}
				} catch {
					problems.push(`malformed canonical URL "${rawHref}"`);
					badTagSet.add(tag);
				}
			}

			if (tags.length > 1) {
				const resolvedSet = new Set(
					tags.map((t) => normalizeUrlForComparison(t.href, data.url) ?? t.href.trim())
				);
				if (resolvedSet.size > 1) {
					problems.push(`multiple conflicting canonical URLs (${[...resolvedSet].join(', ')})`);
					for (const t of tags) {
						badTagSet.add(t);
					}
				}
			}

			if (problems.length > 0) {
				const uniqueProblems = [...new Set(problems)];
				const nodes = buildCheckNodes([...badTagSet], SEO_FIXES['invalid-canonical']);
				const preferred = cleanCanonicalUrl(data.url).replace(/^http:\/\//i, (m) =>
					data.url.startsWith('https://') ? 'https://' : m
				);
				return {
					passed: false,
					message: `Invalid canonical configuration: ${uniqueProblems.join('; ')}.`,
					details: {
						problems: uniqueProblems,
						canonicals: tags.map((t) => ({ href: t.href, inHead: t.inHead, source: t.source }))
					},
					...(nodes.length > 0 ? { nodes, scope: 'element' as const } : { scope: 'page' as const }),
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['invalid-canonical'] ??
							'Use a single absolute <link rel="canonical"> inside <head>.',
						...(tags[0]?.href
							? {
									beforeCode: `<link rel="canonical" href="${escapeHtmlAttr(tags[0].href)}">`
								}
							: {}),
						afterCode: `<head>\n  <link rel="canonical" href="${escapeHtmlAttr(preferred)}">\n</head>`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'missing-viewport',
		title: 'Missing Viewport Meta Tag',
		severity: 'serious',
		category: 'technical',
		check: (data) => {
			if (!data.viewport) {
				return {
					passed: false,
					message: 'Page is missing viewport meta tag. This affects mobile usability and SEO.',
					scope: 'page',
					remediation: htmlRemediation({
						summary: SEO_FIXES['missing-viewport'] ?? 'Add a responsive viewport meta tag.',
						afterCode: '<meta name="viewport" content="width=device-width, initial-scale=1">'
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'missing-language',
		title: 'Missing Language Attribute',
		severity: 'moderate',
		category: 'technical',
		check: (data) => {
			if (!data.language) {
				return {
					passed: false,
					message:
						'HTML element is missing lang attribute. This helps search engines and screen readers.',
					scope: 'page',
					remediation: htmlRemediation({
						summary: SEO_FIXES['missing-language'] ?? 'Set lang on the <html> element.',
						beforeCode: '<html>',
						afterCode: '<html lang="en">'
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'missing-structured-data',
		title: 'Missing Structured Data',
		severity: 'info',
		category: 'technical',
		helpUrl:
			'https://developers.google.com/search/docs/appearance/structured-data/intro-structured-data',
		check: (data) => {
			const totalBlocks = data.structuredDataBlocks?.length ?? data.structuredData.length;
			if (totalBlocks === 0) {
				const pageTitle = data.title ?? 'Page Title';
				const canonicalUrl = cleanCanonicalUrl(data.url);
				return {
					passed: false,
					message:
						'No structured data (JSON-LD) found. Structured data can improve rich snippets in search results.',
					scope: 'page',
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['missing-structured-data'] ??
							'Add valid JSON-LD schema.org structured data.',
						afterCode: `<script type="application/ld+json">\n{\n  "@context": "https://schema.org",\n  "@type": "WebPage",\n  "name": "${escapeHtmlText(pageTitle)}",\n  "url": "${escapeHtmlText(canonicalUrl)}"\n}\n</script>`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'crawl-budget-hygiene',
		title: 'Slow Server TTFB or Uncompressed HTML Document',
		severity: 'moderate',
		category: 'technical',
		helpUrl:
			'https://developers.google.com/search/docs/crawling-indexing/large-site-managing-crawl-budget',
		check: (data) => {
			if (data.provenanceMode === 'static' || !data.hasNavigationHeaders) {
				return null;
			}
			if ((data.statusCode ?? 200) >= 400) {
				return null;
			}

			const ttfbMs = data.ttfbMs ?? null;
			const contentEncoding = data.contentEncoding ?? null;
			const htmlByteLength = data.htmlByteLength ?? 0;

			const isSlowTtfb = ttfbMs !== null && ttfbMs > 1500;
			const isUncompressedHtml =
				(!contentEncoding || contentEncoding === 'identity') && htmlByteLength > 10_240;

			if (!isSlowTtfb && !isUncompressedHtml) {
				return { passed: true, message: '' };
			}

			const problems: string[] = [];
			if (isSlowTtfb) {
				problems.push(
					`server TTFB is ${ttfbMs}ms (exceeds 1500ms threshold, throttling crawler throughput)`
				);
			}
			if (isUncompressedHtml) {
				problems.push(
					`HTML payload is ${htmlByteLength} bytes without Content-Encoding compression (br/gzip)`
				);
			}

			return {
				passed: false,
				message: `Crawl budget hygiene issue(s): ${problems.join('; ')}.`,
				details: {
					ttfbMs,
					contentEncoding,
					htmlByteLength,
					problems
				},
				scope: 'page',
				remediation: htmlRemediation({
					summary:
						SEO_FIXES['crawl-budget-hygiene'] ??
						'Enable Brotli/Gzip compression for HTML responses and cache rendered HTML to reduce TTFB below 1500ms.',
					language: 'nginx',
					afterCode:
						'gzip on;\ngzip_types text/html application/ld+json application/json text/css application/javascript image/svg+xml;\nadd_header Cache-Control "public, s-maxage=300, stale-while-revalidate=600";'
				})
			};
		}
	}
];
