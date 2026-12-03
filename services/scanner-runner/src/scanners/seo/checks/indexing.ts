import { SEO_FIXES } from '../fix-guidance';
import {
	buildCheckNodes,
	cleanCanonicalUrl,
	escapeHtmlAttr,
	htmlRemediation,
	normalizeUrlForComparison
} from '../remediation';
import type { MetaRobotsTagData, PageSEOData, SEOCheck } from '../types';

const SEARCH_BOT_NAMES = new Set([
	'*',
	'all',
	'robots',
	'googlebot',
	'googlebot-news',
	'googlebot-image',
	'bingbot',
	'slurp',
	'duckduckbot',
	'baiduspider',
	'yandex'
]);

export const AI_CRAWLER_BOTS = [
	'GPTBot',
	'OAI-SearchBot',
	'ChatGPT-User',
	'ClaudeBot',
	'PerplexityBot',
	'Google-Extended'
] as const;

interface ParsedDirectiveSource {
	source: string;
	tokens: Set<string>;
	tag?: MetaRobotsTagData;
}

function tokenizeDirectives(raw: string): Set<string> {
	const tokens = new Set<string>();
	for (const part of raw.toLowerCase().split(/[,;\s]+/)) {
		const cleaned = part.trim();
		if (!cleaned) {
			continue;
		}
		if (cleaned === 'none') {
			tokens.add('noindex');
			tokens.add('nofollow');
		} else if (cleaned === 'all') {
			tokens.add('index');
			tokens.add('follow');
		} else {
			tokens.add(cleaned);
		}
	}
	return tokens;
}

export function parseXRobotsForSearchEngines(xRobotsTag: string | null | undefined): Set<string> {
	const result = new Set<string>();
	if (!xRobotsTag) {
		return result;
	}

	// X-Robots-Tag may contain unscoped directives (`noindex, nofollow`) or bot-scoped
	// clauses (`googlebot: noindex`, `GPTBot: noindex`). Only apply unscoped or search-bot clauses here.
	const lines = xRobotsTag.split(/\n/);
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) {
			continue;
		}
		const colonIdx = trimmed.indexOf(':');
		if (colonIdx > 0) {
			const potentialBot = trimmed.slice(0, colonIdx).trim();
			// Distinguish `max-snippet: -1` / `unavailable_after: ...` from `botname: directives`
			const lowerBot = potentialBot.toLowerCase();
			const isDirectiveParam = lowerBot.startsWith('max-') || lowerBot === 'unavailable_after';
			if (!isDirectiveParam && /^[a-z0-9_-]+$/i.test(potentialBot)) {
				if (!SEARCH_BOT_NAMES.has(lowerBot)) {
					continue;
				}
				for (const tok of tokenizeDirectives(trimmed.slice(colonIdx + 1))) {
					result.add(tok);
				}
				continue;
			}
		}
		for (const tok of tokenizeDirectives(trimmed)) {
			result.add(tok);
		}
	}

	return result;
}

export function parseBlockedAiCrawlersFromPage(data: PageSEOData): string[] {
	const blocked = new Set<string>();
	const lowerToCanonical = new Map(AI_CRAWLER_BOTS.map((bot) => [bot.toLowerCase(), bot]));

	if (data.xRobotsTag) {
		for (const line of data.xRobotsTag.split(/\n/)) {
			const trimmed = line.trim();
			const colonIdx = trimmed.indexOf(':');
			if (colonIdx > 0) {
				const botKey = trimmed.slice(0, colonIdx).trim().toLowerCase();
				const canonicalBot = lowerToCanonical.get(botKey);
				if (canonicalBot) {
					const tokens = tokenizeDirectives(trimmed.slice(colonIdx + 1));
					if (tokens.has('noindex') || tokens.has('noai') || tokens.has('nosnippet')) {
						blocked.add(canonicalBot);
					}
				}
			}
		}
	}

	return [...blocked];
}

function collectSearchRobotsSources(data: PageSEOData): ParsedDirectiveSource[] {
	const sources: ParsedDirectiveSource[] = [];

	if (data.metaRobotsTags && data.metaRobotsTags.length > 0) {
		for (const tag of data.metaRobotsTags) {
			if (SEARCH_BOT_NAMES.has(tag.name.toLowerCase())) {
				sources.push({
					source: `<meta name="${tag.name}">`,
					tokens: tokenizeDirectives(tag.content),
					tag
				});
			}
		}
	} else {
		if (data.robots) {
			sources.push({ source: '<meta name="robots">', tokens: tokenizeDirectives(data.robots) });
		}
		if (data.googlebot) {
			sources.push({
				source: '<meta name="googlebot">',
				tokens: tokenizeDirectives(data.googlebot)
			});
		}
		if (data.bingbot) {
			sources.push({ source: '<meta name="bingbot">', tokens: tokenizeDirectives(data.bingbot) });
		}
	}

	if (data.xRobotsTag) {
		const headerTokens = parseXRobotsForSearchEngines(data.xRobotsTag);
		if (headerTokens.size > 0) {
			sources.push({
				source: 'X-Robots-Tag HTTP header',
				tokens: headerTokens
			});
		}
	}

	return sources;
}

export function isPageNoindex(data: PageSEOData): boolean {
	return collectSearchRobotsSources(data).some((src) => src.tokens.has('noindex'));
}

export const INDEXING_CHECKS: SEOCheck[] = [
	{
		id: 'noindex-detected',
		title: 'Page Blocked from Indexing (noindex)',
		severity: 'serious',
		category: 'indexing',
		helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/block-indexing',
		check: (data) => {
			const sources = collectSearchRobotsSources(data);
			const noindexSources = sources.filter((s) => s.tokens.has('noindex'));
			if (noindexSources.length > 0) {
				const nodes = buildCheckNodes(
					noindexSources.flatMap((s) => (s.tag ? [s.tag] : [])),
					SEO_FIXES['noindex-detected']
				);
				const sourceNames = noindexSources.map((s) => s.source).join(', ');
				return {
					passed: false,
					message: `Page instructs search engines not to index it via ${sourceNames}. Remove "noindex" if this page should rank in search results.`,
					details: {
						sources: noindexSources.map((s) => s.source)
					},
					...(nodes.length > 0 ? { nodes, scope: 'element' as const } : { scope: 'page' as const }),
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['noindex-detected'] ??
							'Remove noindex so search engines can index this page.',
						beforeCode: '<meta name="robots" content="noindex, nofollow">',
						afterCode: '<meta name="robots" content="index, follow">'
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'conflicting-robots',
		title: 'Conflicting Robots Directives',
		severity: 'serious',
		category: 'indexing',
		helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/robots-meta-tag',
		check: (data) => {
			const sources = collectSearchRobotsSources(data);
			if (sources.length === 0) {
				return null;
			}

			const allTokens = new Set<string>();
			for (const src of sources) {
				for (const tok of src.tokens) {
					allTokens.add(tok);
				}
			}

			const conflicts: string[] = [];
			if (allTokens.has('index') && allTokens.has('noindex')) {
				const metaSources = sources.filter((s) => s.source.startsWith('<meta'));
				const headerSource = sources.find((s) => s.source.startsWith('X-Robots-Tag'));
				if (
					headerSource &&
					metaSources.length > 0 &&
					((headerSource.tokens.has('noindex') && metaSources.some((m) => m.tokens.has('index'))) ||
						(headerSource.tokens.has('index') && metaSources.some((m) => m.tokens.has('noindex'))))
				) {
					conflicts.push('<meta> robots conflicts with X-Robots-Tag header (index vs noindex)');
				} else {
					conflicts.push('both "index" and "noindex" are specified');
				}
			}

			if (allTokens.has('follow') && allTokens.has('nofollow')) {
				const metaSources = sources.filter((s) => s.source.startsWith('<meta'));
				const headerSource = sources.find((s) => s.source.startsWith('X-Robots-Tag'));
				if (
					headerSource &&
					metaSources.length > 0 &&
					((headerSource.tokens.has('nofollow') &&
						metaSources.some((m) => m.tokens.has('follow'))) ||
						(headerSource.tokens.has('follow') &&
							metaSources.some((m) => m.tokens.has('nofollow'))))
				) {
					conflicts.push('<meta> robots conflicts with X-Robots-Tag header (follow vs nofollow)');
				} else {
					conflicts.push('both "follow" and "nofollow" are specified');
				}
			}

			if (conflicts.length > 0) {
				const nodes = buildCheckNodes(
					sources.flatMap((s) => (s.tag ? [s.tag] : [])),
					SEO_FIXES['conflicting-robots']
				);
				return {
					passed: false,
					message: `Conflicting robots directives detected (${conflicts.join('; ')}). Search engines apply the most restrictive rule when directives disagree.`,
					details: {
						conflicts,
						sources: sources.map((s) => ({ source: s.source, tokens: [...s.tokens] }))
					},
					...(nodes.length > 0 ? { nodes, scope: 'element' as const } : { scope: 'page' as const }),
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['conflicting-robots'] ?? 'Send a single consistent robots instruction.',
						beforeCode: '<meta name="robots" content="index, noindex">',
						afterCode: '<meta name="robots" content="index, follow">'
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'noindex-non-self-canonical',
		title: 'Noindex Combined with Non-Self Canonical',
		severity: 'moderate',
		category: 'indexing',
		helpUrl:
			'https://developers.google.com/search/docs/crawling-indexing/consolidate-duplicate-urls',
		check: (data) => {
			if (!isPageNoindex(data) || !data.canonical) {
				return null;
			}

			const normPage = normalizeUrlForComparison(data.url);
			const normCanonical = normalizeUrlForComparison(data.canonical, data.url);
			if (!normPage || !normCanonical) {
				return null;
			}

			if (normPage !== normCanonical) {
				const selfUrl = cleanCanonicalUrl(data.url);
				return {
					passed: false,
					message: `Page is marked "noindex" while its canonical tag points to a different URL (${data.canonical}). These mixed signals can cause crawlers to drop or misattribute canonical signals.`,
					details: {
						pageUrl: data.url,
						canonical: data.canonical
					},
					scope: 'page',
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['noindex-non-self-canonical'] ??
							'Use either canonicalization without noindex, or a self-canonical on noindex pages.',
						beforeCode: `<meta name="robots" content="noindex">\n<link rel="canonical" href="${escapeHtmlAttr(data.canonical)}">`,
						afterCode: `<meta name="robots" content="noindex">\n<link rel="canonical" href="${escapeHtmlAttr(selfUrl)}">`
					})
				};
			}

			return { passed: true, message: '' };
		}
	}
];
