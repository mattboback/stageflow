import { isIP } from 'node:net';
import type { RuleEvaluation } from '@stageflow/contracts-report';
import { isRedirectStatus } from '../../../core/redirect-guard';
import {
	type TargetValidationPolicy,
	validateTargetURLForPolicy
} from '../../../core/target-validation';
import type { Provenance } from '../../../core/types';
import { SEO_FIXES } from '../fix-guidance';
import { escapeHtmlAttr, htmlRemediation, normalizeUrlForComparison } from '../remediation';
import {
	decodeXmlText,
	fetchBoundedResource,
	type FetchedBoundedResource
} from '../shared/crawler-http';
import type { SiteIconTagData } from '../types';
import type { CrossPagePageContext } from './cross-page';
import { parseHtmlHeadSignals } from './head-signals';
import {
	AI_CRAWLER_BOTS,
	headerHasGoogleNoindex,
	isPageNoindex,
	parseBlockedAiCrawlersFromPage
} from './indexing';

const CRAWLER_FILE_TIMEOUT_MS = 5_000;
const ORIGIN_CANONICAL_TIMEOUT_MS = 4_000;
const MAX_ORIGIN_CANONICAL_HOPS = 5;
const MAX_TEXT_FILE_BYTES = 512 * 1024;
const MAX_ICON_PROBE_BYTES = 256 * 1024;
const MAX_LLMS_LINK_PROBE_BYTES = 64 * 1024;
const MAX_SITEMAP_BYTES = 5 * 1024 * 1024;
const USER_AGENT = 'Stageflow-SEO/1.0';

type FetchedCrawlerFile = FetchedBoundedResource;

interface RobotsRule {
	allow: boolean;
	pattern: string;
}

export interface ParsedRobotsGroup {
	agents: string[];
	rules: RobotsRule[];
}

export interface ParsedRobotsResult {
	groups: ParsedRobotsGroup[];
	sitemaps: string[];
	syntaxErrors: string[];
}

const VALID_ROBOTS_DIRECTIVES = new Set([
	'user-agent',
	'allow',
	'disallow',
	'sitemap',
	'crawl-delay',
	'host',
	'clean-param',
	'noindex'
]);

function looksLikeHtmlDocument(contentType: string, body: string): boolean {
	if (contentType.toLowerCase().includes('text/html')) {
		return true;
	}
	const trimmed = body.trimStart().slice(0, 200).toLowerCase();
	return trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html');
}

export function parseRobotsTxt(rawBody: string): ParsedRobotsResult {
	const cleanBody = rawBody.replace(/^\uFEFF/, '');
	const lines = cleanBody.split(/\r?\n/);
	const groups: ParsedRobotsGroup[] = [];
	const sitemaps: string[] = [];
	const syntaxErrors: string[] = [];

	let currentGroup: ParsedRobotsGroup | null = null;
	let lastWasUserAgent = false;

	for (const [idx, rawLine] of lines.entries()) {
		const withoutComment = rawLine.split('#')[0]?.trim() ?? '';
		if (!withoutComment) {
			// Comment lines do not end a User-agent group; blank lines only separate
			// groups after at least one rule has been seen (RFC 9309 §2.2.1).
			if (rawLine.trim().length === 0 && currentGroup && currentGroup.rules.length > 0) {
				lastWasUserAgent = false;
			}
			continue;
		}

		const colonIndex = withoutComment.indexOf(':');
		if (colonIndex <= 0) {
			syntaxErrors.push(`line ${idx + 1}: missing ":" in "${withoutComment.slice(0, 60)}"`);
			continue;
		}

		const directive = withoutComment.slice(0, colonIndex).trim().toLowerCase();
		const value = withoutComment.slice(colonIndex + 1).trim();

		if (!VALID_ROBOTS_DIRECTIVES.has(directive)) {
			syntaxErrors.push(`line ${idx + 1}: unknown directive "${directive}"`);
			continue;
		}

		if (directive === 'user-agent') {
			if (!value) {
				syntaxErrors.push(`line ${idx + 1}: empty User-agent value`);
				continue;
			}
			if (!currentGroup || !lastWasUserAgent) {
				currentGroup = { agents: [value.toLowerCase()], rules: [] };
				groups.push(currentGroup);
			} else {
				currentGroup.agents.push(value.toLowerCase());
			}
			lastWasUserAgent = true;
			continue;
		}

		lastWasUserAgent = false;

		if (directive === 'sitemap') {
			if (!/^https?:\/\//i.test(value)) {
				syntaxErrors.push(`line ${idx + 1}: Sitemap URL "${value}" must be absolute http(s)://`);
			} else {
				sitemaps.push(value);
			}
			continue;
		}

		if (directive === 'allow' || directive === 'disallow') {
			if (!currentGroup) {
				syntaxErrors.push(`line ${idx + 1}: "${directive}" appears before any User-agent`);
				continue;
			}
			currentGroup.rules.push({
				allow: directive === 'allow',
				pattern: value
			});
		}
	}

	return { groups, sitemaps, syntaxErrors };
}

function matchesRobotsPattern(pathAndQuery: string, pattern: string): boolean {
	if (!pattern) {
		return false;
	}
	const anchoredEnd = pattern.endsWith('$');
	const rawCore = anchoredEnd ? pattern.slice(0, -1) : pattern;
	const segments = rawCore.split('*');

	if (segments.length === 1) {
		const literal = segments[0] ?? '';
		return anchoredEnd ? pathAndQuery === literal : pathAndQuery.startsWith(literal);
	}

	const first = segments[0] ?? '';
	if (first.length > 0 && !pathAndQuery.startsWith(first)) {
		return false;
	}

	let cursor = first.length;
	const lastIdx = segments.length - 1;
	for (let i = 1; i < lastIdx; i++) {
		const part = segments[i] ?? '';
		if (part.length === 0) {
			continue;
		}
		const found = pathAndQuery.indexOf(part, cursor);
		if (found === -1) {
			return false;
		}
		cursor = found + part.length;
	}

	const last = segments[lastIdx] ?? '';
	if (anchoredEnd) {
		if (last.length === 0) {
			return true;
		}
		return pathAndQuery.length - cursor >= last.length && pathAndQuery.endsWith(last);
	}
	if (last.length === 0) {
		return true;
	}
	return pathAndQuery.includes(last, cursor);
}

export function isPathAllowedByRobots(
	pathAndQuery: string,
	botName: string,
	groups: ParsedRobotsGroup[]
): boolean {
	return matchingRobotsRule(pathAndQuery, botName, groups)?.allow ?? true;
}

function matchingRobotsRule(
	pathAndQuery: string,
	botName: string,
	groups: ParsedRobotsGroup[]
): RobotsRule | undefined {
	const lowerBot = botName.toLowerCase();
	const specificGroups = groups.filter((g) => g.agents.includes(lowerBot));
	const applicableGroups =
		specificGroups.length > 0 ? specificGroups : groups.filter((g) => g.agents.includes('*'));

	let bestMatch: RobotsRule | undefined;
	for (const group of applicableGroups) {
		for (const rule of group.rules) {
			if (!rule.pattern) {
				continue;
			}
			if (matchesRobotsPattern(pathAndQuery, rule.pattern)) {
				const len = rule.pattern.length;
				if (
					!bestMatch ||
					len > bestMatch.pattern.length ||
					(len === bestMatch.pattern.length && rule.allow)
				) {
					bestMatch = rule;
				}
			}
		}
	}

	return bestMatch;
}

export interface ParsedSitemapResult {
	valid: boolean;
	kind: 'urlset' | 'sitemapindex' | null;
	urls: string[];
	childSitemaps: string[];
	errors: string[];
}

function isValidW3CDate(raw: string): boolean {
	const trimmed = raw.trim();
	const match =
		/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(
			trimmed
		);
	if (!match) {
		return false;
	}
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const hour = match[4] !== undefined ? Number(match[4]) : 0;
	const minute = match[5] !== undefined ? Number(match[5]) : 0;
	const second = match[6] !== undefined ? Number(match[6]) : 0;

	if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) {
		return false;
	}
	const maxDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
	return day <= maxDays;
}

function collectUrlsetEntries(withoutComments: string, errors: string[]): string[] {
	const urls: string[] = [];
	const urlBlockRegex = /<(?:\w+:)?url\b[^>]*>([\s\S]*?)<\/(?:\w+:)?url>/g;
	let blockMatch: RegExpExecArray | null;
	while ((blockMatch = urlBlockRegex.exec(withoutComments)) !== null) {
		const block = blockMatch[1] ?? '';
		const locMatch = /<(?:\w+:)?loc\b[^>]*>([\s\S]*?)<\/(?:\w+:)?loc>/.exec(block);
		const rawLoc = locMatch?.[1] ? decodeXmlText(locMatch[1]) : '';
		if (!rawLoc) {
			errors.push('<url> entry is missing <loc>');
		} else if (!/^https?:\/\//i.test(rawLoc)) {
			errors.push(`invalid non-HTTP <loc> "${rawLoc.slice(0, 80)}"`);
		} else {
			try {
				new URL(rawLoc);
				urls.push(rawLoc);
			} catch {
				errors.push(`malformed URL in <loc>: "${rawLoc.slice(0, 80)}"`);
			}
		}

		const lastmodMatch = /<(?:\w+:)?lastmod\b[^>]*>([\s\S]*?)<\/(?:\w+:)?lastmod>/.exec(block);
		const rawLastmod = lastmodMatch?.[1] ? decodeXmlText(lastmodMatch[1]) : '';
		if (rawLastmod && !isValidW3CDate(rawLastmod)) {
			errors.push(
				`invalid <lastmod> date "${rawLastmod.slice(0, 40)}" (expected ISO-8601 YYYY-MM-DD)`
			);
		}
	}
	return urls;
}

function collectSitemapIndexEntries(withoutComments: string, errors: string[]): string[] {
	const childSitemaps: string[] = [];
	const smBlockRegex = /<(?:\w+:)?sitemap\b[^>]*>([\s\S]*?)<\/(?:\w+:)?sitemap>/g;
	let blockMatch: RegExpExecArray | null;
	while ((blockMatch = smBlockRegex.exec(withoutComments)) !== null) {
		const block = blockMatch[1] ?? '';
		const locMatch = /<(?:\w+:)?loc\b[^>]*>([\s\S]*?)<\/(?:\w+:)?loc>/.exec(block);
		const rawLoc = locMatch?.[1] ? decodeXmlText(locMatch[1]) : '';
		if (!rawLoc || !/^https?:\/\//i.test(rawLoc)) {
			errors.push(`invalid <sitemap><loc> "${rawLoc.slice(0, 80)}"`);
		} else {
			childSitemaps.push(rawLoc);
		}
		const lastmodMatch = /<(?:\w+:)?lastmod\b[^>]*>([\s\S]*?)<\/(?:\w+:)?lastmod>/.exec(block);
		const rawLastmod = lastmodMatch?.[1] ? decodeXmlText(lastmodMatch[1]) : '';
		if (rawLastmod && !isValidW3CDate(rawLastmod)) {
			errors.push(`invalid <lastmod> date "${rawLastmod.slice(0, 40)}"`);
		}
	}
	return childSitemaps;
}

export function validateAndParseSitemapXml(rawXml: string): ParsedSitemapResult {
	const xml = rawXml.replace(/^\uFEFF/, '').trim();
	if (!xml) {
		return {
			valid: false,
			kind: null,
			urls: [],
			childSitemaps: [],
			errors: ['empty sitemap body']
		};
	}

	const errors: string[] = [];
	const withoutComments = xml.replace(/<!--[\s\S]*?-->/g, '');
	const withoutCdata = withoutComments.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, 'cdata');
	const textSegments = withoutCdata.replace(/<[^>]*>/g, ' ');
	if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(textSegments)) {
		errors.push('malformed XML: unescaped "&" entity');
	}

	const stack: string[] = [];
	let rootLocalName: string | null = null;
	let rootAttrs = '';
	const tagRegex = /<(\/?)([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>/g;
	let match: RegExpExecArray | null;
	const withoutDecls = withoutCdata
		.replace(/<\?xml[\s\S]*?\?>/gi, '')
		.replace(/<\?[\s\S]*?\?>/g, '');

	if (/<!DOCTYPE/i.test(withoutDecls)) {
		errors.push('DOCTYPE declarations are not allowed in XML sitemaps');
	}

	while ((match = tagRegex.exec(withoutDecls)) !== null) {
		const isClosing = match[1] === '/';
		const fullName = match[2] ?? '';
		const attrs = match[3] ?? '';
		const isSelfClosing = match[4] === '/';
		const colonIdx = fullName.lastIndexOf(':');
		const localName = colonIdx >= 0 ? fullName.slice(colonIdx + 1) : fullName;

		if (rootLocalName === null && !isClosing) {
			rootLocalName = localName;
			rootAttrs = attrs;
		}

		if (isClosing) {
			const expected = stack.pop();
			if (expected !== fullName) {
				errors.push(
					`malformed XML: unexpected closing tag </${fullName}> (expected </${expected ?? 'none'}>)`
				);
				break;
			}
		} else if (!isSelfClosing) {
			stack.push(fullName);
		}
	}

	if (stack.length > 0 && errors.length === 0) {
		errors.push(`malformed XML: unclosed tag <${stack[stack.length - 1]}>`);
	}

	if (rootLocalName !== 'urlset' && rootLocalName !== 'sitemapindex') {
		errors.push(
			`missing <urlset> or <sitemapindex> root element (found ${rootLocalName ? `<${rootLocalName}>` : 'none'})`
		);
	} else if (!/sitemaps\.org\/schemas\/sitemap/i.test(rootAttrs)) {
		errors.push(
			'root element is missing the sitemaps.org XML namespace (xmlns="http://www.sitemaps.org/schemas/sitemap/0.9")'
		);
	}

	const urls = rootLocalName === 'urlset' ? collectUrlsetEntries(withoutComments, errors) : [];
	const childSitemaps =
		rootLocalName === 'sitemapindex' ? collectSitemapIndexEntries(withoutComments, errors) : [];

	return {
		valid: errors.length === 0,
		kind: rootLocalName === 'urlset' || rootLocalName === 'sitemapindex' ? rootLocalName : null,
		urls,
		childSitemaps,
		errors: [...new Set(errors)]
	};
}

export function validateLlmsTxt(rawBody: string): string[] {
	const body = rawBody.replace(/^\uFEFF/, '');
	const problems: string[] = [];

	if (!/^#\s+\S+/m.test(body)) {
		problems.push('missing top-level "# Site Title" H1 heading');
	}
	if (!/^>\s*\S+/m.test(body)) {
		problems.push('missing "> summary" Markdown blockquote');
	}

	// Check for malformed markdown links like `[label]()` or `[]()` or `[label](not a valid target with spaces)`
	for (const line of body.split(/\r?\n/)) {
		if (/\[[^\]]*\]\(\s*\)/.test(line) || /\[\s*\]\([^)]+\)/.test(line)) {
			problems.push('contains malformed Markdown link with empty label or empty URL');
			break;
		}
	}

	return problems;
}

async function fetchBoundedFile(
	url: string,
	maxBytes: number,
	targetValidationPolicy: TargetValidationPolicy,
	options?: {
		allowGzipDecompress?: boolean;
		sharedCache?: Map<string, Promise<FetchedCrawlerFile>>;
	}
): Promise<FetchedCrawlerFile> {
	return fetchBoundedResource({
		url,
		maxBytes,
		timeoutMs: CRAWLER_FILE_TIMEOUT_MS,
		userAgent: USER_AGENT,
		targetValidationPolicy,
		...(options?.allowGzipDecompress !== undefined
			? { allowGzipDecompress: options.allowGzipDecompress }
			: {}),
		...(options?.sharedCache !== undefined ? { sharedCache: options.sharedCache } : {})
	});
}

function upsertRuleOutcome(
	rules: RuleEvaluation[],
	ruleId: string,
	outcome: RuleEvaluation['outcome']
): void {
	const existing = rules.find((r) => r.ruleId === ruleId);
	if (existing) {
		existing.outcome = outcome;
	} else {
		rules.push({ ruleId, outcome });
	}
}

function evaluateRobotsForOrigin(params: {
	origin: string;
	isStaticMode: boolean;
	robotsFile: FetchedCrawlerFile;
	anchor: CrossPagePageContext;
	anchorRules: RuleEvaluation[];
	scannerName: string;
}): ParsedRobotsResult | null {
	const { origin, isStaticMode, robotsFile, anchor, anchorRules, scannerName } = params;
	const robotsMissingRule = `${scannerName}-robots-txt-missing`;
	const robotsInvalidRule = `${scannerName}-robots-txt-invalid`;
	const robotsMissingSitemapRule = `${scannerName}-robots-missing-sitemap`;
	const robotsBlocksIndexingRule = `${scannerName}-robots-blocks-indexing`;

	if (isStaticMode && robotsFile.status !== 200) {
		upsertRuleOutcome(anchorRules, robotsMissingRule, 'inapplicable');
		upsertRuleOutcome(anchorRules, robotsInvalidRule, 'inapplicable');
		upsertRuleOutcome(anchorRules, robotsMissingSitemapRule, 'inapplicable');
		upsertRuleOutcome(anchorRules, robotsBlocksIndexingRule, 'inapplicable');
		return null;
	}

	if (robotsFile.status === 404 || robotsFile.status === 410) {
		upsertRuleOutcome(anchorRules, robotsMissingRule, 'fail');
		upsertRuleOutcome(anchorRules, robotsInvalidRule, 'inapplicable');
		upsertRuleOutcome(anchorRules, robotsMissingSitemapRule, 'inapplicable');
		upsertRuleOutcome(anchorRules, robotsBlocksIndexingRule, 'inapplicable');

		anchor.pageResult.issues.push({
			id: robotsMissingRule,
			scanner: scannerName,
			severity: 'minor',
			category: 'crawler-files',
			scope: 'origin',
			title: 'Missing robots.txt File',
			description: `${origin}/robots.txt returned HTTP ${robotsFile.status}. Adding a robots.txt file guides search crawlers and advertises your XML sitemap.`,
			helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/robots/intro',
			...(SEO_FIXES['robots-txt-missing'] ? { howToFix: SEO_FIXES['robots-txt-missing'] } : {}),
			remediation: htmlRemediation({
				summary: SEO_FIXES['robots-txt-missing'] ?? 'Create /robots.txt at your site root.',
				language: 'text',
				afterCode: `User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml`
			}),
			metadata: { url: `${origin}/robots.txt`, status: robotsFile.status }
		});
		return null;
	}

	if (
		robotsFile.error ||
		robotsFile.status === null ||
		robotsFile.status >= 400 ||
		robotsFile.exceededLimit ||
		looksLikeHtmlDocument(robotsFile.contentType, robotsFile.body)
	) {
		const reason = robotsFile.error
			? `request failed (${robotsFile.error})`
			: robotsFile.exceededLimit
				? 'exceeded 512 KiB size limit'
				: robotsFile.status && robotsFile.status >= 400
					? `returned HTTP ${robotsFile.status}`
					: 'returned an HTML page (SPA fallback) instead of plain text';
		upsertRuleOutcome(anchorRules, robotsMissingRule, 'pass');
		upsertRuleOutcome(anchorRules, robotsInvalidRule, 'fail');
		upsertRuleOutcome(anchorRules, robotsMissingSitemapRule, 'inapplicable');
		upsertRuleOutcome(anchorRules, robotsBlocksIndexingRule, 'inapplicable');

		anchor.pageResult.issues.push({
			id: robotsInvalidRule,
			scanner: scannerName,
			severity: 'serious',
			category: 'crawler-files',
			scope: 'origin',
			title: 'Invalid or Broken robots.txt',
			description: `${origin}/robots.txt ${reason}. Note that 5xx errors on robots.txt can cause Google to temporarily halt crawling your entire site.`,
			helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/robots/intro',
			...(SEO_FIXES['robots-txt-invalid'] ? { howToFix: SEO_FIXES['robots-txt-invalid'] } : {}),
			remediation: htmlRemediation({
				summary: SEO_FIXES['robots-txt-invalid'] ?? 'Serve plain-text /robots.txt with HTTP 200.',
				language: 'text',
				afterCode: `User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml`
			}),
			metadata: { url: `${origin}/robots.txt`, status: robotsFile.status, reason }
		});
		return null;
	}

	const parsedRobots = parseRobotsTxt(robotsFile.body);
	upsertRuleOutcome(anchorRules, robotsMissingRule, 'pass');

	if (parsedRobots.syntaxErrors.length > 0) {
		upsertRuleOutcome(anchorRules, robotsInvalidRule, 'fail');
		anchor.pageResult.issues.push({
			id: robotsInvalidRule,
			scanner: scannerName,
			severity: 'serious',
			category: 'crawler-files',
			scope: 'origin',
			title: 'Invalid robots.txt Directive Syntax',
			description: `${origin}/robots.txt has ${parsedRobots.syntaxErrors.length} syntax error(s): ${parsedRobots.syntaxErrors.slice(0, 3).join('; ')}.`,
			helpUrl:
				'https://developers.google.com/search/docs/crawling-indexing/robots/create-robots-txt',
			...(SEO_FIXES['robots-txt-invalid'] ? { howToFix: SEO_FIXES['robots-txt-invalid'] } : {}),
			remediation: htmlRemediation({
				summary: SEO_FIXES['robots-txt-invalid'] ?? 'Fix robots.txt directive syntax.',
				language: 'text',
				afterCode: `User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml`
			}),
			metadata: { errors: parsedRobots.syntaxErrors.slice(0, 10) }
		});
	} else {
		upsertRuleOutcome(anchorRules, robotsInvalidRule, 'pass');
	}

	if (parsedRobots.sitemaps.length === 0) {
		upsertRuleOutcome(anchorRules, robotsMissingSitemapRule, 'fail');
		anchor.pageResult.issues.push({
			id: robotsMissingSitemapRule,
			scanner: scannerName,
			severity: 'minor',
			category: 'crawler-files',
			scope: 'origin',
			title: 'robots.txt Missing Sitemap Directive',
			description: `${origin}/robots.txt does not declare a Sitemap: URL.`,
			helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap',
			...(SEO_FIXES['robots-missing-sitemap']
				? { howToFix: SEO_FIXES['robots-missing-sitemap'] }
				: {}),
			remediation: htmlRemediation({
				summary: SEO_FIXES['robots-missing-sitemap'] ?? 'Add Sitemap: to /robots.txt.',
				language: 'text',
				afterCode: `Sitemap: ${origin}/sitemap.xml`
			}),
			metadata: { url: `${origin}/robots.txt` }
		});
	} else {
		upsertRuleOutcome(anchorRules, robotsMissingSitemapRule, 'pass');
	}

	const blocksWildcard = !isPathAllowedByRobots('/', '*', parsedRobots.groups);
	const blocksGooglebot = !isPathAllowedByRobots('/', 'googlebot', parsedRobots.groups);
	if (blocksGooglebot) {
		upsertRuleOutcome(anchorRules, robotsBlocksIndexingRule, 'fail');
		anchor.pageResult.issues.push({
			id: robotsBlocksIndexingRule,
			scanner: scannerName,
			severity: 'serious',
			category: 'crawler-files',
			scope: 'origin',
			title: 'robots.txt Blocks Googlebot on the Homepage',
			description: `${origin}/robots.txt disallows crawling "/" for Googlebot.`,
			helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/robots/intro',
			...(SEO_FIXES['robots-blocks-indexing']
				? { howToFix: SEO_FIXES['robots-blocks-indexing'] }
				: {}),
			remediation: htmlRemediation({
				summary:
					SEO_FIXES['robots-blocks-indexing'] ?? 'Allow search engine crawlers in /robots.txt.',
				language: 'text',
				beforeCode: `Disallow: ${matchingRobotsRule('/', 'googlebot', parsedRobots.groups)?.pattern ?? '/'}`,
				afterCode: 'User-agent: Googlebot\nAllow: /'
			}),
			metadata: { blocksWildcard, blocksGooglebot }
		});
	} else {
		upsertRuleOutcome(anchorRules, robotsBlocksIndexingRule, 'pass');
	}

	return parsedRobots;
}

async function collectSitemapLocsAndErrors(
	sitemapFiles: FetchedCrawlerFile[],
	targetValidationPolicy: TargetValidationPolicy,
	sharedCrawlerFileCache?: Map<string, Promise<FetchedCrawlerFile>>
): Promise<{ sitemapErrors: string[]; collectedLocUrls: string[]; hasCompleteUrlset: boolean }> {
	const sitemapErrors: string[] = [];
	const collectedLocUrls: string[] = [];
	let hasCompleteUrlset = true;

	for (const smFile of sitemapFiles) {
		if (smFile.error) {
			sitemapErrors.push(`${smFile.url}: request failed (${smFile.error})`);
			hasCompleteUrlset = false;
			continue;
		}
		if (smFile.exceededLimit) {
			sitemapErrors.push(`${smFile.url}: exceeded 5 MiB read bound`);
			hasCompleteUrlset = false;
			continue;
		}
		if (smFile.status === null || smFile.status >= 400) {
			sitemapErrors.push(`${smFile.url}: returned HTTP ${smFile.status ?? 'error'}`);
			hasCompleteUrlset = false;
			continue;
		}
		if (looksLikeHtmlDocument(smFile.contentType, smFile.body)) {
			sitemapErrors.push(`${smFile.url}: returned text/html SPA fallback instead of XML`);
			hasCompleteUrlset = false;
			continue;
		}

		const parsedSm = validateAndParseSitemapXml(smFile.body);
		if (!parsedSm.valid) {
			for (const err of parsedSm.errors) {
				sitemapErrors.push(`${smFile.url}: ${err}`);
			}
			hasCompleteUrlset = false;
			continue;
		}

		if (parsedSm.kind === 'urlset') {
			collectedLocUrls.push(...parsedSm.urls);
		} else if (parsedSm.kind === 'sitemapindex') {
			if (parsedSm.childSitemaps.length > 3) {
				hasCompleteUrlset = false;
			}
			const children = await Promise.all(
				parsedSm.childSitemaps.slice(0, 3).map((u) =>
					fetchBoundedFile(u, MAX_SITEMAP_BYTES, targetValidationPolicy, {
						allowGzipDecompress: true,
						...(sharedCrawlerFileCache ? { sharedCache: sharedCrawlerFileCache } : {})
					})
				)
			);
			for (const child of children) {
				if (
					child.error ||
					child.status !== 200 ||
					child.exceededLimit ||
					looksLikeHtmlDocument(child.contentType, child.body)
				) {
					hasCompleteUrlset = false;
					continue;
				}
				const parsedChild = validateAndParseSitemapXml(child.body);
				if (parsedChild.valid && parsedChild.kind === 'urlset') {
					collectedLocUrls.push(...parsedChild.urls);
				} else {
					hasCompleteUrlset = false;
				}
			}
		}
	}

	return { sitemapErrors, collectedLocUrls, hasCompleteUrlset };
}

function isUrlDisallowedOnOrigin(
	targetUrl: string,
	origin: string | null,
	parsedRobots: ParsedRobotsResult | null
): boolean {
	if (!parsedRobots) {
		return false;
	}
	try {
		const parsed = new URL(targetUrl);
		if (origin !== null && parsed.origin !== origin) {
			return false;
		}
		return !isPathAllowedByRobots(
			`${parsed.pathname}${parsed.search}`,
			'googlebot',
			parsedRobots.groups
		);
	} catch {
		return false;
	}
}

function classifyDirtySitemapEntry(
	locUrl: string,
	normLoc: string | null,
	origin: string,
	parsedRobots: ParsedRobotsResult | null,
	scannedByNorm: Map<string, CrossPagePageContext>
): string | null {
	if (isUrlDisallowedOnOrigin(locUrl, origin, parsedRobots)) {
		return 'disallowed by robots.txt';
	}
	const matched = normLoc ? scannedByNorm.get(normLoc) : undefined;
	if (!matched) {
		return null;
	}
	const status = matched.seoData.statusCode ?? 200;
	if (status >= 400) {
		return `returned HTTP ${status}`;
	}
	if (isPageNoindex(matched.seoData)) {
		return 'marked noindex';
	}
	if (
		(matched.seoData.redirectChain?.length ?? 0) > 0 &&
		matched.pageResult.finalUrl &&
		normalizeUrlForComparison(matched.pageResult.finalUrl) !== normLoc
	) {
		return `redirects to ${matched.pageResult.finalUrl}`;
	}
	if (matched.seoData.canonical) {
		const normCanonical = normalizeUrlForComparison(matched.seoData.canonical, matched.seoData.url);
		if (normCanonical && normLoc && normCanonical !== normLoc) {
			return `non-canonical (canonical is ${matched.seoData.canonical})`;
		}
	}
	return null;
}

function findMissingIndexableCanonicalPages(
	originPages: CrossPagePageContext[],
	sitemapNormSet: Set<string>,
	parsedRobots: ParsedRobotsResult | null
): string[] {
	const missing: string[] = [];
	for (const ctx of originPages) {
		const normPage = normalizeUrlForComparison(ctx.pageResult.url);
		if (!normPage || sitemapNormSet.has(normPage)) {
			continue;
		}
		if ((ctx.seoData.statusCode ?? 200) >= 400 || isPageNoindex(ctx.seoData)) {
			continue;
		}
		if (
			(ctx.seoData.redirectChain?.length ?? 0) > 0 &&
			ctx.pageResult.finalUrl &&
			normalizeUrlForComparison(ctx.pageResult.finalUrl) !== normPage
		) {
			continue;
		}
		if (ctx.seoData.canonical) {
			const normCan = normalizeUrlForComparison(ctx.seoData.canonical, ctx.seoData.url);
			if (normCan && normCan !== normPage) {
				continue;
			}
		}
		if (isUrlDisallowedOnOrigin(ctx.pageResult.url, null, parsedRobots)) {
			continue;
		}
		missing.push(ctx.pageResult.url);
	}
	return missing;
}

async function evaluateSitemapsForOrigin(params: {
	origin: string;
	isStaticMode: boolean;
	originPages: CrossPagePageContext[];
	parsedRobots: ParsedRobotsResult | null;
	defaultSitemapFile: FetchedCrawlerFile;
	anchor: CrossPagePageContext;
	anchorRules: RuleEvaluation[];
	scannerName: string;
	targetValidationPolicy: TargetValidationPolicy;
	sharedCrawlerFileCache?: Map<string, Promise<FetchedCrawlerFile>>;
}): Promise<void> {
	const {
		origin,
		isStaticMode,
		originPages,
		parsedRobots,
		defaultSitemapFile,
		anchor,
		anchorRules,
		scannerName,
		targetValidationPolicy,
		sharedCrawlerFileCache
	} = params;
	const sitemapInvalidRule = `${scannerName}-sitemap-invalid`;
	const sitemapDirtyRule = `${scannerName}-sitemap-dirty-urls`;

	const declaredSitemaps = parsedRobots?.sitemaps.slice(0, 3) ?? [];
	const sitemapFiles: FetchedCrawlerFile[] =
		declaredSitemaps.length > 0
			? await Promise.all(
					declaredSitemaps.map((smUrl) =>
						smUrl === `${origin}/sitemap.xml`
							? Promise.resolve(defaultSitemapFile)
							: fetchBoundedFile(smUrl, MAX_SITEMAP_BYTES, targetValidationPolicy, {
									allowGzipDecompress: true,
									...(sharedCrawlerFileCache ? { sharedCache: sharedCrawlerFileCache } : {})
								})
					)
				)
			: [defaultSitemapFile];

	const primarySitemap = sitemapFiles[0] ?? defaultSitemapFile;
	if (isStaticMode && primarySitemap.status !== 200) {
		upsertRuleOutcome(anchorRules, sitemapInvalidRule, 'inapplicable');
		upsertRuleOutcome(anchorRules, sitemapDirtyRule, 'inapplicable');
		return;
	}

	const { sitemapErrors, collectedLocUrls, hasCompleteUrlset } = await collectSitemapLocsAndErrors(
		sitemapFiles,
		targetValidationPolicy,
		sharedCrawlerFileCache
	);

	if (sitemapErrors.length > 0) {
		upsertRuleOutcome(anchorRules, sitemapInvalidRule, 'fail');
		upsertRuleOutcome(anchorRules, sitemapDirtyRule, 'inapplicable');

		anchor.pageResult.issues.push({
			id: sitemapInvalidRule,
			scanner: scannerName,
			severity: 'serious',
			category: 'crawler-files',
			scope: 'origin',
			title: 'Missing or Invalid XML Sitemap',
			description: `Sitemap check failed: ${sitemapErrors.slice(0, 3).join('; ')}.`,
			helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap',
			...(SEO_FIXES['sitemap-invalid'] ? { howToFix: SEO_FIXES['sitemap-invalid'] } : {}),
			remediation: htmlRemediation({
				summary: SEO_FIXES['sitemap-invalid'] ?? 'Serve a valid XML sitemap at /sitemap.xml.',
				language: 'xml',
				afterCode: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url>\n    <loc>${origin}/</loc>\n  </url>\n</urlset>`
			}),
			metadata: { errors: sitemapErrors.slice(0, 10) }
		});
		return;
	}

	upsertRuleOutcome(anchorRules, sitemapInvalidRule, 'pass');

	const scannedByNorm = new Map<string, CrossPagePageContext>();
	for (const ctx of originPages) {
		const norm = normalizeUrlForComparison(ctx.pageResult.url);
		if (norm) {
			scannedByNorm.set(norm, ctx);
		}
	}

	const dirtyEntries: { url: string; reason: string }[] = [];
	const sitemapNormSet = new Set<string>();

	for (const locUrl of collectedLocUrls) {
		const normLoc = normalizeUrlForComparison(locUrl);
		if (normLoc) {
			sitemapNormSet.add(normLoc);
		}
		const reason = classifyDirtySitemapEntry(locUrl, normLoc, origin, parsedRobots, scannedByNorm);
		if (reason) {
			dirtyEntries.push({ url: locUrl, reason });
		}
	}

	const missingCanonicalPages =
		hasCompleteUrlset &&
		(parsedRobots?.sitemaps.length ?? 0) <= declaredSitemaps.length &&
		process.env.SCAN_PURPOSE !== 'verification'
			? findMissingIndexableCanonicalPages(originPages, sitemapNormSet, parsedRobots)
			: [];

	const gaps = new Set(missingCanonicalPages);
	for (const { pageResult: page } of originPages) {
		const norm = normalizeUrlForComparison(page.url);
		const normFinal =
			page.finalUrl && page.finalUrl.length > 0 ? normalizeUrlForComparison(page.finalUrl) : null;
		if (!norm && !normFinal) {
			continue;
		}
		const seo = (page.seo ??= {});
		const isListed =
			(norm !== null && sitemapNormSet.has(norm)) ||
			(normFinal !== null && sitemapNormSet.has(normFinal));
		if (isListed) {
			seo.inSitemap = true;
		} else if (
			hasCompleteUrlset &&
			(parsedRobots?.sitemaps.length ?? 0) <= declaredSitemaps.length
		) {
			seo.inSitemap = false;
		}
		if (gaps.has(page.url)) {
			seo.sitemapGap = true;
		}
	}
	if (dirtyEntries.length > 0 || missingCanonicalPages.length > 0) {
		upsertRuleOutcome(anchorRules, sitemapDirtyRule, 'fail');
		const parts: string[] = [];
		if (dirtyEntries.length > 0) {
			parts.push(
				`${dirtyEntries.length} non-indexable/non-canonical <loc> URL(s) (${dirtyEntries
					.slice(0, 3)
					.map((d) => `${d.url}: ${d.reason}`)
					.join('; ')})`
			);
		}
		if (missingCanonicalPages.length > 0) {
			parts.push(
				`${missingCanonicalPages.length} indexable canonical page(s) missing from sitemap (${missingCanonicalPages.slice(0, 3).join(', ')})`
			);
		}
		anchor.pageResult.issues.push({
			id: sitemapDirtyRule,
			scanner: scannerName,
			severity: 'moderate',
			category: 'crawler-files',
			scope: 'origin',
			title: 'Sitemap Contains Dirty URLs or Omits Indexable Pages',
			description: `XML sitemap hygiene issues: ${parts.join('; ')}.`,
			helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap',
			...(SEO_FIXES['sitemap-dirty-urls'] ? { howToFix: SEO_FIXES['sitemap-dirty-urls'] } : {}),
			metadata: {
				dirtyUrls: dirtyEntries.slice(0, 10),
				missingPages: missingCanonicalPages.slice(0, 10)
			}
		});
	} else {
		upsertRuleOutcome(anchorRules, sitemapDirtyRule, 'pass');
	}
}

function evaluateLlmsAndAiCrawlersForOrigin(params: {
	origin: string;
	isStaticMode: boolean;
	originPages: CrossPagePageContext[];
	parsedRobots: ParsedRobotsResult | null;
	llmsFile: FetchedCrawlerFile;
	anchor: CrossPagePageContext;
	anchorRules: RuleEvaluation[];
	scannerName: string;
}): void {
	const {
		origin,
		isStaticMode,
		originPages,
		parsedRobots,
		llmsFile,
		anchor,
		anchorRules,
		scannerName
	} = params;

	const llmsRule = `${scannerName}-llms-txt`;
	const siteTitle = anchor.seoData.title ?? new URL(origin).hostname;
	const siteDesc = anchor.seoData.description ?? 'Official documentation and product pages.';
	const llmsTemplate = `# ${siteTitle}\n\n> ${siteDesc}\n\n## Key Pages\n\n- [Home](${origin}/): Main overview`;

	if (isStaticMode && llmsFile.status !== 200) {
		upsertRuleOutcome(anchorRules, llmsRule, 'inapplicable');
	} else if (llmsFile.error || llmsFile.status === null || llmsFile.status >= 400) {
		upsertRuleOutcome(anchorRules, llmsRule, 'fail');
		anchor.pageResult.issues.push({
			id: llmsRule,
			scanner: scannerName,
			severity: 'info',
			category: 'crawler-files',
			scope: 'origin',
			title: 'Missing /llms.txt AI Discovery File',
			description: `${origin}/llms.txt was not found (HTTP ${llmsFile.status ?? 'unreachable'}). Publishing /llms.txt provides a concise Markdown index for LLM-powered search and coding assistants.`,
			helpUrl: 'https://llmstxt.org/',
			...(SEO_FIXES['llms-txt'] ? { howToFix: SEO_FIXES['llms-txt'] } : {}),
			remediation: htmlRemediation({
				summary: SEO_FIXES['llms-txt'] ?? 'Add a Markdown /llms.txt file.',
				language: 'markdown',
				afterCode: llmsTemplate
			}),
			metadata: { url: `${origin}/llms.txt`, status: llmsFile.status }
		});
	} else {
		const llmsProblems: string[] = [];
		if (llmsFile.exceededLimit) {
			llmsProblems.push('exceeded 512 KiB size limit');
		} else if (looksLikeHtmlDocument(llmsFile.contentType, llmsFile.body)) {
			llmsProblems.push('returned text/html SPA fallback instead of plain-text Markdown');
		} else {
			llmsProblems.push(...validateLlmsTxt(llmsFile.body));
		}

		if (parsedRobots && !isPathAllowedByRobots('/llms.txt', '*', parsedRobots.groups)) {
			llmsProblems.push('/llms.txt is blocked by robots.txt');
		}

		if (llmsProblems.length > 0) {
			upsertRuleOutcome(anchorRules, llmsRule, 'fail');
			anchor.pageResult.issues.push({
				id: llmsRule,
				scanner: scannerName,
				severity: 'info',
				category: 'crawler-files',
				scope: 'origin',
				title: 'Invalid /llms.txt Formatting',
				description: `${origin}/llms.txt has formatting issues: ${llmsProblems.join('; ')}.`,
				helpUrl: 'https://llmstxt.org/',
				...(SEO_FIXES['llms-txt'] ? { howToFix: SEO_FIXES['llms-txt'] } : {}),
				remediation: htmlRemediation({
					summary: SEO_FIXES['llms-txt'] ?? 'Format /llms.txt according to llmstxt.org.',
					language: 'markdown',
					afterCode: llmsTemplate
				}),
				metadata: { url: `${origin}/llms.txt`, problems: llmsProblems }
			});
		} else {
			upsertRuleOutcome(anchorRules, llmsRule, 'pass');
		}
	}

	const aiBlockedRule = `${scannerName}-ai-crawler-blocked`;
	const hasHeaderSignals = originPages.some((p) => Boolean(p.seoData.xRobotsTag));
	if (isStaticMode && !parsedRobots && !hasHeaderSignals) {
		upsertRuleOutcome(anchorRules, aiBlockedRule, 'inapplicable');
		return;
	}

	const blockedBots = new Set<string>();
	if (parsedRobots) {
		for (const bot of AI_CRAWLER_BOTS) {
			if (!isPathAllowedByRobots('/', bot, parsedRobots.groups)) {
				blockedBots.add(bot);
			}
		}
	}
	for (const p of originPages) {
		for (const bot of parseBlockedAiCrawlersFromPage(p.seoData)) {
			blockedBots.add(bot);
		}
	}

	if (blockedBots.size > 0) {
		const list = [...blockedBots];
		upsertRuleOutcome(anchorRules, aiBlockedRule, 'fail');
		anchor.pageResult.issues.push({
			id: aiBlockedRule,
			scanner: scannerName,
			severity: 'info',
			category: 'crawler-files',
			scope: 'origin',
			title: 'AI Search / LLM Crawlers Blocked',
			description: `Origin blocks AI crawler(s): ${list.join(', ')}. Verify this matches your AI search visibility and training policy.`,
			...(SEO_FIXES['ai-crawler-blocked'] ? { howToFix: SEO_FIXES['ai-crawler-blocked'] } : {}),
			metadata: { blockedCrawlers: list }
		});
	} else {
		upsertRuleOutcome(anchorRules, aiBlockedRule, 'pass');
	}
}

interface OriginVariantHop {
	fromUrl: string;
	status: number;
	toUrl: string;
}

interface ProbedOriginVariant {
	startUrl: string;
	reachable: boolean;
	finalUrl: string;
	finalStatus: number | null;
	hops: OriginVariantHop[];
}

async function probeSingleOriginVariant(
	startUrl: string,
	targetValidationPolicy: TargetValidationPolicy
): Promise<ProbedOriginVariant> {
	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort();
	}, ORIGIN_CANONICAL_TIMEOUT_MS);

	let currentUrl = startUrl;
	let method: 'HEAD' | 'GET' = 'HEAD';
	const hops: OriginVariantHop[] = [];

	try {
		for (let hop = 0; hop <= MAX_ORIGIN_CANONICAL_HOPS; hop++) {
			await validateTargetURLForPolicy(currentUrl, targetValidationPolicy);
			let resp = await fetch(currentUrl, {
				method,
				redirect: 'manual',
				signal: controller.signal,
				headers: { 'User-Agent': USER_AGENT }
			});
			void resp.body?.cancel();

			if (
				method === 'HEAD' &&
				(resp.status === 403 || resp.status === 405 || resp.status === 501)
			) {
				method = 'GET';
				resp = await fetch(currentUrl, {
					method: 'GET',
					redirect: 'manual',
					signal: controller.signal,
					headers: { 'User-Agent': USER_AGENT }
				});
				void resp.body?.cancel();
			}

			const location = resp.headers.get('location');
			if (!isRedirectStatus(resp.status) || !location) {
				return {
					startUrl,
					reachable: true,
					finalUrl: currentUrl,
					finalStatus: resp.status,
					hops
				};
			}

			let nextUrl: string;
			try {
				nextUrl = new URL(location, currentUrl).toString();
			} catch {
				return {
					startUrl,
					reachable: true,
					finalUrl: currentUrl,
					finalStatus: resp.status,
					hops
				};
			}

			hops.push({ fromUrl: currentUrl, status: resp.status, toUrl: nextUrl });
			if (resp.status === 303) {
				method = 'GET';
			}
			currentUrl = nextUrl;

			if (hop === MAX_ORIGIN_CANONICAL_HOPS) {
				return {
					startUrl,
					reachable: true,
					finalUrl: currentUrl,
					finalStatus: resp.status,
					hops
				};
			}
		}

		return {
			startUrl,
			reachable: true,
			finalUrl: currentUrl,
			finalStatus: null,
			hops
		};
	} catch {
		return {
			startUrl,
			reachable: false,
			finalUrl: currentUrl,
			finalStatus: null,
			hops
		};
	} finally {
		clearTimeout(timer);
	}
}

async function evaluateOriginCanonicalizationForOrigin(params: {
	origin: string;
	isStaticMode: boolean;
	anchor: CrossPagePageContext;
	anchorRules: RuleEvaluation[];
	scannerName: string;
	targetValidationPolicy: TargetValidationPolicy;
}): Promise<void> {
	const { origin, isStaticMode, anchor, anchorRules, scannerName, targetValidationPolicy } = params;
	const ruleId = `${scannerName}-origin-canonicalization`;

	let parsedOrigin: URL;
	try {
		parsedOrigin = new URL(origin);
	} catch {
		upsertRuleOutcome(anchorRules, ruleId, 'inapplicable');
		return;
	}

	const rawHost = parsedOrigin.hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
	if (
		isStaticMode ||
		rawHost === 'localhost' ||
		rawHost.endsWith('.localhost') ||
		isIP(rawHost) !== 0 ||
		!rawHost.includes('.') ||
		parsedOrigin.port !== ''
	) {
		upsertRuleOutcome(anchorRules, ruleId, 'inapplicable');
		return;
	}

	const apex = rawHost.replace(/^www\./i, '');
	const variantUrls = [
		`http://${apex}/`,
		`http://www.${apex}/`,
		`https://${apex}/`,
		`https://www.${apex}/`
	];

	const probedVariants = await Promise.all(
		variantUrls.map((u) => probeSingleOriginVariant(u, targetValidationPolicy))
	);
	const reachable = probedVariants.filter((v) => v.reachable);
	if (reachable.length === 0) {
		upsertRuleOutcome(anchorRules, ruleId, 'incomplete');
		return;
	}

	const problems: string[] = [];

	for (const variant of reachable) {
		if (variant.hops.length >= 2) {
			const chain = [variant.startUrl, ...variant.hops.map((h) => h.toUrl)].join(' -> ');
			problems.push(
				`${variant.startUrl} requires ${variant.hops.length} redirect hops (${chain}) instead of a single direct permanent redirect`
			);
		}
		for (const hop of variant.hops) {
			if (hop.status !== 302 && hop.status !== 307) {
				continue;
			}
			try {
				const fromU = new URL(hop.fromUrl);
				const toU = new URL(hop.toUrl);
				const isSchemeUpgrade = fromU.protocol === 'http:' && toU.protocol === 'https:';
				const isHostChange = fromU.hostname.toLowerCase() !== toU.hostname.toLowerCase();
				if (isSchemeUpgrade || isHostChange) {
					problems.push(
						`${hop.fromUrl} -> ${hop.toUrl} uses temporary HTTP ${hop.status} instead of permanent 301 or 308`
					);
				}
			} catch {
				// ignore malformed hop URL
			}
		}
	}

	const httpsApex = probedVariants.find((v) => v.startUrl === `https://${apex}/`);
	const httpsWww = probedVariants.find((v) => v.startUrl === `https://www.${apex}/`);
	if (
		httpsApex?.reachable &&
		httpsApex.hops.length === 0 &&
		httpsApex.finalStatus === 200 &&
		httpsWww?.reachable &&
		httpsWww.hops.length === 0 &&
		httpsWww.finalStatus === 200
	) {
		problems.push(
			`both https://${apex}/ and https://www.${apex}/ return HTTP 200 OK without redirecting to a single canonical host (split-host duplicate indexing)`
		);
	}

	if (problems.length > 0) {
		upsertRuleOutcome(anchorRules, ruleId, 'fail');
		const preferredHost = rawHost.startsWith('www.') ? `www.${apex}` : apex;
		anchor.pageResult.issues.push({
			id: ruleId,
			scanner: scannerName,
			severity: 'serious',
			category: 'technical',
			scope: 'origin',
			title: 'Origin Host / HTTPS Canonicalization Issues',
			description: `Origin canonicalization failure for ${apex}: ${problems.join('; ')}.`,
			helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/301-redirects',
			...(SEO_FIXES['origin-canonicalization']
				? { howToFix: SEO_FIXES['origin-canonicalization'] }
				: {}),
			remediation: htmlRemediation({
				summary:
					SEO_FIXES['origin-canonicalization'] ??
					`Redirect all HTTP and non-canonical host variants directly to https://${preferredHost}/ with HTTP 301.`,
				language: 'nginx',
				afterCode: `server {\n  listen 80;\n  listen 443 ssl;\n  server_name ${preferredHost === apex ? `www.${apex}` : apex};\n  return 301 https://${preferredHost}$request_uri;\n}`
			}),
			metadata: {
				apex,
				problems,
				variants: probedVariants
			}
		});
	} else {
		upsertRuleOutcome(anchorRules, ruleId, 'pass');
	}
}

function parseIconMinDimensions(icon: SiteIconTagData): {
	isScalable: boolean;
	hasExplicitSizes: boolean;
	maxMinDim: number;
} {
	const sizesLower = icon.sizes.trim().toLowerCase();
	const sizeTokens = sizesLower.split(/\s+/).filter(Boolean);
	const isScalable =
		sizeTokens.includes('any') ||
		icon.type.toLowerCase().includes('svg') ||
		/\.svg(?:\?|#|$)/i.test(icon.href);

	const dimRegex = /(\d+)[xX](\d+)/g;
	let match: RegExpExecArray | null;
	let hasExplicitSizes = false;
	let maxMinDim = 0;
	while ((match = dimRegex.exec(sizesLower)) !== null) {
		hasExplicitSizes = true;
		const w = Number.parseInt(match[1] ?? '0', 10);
		const h = Number.parseInt(match[2] ?? '0', 10);
		const minDim = Math.min(w, h);
		if (minDim > maxMinDim) {
			maxMinDim = minDim;
		}
	}

	return { isScalable, hasExplicitSizes, maxMinDim };
}

async function evaluateSerpSiteIconForOrigin(params: {
	origin: string;
	isStaticMode: boolean;
	parsedRobots: ParsedRobotsResult | null;
	anchor: CrossPagePageContext;
	anchorRules: RuleEvaluation[];
	scannerName: string;
	targetValidationPolicy: TargetValidationPolicy;
}): Promise<void> {
	const {
		origin,
		isStaticMode,
		parsedRobots,
		anchor,
		anchorRules,
		scannerName,
		targetValidationPolicy
	} = params;
	const ruleId = `${scannerName}-serp-site-icon`;

	if (isStaticMode) {
		upsertRuleOutcome(anchorRules, ruleId, 'inapplicable');
		return;
	}

	const allIcons = anchor.seoData.icons ?? [];
	const standardIcons = allIcons.filter((ic) => {
		const relTokens = ic.rel.toLowerCase().split(/\s+/).filter(Boolean);
		return relTokens.includes('icon') && ic.href.trim().length > 0;
	});

	let primaryIconUrl = `${origin}/favicon.ico`;
	let bestScore = -1;

	for (const ic of standardIcons) {
		let resolved: string;
		try {
			const parsed = new URL(ic.href.trim(), anchor.seoData.url);
			if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
				continue;
			}
			resolved = parsed.toString();
		} catch {
			continue;
		}
		const info = parseIconMinDimensions(ic);
		const score = info.isScalable ? 10_000 : info.maxMinDim;
		if (score > bestScore) {
			bestScore = score;
			primaryIconUrl = resolved;
		}
	}

	const problems: string[] = [];

	if (standardIcons.length > 0) {
		const analyzed = standardIcons.map((ic) => ({ ic, info: parseIconMinDimensions(ic) }));
		const anyScalable = analyzed.some((a) => a.info.isScalable);
		const anyExplicitSizes = analyzed.some((a) => a.info.hasExplicitSizes);
		const anyUnsizedIco = analyzed.some(
			(a) => !a.info.hasExplicitSizes && /\.ico(?:\?|#|$)/i.test(a.ic.href)
		);
		const anyAtLeast48 = analyzed.some((a) => a.info.maxMinDim >= 48);

		if (!anyScalable && anyExplicitSizes && !anyAtLeast48 && !anyUnsizedIco) {
			const declaredSizes = analyzed.map((a) => a.ic.sizes.trim()).filter((s) => s.length > 0);
			problems.push(
				`declared <link rel="icon"> sizes (${declaredSizes.join(', ')}) are all < 48x48px (Google Search SERP requires >= 48x48px multiples or an SVG icon)`
			);
		}
	}

	const iconFile = await fetchBoundedFile(
		primaryIconUrl,
		MAX_ICON_PROBE_BYTES,
		targetValidationPolicy
	);
	const lowerCt = iconFile.contentType.toLowerCase();
	if (iconFile.error || iconFile.status === null || iconFile.status !== 200) {
		problems.push(
			`site icon ${primaryIconUrl} ${iconFile.status ? `returned HTTP ${iconFile.status}` : `could not be reached (${iconFile.error ?? 'network error'})`}`
		);
	} else if (looksLikeHtmlDocument(iconFile.contentType, iconFile.body)) {
		problems.push(`site icon ${primaryIconUrl} returned text/html instead of an image`);
	} else if (
		(lowerCt.startsWith('application/json') || lowerCt.startsWith('text/plain')) &&
		iconFile.body.trim().length > 0 &&
		!/<svg[\s>]/i.test(iconFile.body)
	) {
		problems.push(
			`site icon ${primaryIconUrl} returned ${iconFile.contentType} instead of an image`
		);
	}

	if (parsedRobots) {
		try {
			const parsedIcon = new URL(primaryIconUrl);
			if (parsedIcon.origin === origin) {
				const iconPathAndQuery = `${parsedIcon.pathname}${parsedIcon.search}`;
				if (!isPathAllowedByRobots(iconPathAndQuery, 'googlebot', parsedRobots.groups)) {
					problems.push(`site icon ${iconPathAndQuery} is blocked by robots.txt for Googlebot`);
				}
			}
		} catch {
			// ignore invalid URL
		}
	}

	if (problems.length > 0) {
		upsertRuleOutcome(anchorRules, ruleId, 'fail');
		anchor.pageResult.issues.push({
			id: ruleId,
			scanner: scannerName,
			severity: 'moderate',
			category: 'technical',
			scope: 'origin',
			title: 'Missing, Undersized, or Uncrawlable Google SERP Site Icon',
			description: `SERP site icon validation failed for ${origin}: ${problems.join('; ')}.`,
			helpUrl: 'https://developers.google.com/search/docs/appearance/favicon-in-search',
			...(SEO_FIXES['serp-site-icon'] ? { howToFix: SEO_FIXES['serp-site-icon'] } : {}),
			remediation: htmlRemediation({
				summary:
					SEO_FIXES['serp-site-icon'] ??
					'Declare an HTTP 200 >= 48x48px or SVG site icon crawlable by Googlebot.',
				afterCode: `<link rel="icon" href="${escapeHtmlAttr(`${origin}/favicon-48x48.png`)}" sizes="48x48" type="image/png">\n<link rel="icon" href="${escapeHtmlAttr(`${origin}/icon.svg`)}" type="image/svg+xml">`
			}),
			metadata: {
				primaryIconUrl,
				status: iconFile.status,
				contentType: iconFile.contentType,
				declaredIcons: standardIcons.map((ic) => ({
					rel: ic.rel,
					href: ic.href,
					sizes: ic.sizes,
					type: ic.type
				})),
				problems
			}
		});
	} else {
		upsertRuleOutcome(anchorRules, ruleId, 'pass');
	}
}

export function extractLlmsMarkdownLinks(rawBody: string): { label: string; target: string }[] {
	const withoutFences = rawBody.replace(/```[\s\S]*?```/g, '').replace(/~~~[\s\S]*?~~~/g, '');
	const links: { label: string; target: string }[] = [];
	const linkRegex = /(?<!!)\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
	let match: RegExpExecArray | null;
	while ((match = linkRegex.exec(withoutFences)) !== null) {
		const label = (match[1] ?? '').trim();
		const target = (match[2] ?? '').trim();
		if (label && target) {
			links.push({ label, target });
		}
	}
	return links;
}

function probedHtmlOrHeaderHasNoindex(probed: FetchedCrawlerFile): boolean {
	if (headerHasGoogleNoindex(probed.xRobotsTag)) {
		return true;
	}
	return parseHtmlHeadSignals(probed.body).hasNoindexMeta;
}

async function runWithConcurrency<T, R>(
	items: T[],
	concurrency: number,
	worker: (item: T) => Promise<R>
): Promise<R[]> {
	const results: R[] = [];
	let cursor = 0;
	const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (cursor < items.length) {
			const idx = cursor;
			cursor += 1;
			const item = items[idx];
			if (item !== undefined) {
				results[idx] = await worker(item);
			}
		}
	});
	await Promise.all(runners);
	return results;
}

function collectDepth1IndexableCanonicalPages(
	origin: string,
	originPages: CrossPagePageContext[],
	parsedRobots: ParsedRobotsResult | null
): { normUrl: string; pathname: string; url: string }[] {
	const seen = new Set<string>();
	const depth1: { normUrl: string; pathname: string; url: string }[] = [];

	for (const ctx of originPages) {
		if ((ctx.seoData.statusCode ?? 200) >= 400 || isPageNoindex(ctx.seoData)) {
			continue;
		}
		const normPage = normalizeUrlForComparison(ctx.pageResult.url);
		if (!normPage || seen.has(normPage)) {
			continue;
		}
		if (
			(ctx.seoData.redirectChain?.length ?? 0) > 0 &&
			ctx.pageResult.finalUrl &&
			normalizeUrlForComparison(ctx.pageResult.finalUrl) !== normPage
		) {
			continue;
		}
		if (ctx.seoData.canonical) {
			const normCan = normalizeUrlForComparison(ctx.seoData.canonical, ctx.seoData.url);
			if (normCan && normCan !== normPage) {
				continue;
			}
		}
		if (isUrlDisallowedOnOrigin(ctx.pageResult.url, origin, parsedRobots)) {
			continue;
		}

		let parsed: URL;
		try {
			parsed = new URL(ctx.pageResult.url);
		} catch {
			continue;
		}
		if (parsed.origin !== origin || parsed.search !== '') {
			continue;
		}
		const segments = parsed.pathname.split('/').filter((s) => s.length > 0);
		if (segments.length !== 1) {
			continue;
		}
		const single = segments[0] ?? '';
		if (/\.(?:xml|txt|json|pdf|zip)$/i.test(single)) {
			continue;
		}

		seen.add(normPage);
		depth1.push({
			normUrl: normPage,
			pathname: `/${single}`,
			url: ctx.pageResult.url
		});
	}

	return depth1;
}

interface ResolvedLlmsOriginLink {
	rawTarget: string;
	fullUrl: string;
	urlWithoutHash: string;
	normUrl: string;
	fragment: string;
}

function parseLlmsOriginLinks(
	rawBody: string,
	origin: string
): {
	sitemapLinks: string[];
	originResolvedLinks: ResolvedLlmsOriginLink[];
	allLlmsOriginNormSet: Set<string>;
} {
	const rawLinks = extractLlmsMarkdownLinks(rawBody);
	const sitemapLinks: string[] = [];
	const originResolvedLinks: ResolvedLlmsOriginLink[] = [];
	const allLlmsOriginNormSet = new Set<string>();

	for (const item of rawLinks) {
		let parsed: URL;
		try {
			parsed = new URL(item.target, `${origin}/llms.txt`);
		} catch {
			continue;
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			continue;
		}
		if (/\/sitemap(?:[_-]?index)?\.xml$/i.test(parsed.pathname)) {
			sitemapLinks.push(parsed.toString());
			continue;
		}
		if (parsed.origin !== origin) {
			continue;
		}

		const fullUrl = parsed.toString();
		const rawFrag = parsed.hash ? parsed.hash.slice(1).trim() : '';
		parsed.hash = '';
		const urlWithoutHash = parsed.toString();
		const normUrl = normalizeUrlForComparison(urlWithoutHash) ?? urlWithoutHash;
		allLlmsOriginNormSet.add(normUrl);

		if (originResolvedLinks.length < 25) {
			originResolvedLinks.push({
				rawTarget: item.target,
				fullUrl,
				urlWithoutHash,
				normUrl,
				fragment: rawFrag
			});
		}
	}

	return { sitemapLinks, originResolvedLinks, allLlmsOriginNormSet };
}

function checkLlmsDepth1Coverage(params: {
	origin: string;
	originPages: CrossPagePageContext[];
	parsedRobots: ParsedRobotsResult | null;
	allLlmsOriginNormSet: Set<string>;
	problems: string[];
}): string[] {
	const { origin, originPages, parsedRobots, allLlmsOriginNormSet, problems } = params;
	if (originPages.length < 5 || process.env.SCAN_PURPOSE === 'verification') {
		return [];
	}

	const depth1Pages = collectDepth1IndexableCanonicalPages(origin, originPages, parsedRobots);
	const missing = depth1Pages.filter((d) => !allLlmsOriginNormSet.has(d.normUrl));
	const privacyEntry = depth1Pages.find(
		(d) => d.pathname.toLowerCase() === '/privacy' || d.pathname.toLowerCase() === '/privacy-policy'
	);
	const hasAnyPrivacyInLlms = [...allLlmsOriginNormSet].some((u) => {
		try {
			const p = new URL(u).pathname.replace(/\/+$/, '').toLowerCase();
			return p === '/privacy' || p === '/privacy-policy';
		} catch {
			return false;
		}
	});

	if (depth1Pages.length > 0 && missing.length > depth1Pages.length * 0.5) {
		problems.push(
			`/llms.txt omits ${missing.length} of ${depth1Pages.length} key depth-1 indexable pages (${missing
				.slice(0, 4)
				.map((m) => m.pathname)
				.join(', ')})`
		);
		return missing.map((m) => m.url);
	}

	if (privacyEntry && !hasAnyPrivacyInLlms && allLlmsOriginNormSet.size >= 4) {
		problems.push(
			`/llms.txt lists ${allLlmsOriginNormSet.size} site links but omits indexable legal/trust page ${privacyEntry.pathname}`
		);
		return [privacyEntry.url];
	}

	return [];
}

async function evaluateLlmsTxtLinksAndCoverageForOrigin(params: {
	origin: string;
	isStaticMode: boolean;
	originPages: CrossPagePageContext[];
	parsedRobots: ParsedRobotsResult | null;
	llmsFile: FetchedCrawlerFile;
	anchor: CrossPagePageContext;
	anchorRules: RuleEvaluation[];
	scannerName: string;
	targetValidationPolicy: TargetValidationPolicy;
}): Promise<void> {
	const {
		origin,
		isStaticMode,
		originPages,
		parsedRobots,
		llmsFile,
		anchor,
		anchorRules,
		scannerName,
		targetValidationPolicy
	} = params;
	const ruleId = `${scannerName}-llms-txt-links-and-coverage`;

	if (
		isStaticMode ||
		Boolean(llmsFile.error) ||
		llmsFile.status !== 200 ||
		llmsFile.exceededLimit ||
		looksLikeHtmlDocument(llmsFile.contentType, llmsFile.body)
	) {
		upsertRuleOutcome(anchorRules, ruleId, 'inapplicable');
		return;
	}

	const { sitemapLinks, originResolvedLinks, allLlmsOriginNormSet } = parseLlmsOriginLinks(
		llmsFile.body,
		origin
	);

	const scannedByNorm = new Map<string, CrossPagePageContext>();
	for (const ctx of originPages) {
		const norm = normalizeUrlForComparison(ctx.pageResult.url);
		if (norm) {
			scannedByNorm.set(norm, ctx);
		}
		if (ctx.pageResult.finalUrl) {
			const normFinal = normalizeUrlForComparison(ctx.pageResult.finalUrl);
			if (normFinal) {
				scannedByNorm.set(normFinal, ctx);
			}
		}
	}

	const brokenLinks: { url: string; reason: string }[] = [];
	const noindexLinks: string[] = [];
	const brokenFragments: { url: string; fragment: string; targetPage: string }[] = [];
	const unscannedUrlsToProbe = new Set<string>();

	for (const entry of originResolvedLinks) {
		const scanned = scannedByNorm.get(entry.normUrl);
		if (!scanned) {
			unscannedUrlsToProbe.add(entry.urlWithoutHash);
			continue;
		}

		const status = scanned.seoData.statusCode ?? 200;
		if (status >= 400) {
			brokenLinks.push({ url: entry.fullUrl, reason: `HTTP ${status}` });
			continue;
		}
		if (isPageNoindex(scanned.seoData)) {
			noindexLinks.push(entry.fullUrl);
		}
		if (entry.fragment && entry.fragment.toLowerCase() !== 'top' && scanned.seoData.anchorIds) {
			let decoded: string;
			try {
				decoded = decodeURIComponent(entry.fragment);
			} catch {
				decoded = entry.fragment;
			}
			const anchorSet = new Set(scanned.seoData.anchorIds);
			if (
				decoded.toLowerCase() !== 'top' &&
				!anchorSet.has(decoded) &&
				!anchorSet.has(entry.fragment)
			) {
				brokenFragments.push({
					url: entry.fullUrl,
					fragment: decoded,
					targetPage: scanned.pageResult.url
				});
			}
		}
	}

	if (unscannedUrlsToProbe.size > 0) {
		const probeTargets = [...unscannedUrlsToProbe];
		const probedFiles = await runWithConcurrency(probeTargets, 5, (u) =>
			fetchBoundedFile(u, MAX_LLMS_LINK_PROBE_BYTES, targetValidationPolicy)
		);
		for (const [idx, probed] of probedFiles.entries()) {
			const targetUrl = probeTargets[idx] ?? probed.url;
			if (probed.error || probed.status === null || probed.status >= 400) {
				brokenLinks.push({
					url: targetUrl,
					reason: probed.status ? `HTTP ${probed.status}` : (probed.error ?? 'unreachable')
				});
			} else if (probedHtmlOrHeaderHasNoindex(probed)) {
				noindexLinks.push(targetUrl);
			}
		}
	}

	const problems: string[] = [];
	if (sitemapLinks.length > 0) {
		problems.push(
			`/llms.txt links to raw XML sitemap (${sitemapLinks[0]}) — curate clean Markdown or HTML content pages instead of XML sitemaps`
		);
	}
	if (brokenLinks.length > 0) {
		problems.push(
			`${brokenLinks.length} broken link(s) in /llms.txt (${brokenLinks
				.slice(0, 3)
				.map((b) => `${b.url}: ${b.reason}`)
				.join(', ')})`
		);
	}
	if (noindexLinks.length > 0) {
		problems.push(
			`${noindexLinks.length} /llms.txt link(s) point to noindex pages (${noindexLinks.slice(0, 3).join(', ')})`
		);
	}
	if (brokenFragments.length > 0) {
		problems.push(
			`${brokenFragments.length} /llms.txt link(s) reference missing #fragment anchors (${brokenFragments
				.slice(0, 3)
				.map((f) => `${f.url} missing #${f.fragment}`)
				.join(', ')})`
		);
	}

	const missingDepth1Pages = checkLlmsDepth1Coverage({
		origin,
		originPages,
		parsedRobots,
		allLlmsOriginNormSet,
		problems
	});

	if (problems.length > 0) {
		upsertRuleOutcome(anchorRules, ruleId, 'fail');
		anchor.pageResult.issues.push({
			id: ruleId,
			scanner: scannerName,
			severity: 'minor',
			category: 'crawler-files',
			scope: 'origin',
			title: '/llms.txt Contains Broken Links, XML Sitemap Noise, or Incomplete Page Coverage',
			description: `${origin}/llms.txt quality and coverage issues: ${problems.join('; ')}.`,
			helpUrl: 'https://llmstxt.org/',
			...(SEO_FIXES['llms-txt-links-and-coverage']
				? { howToFix: SEO_FIXES['llms-txt-links-and-coverage'] }
				: {}),
			remediation: htmlRemediation({
				summary:
					SEO_FIXES['llms-txt-links-and-coverage'] ??
					'Keep /llms.txt links pointing to HTTP 200 indexable pages and include key depth-1 trust and legal pages.',
				language: 'markdown',
				afterCode: `## Key Pages\n\n- [About](${origin}/about): Company overview\n- [Services](${origin}/services): Core offerings\n- [Privacy Policy](${origin}/privacy): Data handling and privacy terms`
			}),
			metadata: {
				url: `${origin}/llms.txt`,
				sitemapLinks,
				brokenLinks: brokenLinks.slice(0, 10),
				noindexLinks: noindexLinks.slice(0, 10),
				brokenFragments: brokenFragments.slice(0, 10),
				missingDepth1Pages: missingDepth1Pages.slice(0, 10),
				problems
			}
		});
	} else {
		upsertRuleOutcome(anchorRules, ruleId, 'pass');
	}
}

function recordCrawlAccess(
	pages: CrossPagePageContext[],
	robots: ParsedRobotsResult | null,
	file: FetchedCrawlerFile,
	scanner: string,
	isStaticMode: boolean
) {
	const ruleId = scanner + '-robots-path-blocked';
	if (isStaticMode && !robots && file.status !== 200) {
		for (const { pageResult: page } of pages) {
			const rules = (page.rules ??= []);
			upsertRuleOutcome(rules, ruleId, 'inapplicable');
		}
		return;
	}
	const groups = robots?.groups ?? (file.status === 404 || file.status === 410 ? [] : null);
	const root = groups && matchingRobotsRule('/', 'googlebot', groups);
	for (const { pageResult: page } of pages) {
		const snapshot = (page.seo ??= {});
		const rules = (page.rules ??= []);
		if (!groups) {
			upsertRuleOutcome(rules, ruleId, 'incomplete');
			(snapshot.coverageNotes ??= []).push('Could not verify crawl access from robots.txt.');
			continue;
		}
		const rawUrl = page.finalUrl && page.finalUrl.length > 0 ? page.finalUrl : page.url;
		let url: URL;
		try {
			url = new URL(rawUrl);
		} catch {
			upsertRuleOutcome(rules, ruleId, 'incomplete');
			continue;
		}
		const path = url.pathname + url.search;
		const match = matchingRobotsRule(path, 'googlebot', groups);
		snapshot.googlebotAllowed = match?.allow ?? true;
		// The existing homepage finding already describes this exact directive.
		if (!match || match.allow || match === root) {
			upsertRuleOutcome(rules, ruleId, match && !match.allow ? 'inapplicable' : 'pass');
			continue;
		}
		upsertRuleOutcome(rules, ruleId, 'fail');
		page.issues.push({
			id: ruleId,
			scanner,
			severity: 'serious',
			scope: 'page',
			category: 'indexing',
			title: 'Googlebot cannot crawl this path',
			description: `The robots.txt rule Disallow: ${match.pattern} matches ${path}. Googlebot may miss page content and noindex directives.`,
			howToFix:
				'If this page should be crawled, narrow the matching Disallow rule or add a more specific Allow rule. Verify the URL after deployment.',
			helpUrl: 'https://developers.google.com/crawling/docs/robots-txt/robots-txt-spec',
			metadata: { pattern: match.pattern, bot: 'googlebot', path }
		});
	}
}

export async function evaluateOriginCrawlerFiles(params: {
	provenance: Provenance;
	pages: CrossPagePageContext[];
	scannerName: string;
	targetValidationPolicy: TargetValidationPolicy;
	sharedCrawlerFileCache?: Map<string, Promise<FetchedCrawlerFile>>;
}): Promise<void> {
	const { provenance, pages, scannerName, targetValidationPolicy, sharedCrawlerFileCache } = params;
	const successfulPages = pages.filter((p) => p.pageResult.success);
	if (successfulPages.length === 0) {
		return;
	}

	const isStaticMode = provenance.mode === 'static';
	const pagesByOrigin = new Map<string, CrossPagePageContext[]>();
	for (const ctx of successfulPages) {
		const rawOriginUrl =
			ctx.pageResult.finalUrl && ctx.pageResult.finalUrl.length > 0
				? ctx.pageResult.finalUrl
				: ctx.pageResult.url;
		let origin: string;
		try {
			origin = new URL(rawOriginUrl).origin;
		} catch {
			continue;
		}
		const group = pagesByOrigin.get(origin) ?? [];
		group.push(ctx);
		pagesByOrigin.set(origin, group);
	}

	for (const [origin, originPages] of pagesByOrigin) {
		const sorted = [...originPages].sort((a, b) =>
			a.pageResult.url.localeCompare(b.pageResult.url)
		);
		const anchor = sorted[0];
		if (!anchor) {
			continue;
		}
		const anchorRules = (anchor.pageResult.rules ??= []);

		const [robotsFile, defaultSitemapFile, llmsFile] = await Promise.all([
			fetchBoundedFile(`${origin}/robots.txt`, MAX_TEXT_FILE_BYTES, targetValidationPolicy, {
				...(sharedCrawlerFileCache ? { sharedCache: sharedCrawlerFileCache } : {})
			}),
			fetchBoundedFile(`${origin}/sitemap.xml`, MAX_SITEMAP_BYTES, targetValidationPolicy, {
				allowGzipDecompress: true,
				...(sharedCrawlerFileCache ? { sharedCache: sharedCrawlerFileCache } : {})
			}),
			fetchBoundedFile(`${origin}/llms.txt`, MAX_TEXT_FILE_BYTES, targetValidationPolicy, {
				...(sharedCrawlerFileCache ? { sharedCache: sharedCrawlerFileCache } : {})
			})
		]);

		const parsedRobots = evaluateRobotsForOrigin({
			origin,
			isStaticMode,
			robotsFile,
			anchor,
			anchorRules,
			scannerName
		});

		recordCrawlAccess(originPages, parsedRobots, robotsFile, scannerName, isStaticMode);
		await evaluateSitemapsForOrigin({
			origin,
			isStaticMode,
			originPages,
			parsedRobots,
			defaultSitemapFile,
			anchor,
			anchorRules,
			scannerName,
			targetValidationPolicy,
			...(sharedCrawlerFileCache ? { sharedCrawlerFileCache } : {})
		});

		evaluateLlmsAndAiCrawlersForOrigin({
			origin,
			isStaticMode,
			originPages,
			parsedRobots,
			llmsFile,
			anchor,
			anchorRules,
			scannerName
		});

		await Promise.all([
			evaluateOriginCanonicalizationForOrigin({
				origin,
				isStaticMode,
				anchor,
				anchorRules,
				scannerName,
				targetValidationPolicy
			}),
			evaluateSerpSiteIconForOrigin({
				origin,
				isStaticMode,
				parsedRobots,
				anchor,
				anchorRules,
				scannerName,
				targetValidationPolicy
			}),
			evaluateLlmsTxtLinksAndCoverageForOrigin({
				origin,
				isStaticMode,
				originPages,
				parsedRobots,
				llmsFile,
				anchor,
				anchorRules,
				scannerName,
				targetValidationPolicy
			})
		]);
	}
}
