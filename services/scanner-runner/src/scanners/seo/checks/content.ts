import { SEO_FIXES } from '../fix-guidance';
import { buildCheckNodes, escapeHtmlAttr, htmlRemediation } from '../remediation';
import type { LinkData, SEOCheck } from '../types';

const THIN_CONTENT_WORDS = 100;

const GENERIC_LINK_PHRASES = new Set([
	'click here',
	'tap here',
	'here',
	'read more',
	'learn more',
	'more',
	'more info',
	'info',
	'details',
	'this link',
	'link',
	'go',
	'continue'
]);

function normalizeLinkPhrase(raw: string): string {
	return raw
		.toLowerCase()
		.replace(/[→»›>.,!?:;…]+$/g, '')
		.replace(/\s+/g, ' ')
		.trim();
}

function isCrawlableInternalLink(link: LinkData): boolean {
	if (!link.isInternal || link.hasNofollow) {
		return false;
	}
	const href = link.href.trim();
	if (
		!href ||
		href.startsWith('#') ||
		/^javascript:/i.test(href) ||
		/^mailto:/i.test(href) ||
		/^tel:/i.test(href) ||
		/^data:/i.test(href)
	) {
		return false;
	}
	return true;
}

export const CONTENT_CHECKS: SEOCheck[] = [
	{
		id: 'thin-content',
		title: 'Thin Content',
		severity: 'moderate',
		category: 'content',
		check: (data) => {
			if (data.wordCount < THIN_CONTENT_WORDS) {
				return {
					passed: false,
					message: `Page has only ${data.wordCount} words. Pages with thin content may rank poorly. Consider adding more valuable content.`,
					details: { wordCount: data.wordCount, recommended: `${THIN_CONTENT_WORDS}+` },
					scope: 'page'
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'dead-end-page',
		title: 'Dead-End Page (No Outgoing Internal Links)',
		severity: 'minor',
		category: 'links',
		helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/links-crawlable',
		check: (data) => {
			const crawlableInternal = data.links.filter(isCrawlableInternalLink);
			if (crawlableInternal.length === 0) {
				return {
					passed: false,
					message:
						'Page has 0 outgoing crawlable internal links. Dead-end pages trap crawlers and visitors.',
					details: { totalLinks: data.links.length, crawlableInternalLinks: 0 },
					scope: 'page',
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['dead-end-page'] ??
							'Add crawlable internal navigation links (<a href="/...">).',
						afterCode: '<nav aria-label="Primary">\n  <a href="/">Home</a>\n</nav>'
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'internal-nofollow',
		title: 'Internal Links Using rel="nofollow"',
		severity: 'minor',
		category: 'links',
		helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/qualify-outbound-links',
		check: (data) => {
			const internalLinks = data.links.filter((l) => l.isInternal);
			if (internalLinks.length === 0) {
				return null;
			}

			const nofollowed = internalLinks.filter((l) => l.hasNofollow);
			const firstNofollow = nofollowed[0];
			if (firstNofollow) {
				const nodes = buildCheckNodes(nofollowed, SEO_FIXES['internal-nofollow']);
				const sampleHref = firstNofollow.href.length > 0 ? firstNofollow.href : '/pricing';
				const sampleText = firstNofollow.text.length > 0 ? firstNofollow.text : 'Pricing';
				return {
					passed: false,
					message: `Found ${nofollowed.length} internal link(s) with rel="nofollow", restricting internal crawl discovery and link equity.`,
					details: {
						count: nofollowed.length,
						links: nofollowed.slice(0, 10).map((l) => ({ href: l.href, text: l.text }))
					},
					...(nodes.length > 0 ? { nodes, scope: 'element' as const } : { scope: 'page' as const }),
					remediation: htmlRemediation({
						summary: SEO_FIXES['internal-nofollow'] ?? 'Remove rel="nofollow" from internal links.',
						beforeCode: `<a href="${escapeHtmlAttr(sampleHref)}" rel="nofollow">${sampleText}</a>`,
						afterCode: `<a href="${escapeHtmlAttr(sampleHref)}">${sampleText}</a>`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'generic-link-text',
		title: 'Non-Descriptive Generic Link Anchor Text',
		severity: 'minor',
		category: 'links',
		helpUrl: 'https://developers.google.com/search/docs/fundamentals/seo-starter-guide#linktext',
		check: (data) => {
			if (data.links.length === 0) {
				return null;
			}

			const genericLinks = data.links.filter((link) => {
				const visiblePhrase = normalizeLinkPhrase(link.text);
				if (!visiblePhrase || !GENERIC_LINK_PHRASES.has(visiblePhrase)) {
					return false;
				}
				// Respect descriptive aria-label when present
				if (link.accessibleText) {
					const accessiblePhrase = normalizeLinkPhrase(link.accessibleText);
					if (accessiblePhrase && !GENERIC_LINK_PHRASES.has(accessiblePhrase)) {
						return false;
					}
				}
				return true;
			});

			const firstGeneric = genericLinks[0];
			if (firstGeneric) {
				const nodes = buildCheckNodes(genericLinks, SEO_FIXES['generic-link-text']);
				const sampleHref = firstGeneric.href.length > 0 ? firstGeneric.href : '/docs';
				const sampleText = firstGeneric.text.length > 0 ? firstGeneric.text : 'Click here';
				return {
					passed: false,
					message: `Found ${genericLinks.length} link(s) using generic anchor text (${[...new Set(genericLinks.slice(0, 5).map((l) => `"${l.text}"`))].join(', ')}). Descriptive anchor text helps search engines and screen readers understand link destinations.`,
					details: {
						count: genericLinks.length,
						links: genericLinks.slice(0, 10).map((l) => ({ href: l.href, text: l.text }))
					},
					...(nodes.length > 0 ? { nodes, scope: 'element' as const } : { scope: 'page' as const }),
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['generic-link-text'] ??
							'Replace generic anchor text with specific topic text.',
						beforeCode: `<a href="${escapeHtmlAttr(sampleHref)}">${sampleText}</a>`,
						afterCode: `<a href="${escapeHtmlAttr(sampleHref)}">Read the full documentation</a>`
					})
				};
			}

			return { passed: true, message: '' };
		}
	}
];
