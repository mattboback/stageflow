import type { RuleEvaluation } from '@stageflow/contracts-report';
import { followValidatedRedirects } from '../../../core/redirect-guard';
import { BlockedTargetError, type TargetValidationPolicy } from '../../../core/target-validation';
import type { Provenance } from '../../../core/types';
import { SEO_FIXES } from '../fix-guidance';
import { htmlRemediation, normalizeUrlForComparison } from '../remediation';
import type { CrossPagePageContext } from './cross-page';
import { AI_CRAWLER_BOTS, isPageNoindex, parseBlockedAiCrawlersFromPage } from './indexing';

const CRAWLER_FILE_TIMEOUT_MS = 5_000;
const MAX_TEXT_FILE_BYTES = 512 * 1024;
const MAX_SITEMAP_BYTES = 5 * 1024 * 1024;
const USER_AGENT = 'Stageflow-SEO/1.0';

interface FetchedCrawlerFile {
	url: string;
	status: number | null;
	contentType: string;
	body: string;
	exceededLimit: boolean;
	error: string | null;
}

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
			lastWasUserAgent = false;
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
	const escaped = rawCore.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
	const regex = new RegExp(`^${escaped}${anchoredEnd ? '$' : ''}`);
	return regex.test(pathAndQuery);
}

export function isPathAllowedByRobots(
	pathAndQuery: string,
	botName: string,
	groups: ParsedRobotsGroup[]
): boolean {
	const lowerBot = botName.toLowerCase();
	const specificGroups = groups.filter((g) => g.agents.includes(lowerBot));
	const applicableGroups =
		specificGroups.length > 0 ? specificGroups : groups.filter((g) => g.agents.includes('*'));

	if (applicableGroups.length === 0) {
		return true;
	}

	let bestMatch: { length: number; allow: boolean } | null = null;
	for (const group of applicableGroups) {
		for (const rule of group.rules) {
			if (!rule.pattern) {
				continue;
			}
			if (matchesRobotsPattern(pathAndQuery, rule.pattern)) {
				const len = rule.pattern.length;
				if (!bestMatch || len > bestMatch.length || (len === bestMatch.length && rule.allow)) {
					bestMatch = { length: len, allow: rule.allow };
				}
			}
		}
	}

	return bestMatch ? bestMatch.allow : true;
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

function decodeXmlEntities(value: string): string {
	return value
		.replaceAll('&amp;', '&')
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>')
		.replaceAll('&quot;', '"')
		.replaceAll('&apos;', "'");
}

function collectUrlsetEntries(withoutComments: string, errors: string[]): string[] {
	const urls: string[] = [];
	const urlBlockRegex = /<(?:\w+:)?url\b[^>]*>([\s\S]*?)<\/(?:\w+:)?url>/g;
	let blockMatch: RegExpExecArray | null;
	while ((blockMatch = urlBlockRegex.exec(withoutComments)) !== null) {
		const block = blockMatch[1] ?? '';
		const locMatch = /<(?:\w+:)?loc\b[^>]*>([\s\S]*?)<\/(?:\w+:)?loc>/.exec(block);
		const rawLoc = locMatch?.[1] ? decodeXmlEntities(locMatch[1].trim()) : '';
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
		const rawLastmod = lastmodMatch?.[1]?.trim() ?? '';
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
		const rawLoc = locMatch?.[1] ? decodeXmlEntities(locMatch[1].trim()) : '';
		if (!rawLoc || !/^https?:\/\//i.test(rawLoc)) {
			errors.push(`invalid <sitemap><loc> "${rawLoc.slice(0, 80)}"`);
		} else {
			childSitemaps.push(rawLoc);
		}
		const lastmodMatch = /<(?:\w+:)?lastmod\b[^>]*>([\s\S]*?)<\/(?:\w+:)?lastmod>/.exec(block);
		const rawLastmod = lastmodMatch?.[1]?.trim() ?? '';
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
	targetValidationPolicy: TargetValidationPolicy
): Promise<FetchedCrawlerFile> {
	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort();
	}, CRAWLER_FILE_TIMEOUT_MS);

	try {
		const { response, finalURL } = await followValidatedRedirects<Response>(
			url,
			targetValidationPolicy,
			async (hopUrl) => {
				const resp = await fetch(hopUrl, {
					method: 'GET',
					redirect: 'manual',
					signal: controller.signal,
					headers: { 'User-Agent': USER_AGENT }
				});
				return {
					response: resp,
					status: resp.status,
					location: resp.headers.get('location')
				};
			}
		);

		const contentType = response.headers.get('content-type') ?? '';
		const reader = response.body?.getReader();
		if (!reader) {
			const fallbackText =
				typeof response.text === 'function' ? await response.text().catch(() => '') : '';
			const byteLen = Buffer.byteLength(fallbackText, 'utf8');
			return {
				url: finalURL,
				status: response.status,
				contentType,
				body: byteLen > maxBytes ? fallbackText.slice(0, maxBytes) : fallbackText,
				exceededLimit: byteLen > maxBytes,
				error: null
			};
		}

		const chunks: Uint8Array[] = [];
		let total = 0;
		let exceededLimit = false;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) {
					break;
				}
				if (total + value.byteLength > maxBytes) {
					exceededLimit = true;
					await reader.cancel().catch(() => undefined);
					break;
				}
				chunks.push(value);
				total += value.byteLength;
			}
		} finally {
			reader.releaseLock();
		}

		return {
			url: finalURL,
			status: response.status,
			contentType,
			body: Buffer.concat(chunks).toString('utf8'),
			exceededLimit,
			error: null
		};
	} catch (err) {
		if (err instanceof BlockedTargetError) {
			return {
				url,
				status: null,
				contentType: '',
				body: '',
				exceededLimit: false,
				error: err.message
			};
		}
		return {
			url,
			status: null,
			contentType: '',
			body: '',
			exceededLimit: false,
			error: err instanceof Error ? err.message : String(err)
		};
	} finally {
		clearTimeout(timer);
	}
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
	if (blocksWildcard || blocksGooglebot) {
		upsertRuleOutcome(anchorRules, robotsBlocksIndexingRule, 'fail');
		anchor.pageResult.issues.push({
			id: robotsBlocksIndexingRule,
			scanner: scannerName,
			severity: 'serious',
			category: 'crawler-files',
			scope: 'origin',
			title: 'robots.txt Blocks Search Crawling (Disallow: /)',
			description: `${origin}/robots.txt disallows crawling "/" for ${blocksGooglebot && !blocksWildcard ? 'Googlebot' : 'all search engines (*)'}.`,
			helpUrl: 'https://developers.google.com/search/docs/crawling-indexing/robots/intro',
			...(SEO_FIXES['robots-blocks-indexing']
				? { howToFix: SEO_FIXES['robots-blocks-indexing'] }
				: {}),
			remediation: htmlRemediation({
				summary:
					SEO_FIXES['robots-blocks-indexing'] ?? 'Allow search engine crawlers in /robots.txt.',
				language: 'text',
				beforeCode: 'User-agent: *\nDisallow: /',
				afterCode: 'User-agent: *\nAllow: /'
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
	targetValidationPolicy: TargetValidationPolicy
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
				parsedSm.childSitemaps
					.slice(0, 3)
					.map((u) => fetchBoundedFile(u, MAX_SITEMAP_BYTES, targetValidationPolicy))
			);
			for (const child of children) {
				if (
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
		targetValidationPolicy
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
							: fetchBoundedFile(smUrl, MAX_SITEMAP_BYTES, targetValidationPolicy)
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
		targetValidationPolicy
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
		hasCompleteUrlset && process.env.SCAN_PURPOSE !== 'verification'
			? findMissingIndexableCanonicalPages(originPages, sitemapNormSet, parsedRobots)
			: [];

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

export async function evaluateOriginCrawlerFiles(params: {
	provenance: Provenance;
	pages: CrossPagePageContext[];
	scannerName: string;
	targetValidationPolicy: TargetValidationPolicy;
}): Promise<void> {
	const { provenance, pages, scannerName, targetValidationPolicy } = params;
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
			fetchBoundedFile(`${origin}/robots.txt`, MAX_TEXT_FILE_BYTES, targetValidationPolicy),
			fetchBoundedFile(`${origin}/sitemap.xml`, MAX_SITEMAP_BYTES, targetValidationPolicy),
			fetchBoundedFile(`${origin}/llms.txt`, MAX_TEXT_FILE_BYTES, targetValidationPolicy)
		]);

		const parsedRobots = evaluateRobotsForOrigin({
			origin,
			isStaticMode,
			robotsFile,
			anchor,
			anchorRules,
			scannerName
		});

		await evaluateSitemapsForOrigin({
			origin,
			isStaticMode,
			originPages,
			parsedRobots,
			defaultSitemapFile,
			anchor,
			anchorRules,
			scannerName,
			targetValidationPolicy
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
	}
}
