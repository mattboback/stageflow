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
	agent: string;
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

// Each header line starts unscoped. A crawler prefix applies until the next
// prefix on that line, including when a fetch client joins repeated fields.
function parseAllHeaderSources(value: string | null | undefined): ParsedDirectiveSource[] {
	const sources: ParsedDirectiveSource[] = [];
	for (const line of value?.split(/\r?\n/) ?? []) {
		let agent = '*';
		for (const part of line.split(',')) {
			const prefix = /^\s*([\w*-]+)\s*:\s*/.exec(part);
			const name = prefix?.[1]?.toLowerCase();
			const scoped = Boolean(name && !name.startsWith('max-') && name !== 'unavailable_after');
			if (scoped && name) {
				agent = name;
			}
			const tokens = tokenizeDirectives(scoped && prefix ? part.slice(prefix[0].length) : part);
			if (tokens.size) {
				sources.push({
					agent,
					tokens,
					source: 'X-Robots-Tag HTTP header' + (agent === '*' ? '' : ' (' + agent + ')')
				});
			}
		}
	}
	return sources;
}

function headerSources(value: string | null | undefined): ParsedDirectiveSource[] {
	return parseAllHeaderSources(value).filter((source) => SEARCH_BOT_NAMES.has(source.agent));
}

function appliesTo(source: ParsedDirectiveSource, bot: string): boolean {
	return ['*', 'all', 'robots', bot].includes(source.agent);
}

export function headerHasGoogleNoindex(value: string | null | undefined): boolean {
	return headerSources(value).some((s) => appliesTo(s, 'googlebot') && s.tokens.has('noindex'));
}

export function hasMetaRobotsNoindex(directives: readonly string[]): boolean {
	return directives.some((raw) => tokenizeDirectives(raw).has('noindex'));
}

export function parseBlockedAiCrawlersFromPage(data: PageSEOData): string[] {
	const blocked = new Set<string>();
	const lowerToCanonical = new Map(AI_CRAWLER_BOTS.map((bot) => [bot.toLowerCase(), bot]));

	for (const source of parseAllHeaderSources(data.xRobotsTag)) {
		const canonicalBot = lowerToCanonical.get(source.agent);
		if (
			canonicalBot &&
			(source.tokens.has('noindex') || source.tokens.has('noai') || source.tokens.has('nosnippet'))
		) {
			blocked.add(canonicalBot);
		}
	}

	return [...blocked];
}

function collectSearchRobotsSources(data: PageSEOData): ParsedDirectiveSource[] {
	const sources = headerSources(data.xRobotsTag);
	const tags: MetaRobotsTagData[] = data.metaRobotsTags?.length
		? data.metaRobotsTags
		: ['robots', 'googlebot', 'bingbot'].flatMap((name) => {
				const content =
					name === 'robots' ? data.robots : name === 'googlebot' ? data.googlebot : data.bingbot;
				return content ? [{ name, content }] : [];
			});
	for (const tag of tags) {
		const agent = tag.name.toLowerCase();
		if (SEARCH_BOT_NAMES.has(agent)) {
			sources.push({
				agent,
				source: `<meta name="${agent}">`,
				tokens: tokenizeDirectives(tag.content),
				tag
			});
		}
	}
	return sources;
}

export function isPageNoindex(data: PageSEOData, bot = 'googlebot'): boolean {
	return collectSearchRobotsSources(data).some((s) => appliesTo(s, bot) && s.tokens.has('noindex'));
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
			const noindexSources = sources.filter(
				(s) => appliesTo(s, 'googlebot') && s.tokens.has('noindex')
			);
			if (noindexSources.length > 0) {
				const nodes = buildCheckNodes(
					noindexSources.flatMap((s) => (s.tag ? [s.tag] : [])),
					SEO_FIXES['noindex-detected']
				);
				const sourceNames = [...new Set(noindexSources.map((s) => s.source))].join(', ');
				return {
					passed: false,
					message: `Page sends a noindex directive via ${sourceNames}. Remove "noindex" if this page should rank in search results.`,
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

			const conflicts: string[] = [];
			const seenConflictPairs = new Set<string>();
			const isUnscoped = (agent: string): boolean => ['*', 'all', 'robots'].includes(agent);
			const specificAgents = new Set(
				sources.map((s) => s.agent).filter((agent) => !isUnscoped(agent))
			);
			const agents = new Set(['googlebot', 'bingbot', ...specificAgents]);
			for (const agent of agents) {
				const applicable = sources.filter((s) => appliesTo(s, agent));
				for (const positive of ['index', 'follow']) {
					const negative = 'no' + positive;
					const yes = applicable.find((s) => s.tokens.has(positive));
					const no = applicable.find((s) => s.tokens.has(negative));
					if (yes && no) {
						const bothUnscoped = isUnscoped(yes.agent) && isUnscoped(no.agent);
						const label = bothUnscoped ? 'robots' : agent;
						const key = `${label}|${positive}|${yes.source}|${no.source}`;
						if (!seenConflictPairs.has(key)) {
							seenConflictPairs.add(key);
							conflicts.push(
								`${label}: ${positive} via ${yes.source} vs ${negative} via ${no.source}`
							);
						}
					}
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
