import type {
	IssueDetail,
	IssueOccurrence,
	IssueRemediation,
	RemediationSnippet
} from '../types/unified-report';
import { suggestAccessibleColors } from '../utils/contrast';

import { getContrastData, targetContrastRatio } from './contrast-verify';

/** One block of an axe failure summary: every check must pass, or any one of them. */
export interface FailureCheckGroup {
	mode: 'all' | 'any';
	checks: string[];
}

const FAILURE_GROUP_HEADER = /^fix (all|any) of the following:?\s*(.*)$/i;

/*
 * axe failure summaries arrive as machine output: a "Fix all of the following:"
 * or "Fix any of the following:" header, then one failed check per line, and
 * sometimes both blocks in one summary. Returns the blocks, or null when the
 * text does not have that shape (curated howToFix prose from other scanners).
 */
export function parseFailureSummary(
	summary: string | null | undefined
): FailureCheckGroup[] | null {
	if (!summary) return null;
	const groups: FailureCheckGroup[] = [];
	for (const raw of summary.split(/\n/)) {
		const line = raw.trim();
		if (!line) continue;
		const header = FAILURE_GROUP_HEADER.exec(line);
		if (header) {
			const mode = header[1]?.toLowerCase() === 'all' ? 'all' : 'any';
			const inline = header[2]?.trim();
			groups.push({ mode, checks: inline ? [inline] : [] });
			continue;
		}
		const current = groups[groups.length - 1];
		if (!current) return null;
		current.checks.push(line);
	}
	const nonEmpty = groups.filter((group) => group.checks.length > 0);
	return nonEmpty.length > 0 ? nonEmpty : null;
}

export function asSentence(line: string): string {
	return /[.!?]$/.test(line) ? line : `${line}.`;
}

/*
 * The lead-in for one block. An "any" block with a single check is just as
 * required as an "all" block, and "resolves it" only holds when the block
 * stands alone: link-name pairs a required check with a choice of four.
 */
export function failureGroupLabel(group: FailureCheckGroup, index: number, total: number): string {
	const first = index === 0;
	if (group.mode === 'any' && group.checks.length > 1) {
		if (total === 1) return 'Fixing any one of these resolves it:';
		return first ? 'One of these needs fixing:' : 'And one of these:';
	}
	if (group.checks.length === 1) return first ? 'This needs fixing:' : 'And this:';
	return first ? 'All of these need fixing:' : 'And all of these:';
}

/*
 * The same summary as plain sentences, for places that only have room for
 * text. Falls back to the raw text when the shape is unfamiliar.
 */
export function humanizeFailureSummary(summary: string | null | undefined): string | null {
	if (!summary) return null;
	const groups = parseFailureSummary(summary);
	if (!groups) {
		const text = summary
			.split(/\n+/)
			.map((line) => line.trim())
			.filter(Boolean);
		return text.length > 0 ? text.map(asSentence).join(' ') : null;
	}
	const only = groups.length === 1 ? groups[0] : undefined;
	if (only?.checks.length === 1) return asSentence(only.checks[0] ?? '');
	return groups
		.map(
			(group, index) =>
				`${failureGroupLabel(group, index, groups.length)} ${group.checks.map(asSentence).join(' ')}`
		)
		.join(' ');
}

/*
 * Rule-specific guidance first, then the scanner's own howToFix. Rule ids are
 * matched exactly: once this text wins over howToFix, a loose match such as
 * includes('label') would hand form-field-multiple-labels the wrong advice.
 */
export function generateContextualFix(
	issue: IssueDetail,
	occurrence: IssueOccurrence | null
): string | null {
	const ruleId = (issue.ruleId ?? '').toLowerCase();
	const html = occurrence?.html?.trim() ?? '';

	if (ruleId === 'image-alt') {
		const src = parseFirstElement(html)?.attr('src');
		if (src) {
			return `Add a descriptive alt attribute to the <img src="${truncate(src, 80)}"> element. If the image is decorative, set alt="" so assistive tech can skip it.`;
		}
		return 'Add a descriptive alt attribute to this image, or set alt="" if the image is decorative.';
	}

	if (ruleId === 'label' || ruleId === 'select-name') {
		const field = parseFirstElement(html);
		const id = field?.attr('id');
		const name = field?.attr('name');
		const tag = field?.tag;
		if (id) {
			return `Associate this ${tag ?? 'input'} with a <label for="${id}">…</label>, or wrap it in a <label> element. An aria-label is acceptable when a visible label is undesirable.`;
		}
		if (name) {
			return `This ${tag ?? 'input'} (name="${name}") needs an associated <label>. Add a matching id and reference it with <label for="…">, or wrap the field in a <label>.`;
		}
		return 'Add a <label> that references this field by id, wrap the field in a <label>, or apply an aria-label.';
	}

	if (ruleId.includes('color-contrast') || ruleId === 'contrast') {
		const data = getContrastData(issue);
		if (data?.contrastRatio && data?.expectedContrastRatio) {
			const fg = data.fgColor ? ` (foreground ${data.fgColor})` : '';
			const bg = data.bgColor ? ` against ${data.bgColor}` : '';
			return `Current contrast ratio is ${data.contrastRatio}:1${fg}${bg}. Adjust foreground or background to reach at least ${targetContrastRatio(data)}:1.`;
		}
		return 'Adjust foreground or background colors to meet WCAG contrast minimums (4.5:1 for normal text, 3:1 for large text).';
	}

	if (ruleId === 'document-title') {
		return 'Add a non-empty <title> element to the document <head>. It should concisely describe the page.';
	}

	if (ruleId === 'heading-order') {
		const tag = parseFirstElement(html)?.tag;
		if (tag && /^h[1-6]$/.test(tag)) {
			return `This <${tag}> skips a level in the heading hierarchy. Use the next sequential level (or restructure surrounding headings) so the outline stays well-formed.`;
		}
		return 'Use heading levels (h1–h6) sequentially without skipping levels so screen readers can navigate the document outline.';
	}

	if (ruleId === 'link-name') {
		const link = parseFirstElement(html);
		const href = link?.attr('href');
		const tag = link?.tag ?? 'link';
		if (href) {
			return `The <${tag} href="${truncate(href, 60)}"> has no accessible name. Add visible text content, an aria-label, or aria-labelledby so assistive tech can announce its purpose.`;
		}
		return 'Give this link an accessible name via visible text content, aria-label, or aria-labelledby.';
	}

	if (ruleId === 'button-name') {
		return 'Provide an accessible name for this button: add text content, an aria-label, or aria-labelledby.';
	}

	if (ruleId === 'html-has-lang' || ruleId === 'html-lang-valid') {
		return 'Set a valid lang attribute on the root <html> element (e.g., lang="en") so assistive tech can use correct pronunciation rules.';
	}

	if (ruleId === 'meta-viewport' || ruleId === 'meta-viewport-large') {
		return 'Remove user-scalable=no from the viewport meta tag and avoid maximum-scale values below 5 so users can zoom.';
	}

	return issue.howToFix?.trim() || null;
}

interface OpeningTag {
	tag: string;
	attr: (name: string) => string | null;
}

const OPENING_TAG =
	/^\s*<([a-z][\w-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/i;
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/*
 * The first element's tag and attributes, read from its opening tag. Not
 * DOMParser: this also runs while /demo is prerendered, where there is none,
 * and guidance that differed between the two broke hydration. Values are
 * decoded when read, so an attribute no rule asks for is never touched.
 */
function parseFirstElement(html: string): OpeningTag | null {
	const open = OPENING_TAG.exec(html);
	if (!open?.[1]) return null;
	const attributes = new Map<string, string>();
	for (const match of (open[2] ?? '').matchAll(ATTRIBUTE)) {
		const name = match[1]?.toLowerCase();
		if (name && !attributes.has(name)) {
			attributes.set(name, match[2] ?? match[3] ?? match[4] ?? '');
		}
	}
	return {
		tag: open[1].toLowerCase(),
		attr: (name) => {
			const raw = attributes.get(name);
			return raw === undefined ? null : decodeEntities(raw);
		}
	};
}

function decodeEntities(value: string): string {
	return value.replace(
		/&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/gi,
		(entity, decimal?: string, hex?: string, named?: string) => {
			if (decimal) return fromCharacterReference(Number(decimal));
			if (hex) return fromCharacterReference(parseInt(hex, 16));
			return NAMED_ENTITIES[named?.toLowerCase() ?? ''] ?? entity;
		}
	);
}

/*
 * What a browser makes of a numeric reference. The markup is the scanned
 * site's, so &#99999999; or &#xD800; can arrive, and String.fromCodePoint
 * throws on both; the browser shows U+FFFD.
 */
function fromCharacterReference(codePoint: number): string {
	const valid =
		Number.isInteger(codePoint) &&
		codePoint > 0 &&
		codePoint <= 0x10ffff &&
		(codePoint < 0xd800 || codePoint > 0xdfff);
	return valid ? String.fromCodePoint(codePoint) : '\uFFFD';
}

function truncate(value: string, max: number): string {
	if (value.length <= max) return value;
	return `${value.slice(0, max - 1)}…`;
}

const SECURITY_HEADER_DEFAULTS: Record<string, { header: string; value: string; summary: string }> =
	{
		'content-security-policy': {
			header: 'Content-Security-Policy',
			value: "default-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
			summary: 'Send a strict baseline Content-Security-Policy response header.'
		},
		'strict-transport-security': {
			header: 'Strict-Transport-Security',
			value: 'max-age=31536000; includeSubDomains',
			summary: 'Enforce HTTPS connections with Strict-Transport-Security.'
		},
		'x-frame-options': {
			header: 'X-Frame-Options',
			value: 'SAMEORIGIN',
			summary: 'Prevent clickjacking by restricting iframe embedding.'
		},
		'x-content-type-options': {
			header: 'X-Content-Type-Options',
			value: 'nosniff',
			summary: 'Disable MIME-type sniffing on responses.'
		},
		'referrer-policy': {
			header: 'Referrer-Policy',
			value: 'strict-origin-when-cross-origin',
			summary: 'Control cross-origin referrer leakage.'
		},
		'permissions-policy': {
			header: 'Permissions-Policy',
			value: 'camera=(), microphone=(), geolocation=()',
			summary: 'Disable unused sensitive browser APIs.'
		}
	};

function buildServerHeaderSnippets(header: string, value: string): RemediationSnippet[] {
	const escaped = value.replace(/"/g, '\\"');
	return [
		{
			label: 'Nginx',
			language: 'nginx',
			code: `add_header ${header} "${escaped}" always;`
		},
		{
			label: 'Caddy',
			language: 'caddyfile',
			code: `header ${header} "${escaped}"`
		},
		{
			label: 'Cloudflare',
			language: 'text',
			code: `/*\n  ${header}: ${value}`
		},
		{
			label: 'Next.js',
			language: 'javascript',
			code: `// next.config.js -> headers()\n{\n  key: '${header}',\n  value: "${escaped}"\n}`
		}
	];
}

function injectAttributeInOpeningTag(html: string, attrName: string, attrValue: string): string {
	const match = /^\s*<([a-z][\w-]*)([^>]*?)(\/?)>/i.exec(html);
	if (!match?.[1]) return html;
	const [, tag, rest = '', selfClose = ''] = match;
	const tail = html.slice(match[0].length);
	return `<${tag}${rest} ${attrName}="${attrValue}"${selfClose}>${tail}`;
}

/**
 * Returns `issue.remediation` when populated (`v2.3.0+`), or synthesizes
 * Before/After HTML/CSS snippets and tabbed server config snippets for
 * backward compatibility with `v2.2.0` reports.
 */
export function resolveIssueRemediation(
	issue: IssueDetail,
	occurrence: IssueOccurrence | null
): IssueRemediation | null {
	if (
		issue.remediation &&
		(issue.remediation.beforeCode ||
			issue.remediation.afterCode ||
			(issue.remediation.snippets?.length ?? 0) > 0)
	) {
		return issue.remediation;
	}

	const ruleId = (issue.ruleId ?? '').toLowerCase();
	const html = occurrence?.html?.trim() ?? '';

	if (issue.scanner === 'security-headers') {
		const rawHeader =
			typeof issue.scannerData?.headerName === 'string'
				? issue.scannerData.headerName.toLowerCase()
				: ruleId.replace(/^security-headers-(?:missing|invalid)-/, '');
		const preset = SECURITY_HEADER_DEFAULTS[rawHeader];
		if (preset) {
			return {
				summary: preset.summary,
				snippets: buildServerHeaderSnippets(preset.header, preset.value)
			};
		}
		if (ruleId.includes('insecure-cookies')) {
			return {
				summary: 'Mark session cookies Secure, HttpOnly, and SameSite.',
				beforeCode: 'Set-Cookie: session=abc123; Path=/',
				afterCode: 'Set-Cookie: session=abc123; Path=/; Secure; HttpOnly; SameSite=Lax',
				language: 'http'
			};
		}
	}

	if (ruleId.includes('color-contrast') || ruleId === 'contrast') {
		const data = getContrastData(issue);
		const target = targetContrastRatio(data);
		if (data?.fgColor && data.bgColor) {
			const suggested = suggestAccessibleColors(data.fgColor, data.bgColor, target);
			const nextHex = suggested?.target?.hex ?? suggested?.aa?.hex;
			if (nextHex && nextHex.toLowerCase() !== data.fgColor.toLowerCase()) {
				const sel = occurrence?.selector?.trim() || '.element';
				return {
					summary: `Update foreground color to meet ${target}:1 against ${data.bgColor}.`,
					beforeCode: `${sel} {\n  color: ${data.fgColor};\n  background-color: ${data.bgColor};\n}`,
					afterCode: `${sel} {\n  color: ${nextHex};\n  background-color: ${data.bgColor};\n}`,
					language: 'css'
				};
			}
		}
	}

	if (ruleId === 'button-name') {
		const before =
			html || '<button type="button" class="icon-button"><svg aria-hidden="true">…</svg></button>';
		const after = html
			? injectAttributeInOpeningTag(
					before.endsWith('</button>') ? before : `${before}…</button>`,
					'aria-label',
					'Describe button action'
				)
			: '<button type="button" class="icon-button" aria-label="Describe button action"><svg aria-hidden="true">…</svg></button>';
		return {
			summary: 'Add an accessible name via visible text or aria-label.',
			beforeCode: before,
			afterCode: after,
			language: 'html'
		};
	}

	if (ruleId === 'label' || ruleId === 'select-name') {
		const field = parseFirstElement(html);
		const tag = field?.tag ?? (ruleId === 'select-name' ? 'select' : 'input');
		const id = field?.attr('id') ?? 'field-id';
		const before = html || `<${tag} id="${id}" name="${id}">`;
		const withId = field?.attr('id') ? before : injectAttributeInOpeningTag(before, 'id', id);
		return {
			summary: `Associate the <${tag}> control with an explicit <label for="${id}">.`,
			beforeCode: before,
			afterCode: `<label for="${id}">Field label</label>\n${withId}`,
			language: 'html'
		};
	}

	if (ruleId === 'image-alt' || ruleId === 'seo-images-missing-alt') {
		const before = html || '<img src="/hero.jpg">';
		return {
			summary: 'Provide descriptive alt text (or alt="" when purely decorative).',
			beforeCode: before,
			afterCode: injectAttributeInOpeningTag(before, 'alt', 'Concise description of the image'),
			language: 'html'
		};
	}

	if (ruleId === 'link-name') {
		const before = html || '<a href="/pricing"><svg aria-hidden="true">…</svg></a>';
		return {
			summary: 'Add visible link text or an aria-label describing the destination.',
			beforeCode: before,
			afterCode: injectAttributeInOpeningTag(before, 'aria-label', 'View pricing plans'),
			language: 'html'
		};
	}

	if (
		ruleId === 'html-has-lang' ||
		ruleId === 'html-lang-valid' ||
		ruleId === 'seo-missing-language'
	) {
		return {
			summary: 'Declare the primary document language on the root <html> element.',
			beforeCode: html || '<html>',
			afterCode: '<html lang="en">',
			language: 'html'
		};
	}

	if (ruleId === 'document-title' || ruleId === 'seo-missing-title') {
		return {
			summary: 'Include a descriptive, unique <title> inside <head>.',
			beforeCode: '<head>\n  <meta charset="utf-8">\n</head>',
			afterCode:
				'<head>\n  <meta charset="utf-8">\n  <title>Page Topic | Site Name</title>\n</head>',
			language: 'html'
		};
	}

	if (ruleId === 'seo-missing-description' || ruleId === 'meta-description') {
		return {
			summary: 'Add a concise <meta name="description"> summarizing the page.',
			beforeCode: '<head>\n  <title>Page Title</title>\n</head>',
			afterCode:
				'<head>\n  <title>Page Title</title>\n  <meta name="description" content="Concise 120–160 character summary of what visitors will find on this page.">\n</head>',
			language: 'html'
		};
	}

	if (ruleId === 'seo-missing-canonical' || ruleId === 'canonical') {
		const url = issue.pageUrl || 'https://example.com/page';
		return {
			summary: 'Specify the preferred canonical URL in <head>.',
			beforeCode: '<head>\n  <title>Page Title</title>\n</head>',
			afterCode: `<head>\n  <title>Page Title</title>\n  <link rel="canonical" href="${url}">\n</head>`,
			language: 'html'
		};
	}

	if (ruleId === 'seo-missing-og-tags') {
		const url = issue.pageUrl || 'https://example.com/';
		return {
			summary: 'Add Open Graph tags so shared links render rich social cards.',
			afterCode: `<meta property="og:title" content="Page Title">\n<meta property="og:description" content="Concise summary for social previews.">\n<meta property="og:image" content="https://example.com/social-card.png">\n<meta property="og:url" content="${url}">`,
			language: 'html'
		};
	}

	if (ruleId === 'seo-missing-h1') {
		return {
			summary: 'Provide a single visible <h1> for the primary page topic.',
			afterCode: '<main>\n  <h1>Primary topic of this page</h1>\n</main>',
			language: 'html'
		};
	}

	return null;
}

/**
 * Formats an issue into a clean GitHub/Linear-ready Markdown bug report.
 */
export function formatIssueMarkdown(issue: IssueDetail, pageUrlOverride?: string | null): string {
	const occ = issue.occurrences?.[0] ?? null;
	const fix = generateContextualFix(issue, occ);
	const remediation = resolveIssueRemediation(issue, occ);
	const lines: string[] = [
		`## [${issue.severity.toUpperCase()}] ${issue.title}`,
		'',
		`- **Rule:** \`${issue.ruleId}\` (${issue.scanner})`,
		`- **Page:** ${pageUrlOverride || issue.pageUrl || issue.pageId}`
	];
	if (occ?.selector) {
		lines.push(`- **Selector:** \`${occ.selector}\``);
	}
	if (issue.wcagTags && issue.wcagTags.length > 0) {
		lines.push(`- **Standard:** ${issue.wcagTags.join(', ')}`);
	}
	lines.push('', '### Description', '', issue.description);

	const htmlSnippet = occ?.html?.trim() || occ?.contextHtml?.trim();
	if (htmlSnippet) {
		lines.push('', '### Evidence', '', '```html', htmlSnippet, '```');
	}

	if (fix) {
		lines.push('', '### Recommended Fix', '', fix);
	}
	const codeSnippet = remediation?.afterCode ?? remediation?.snippets?.[0]?.code;
	const codeLang = remediation?.language ?? remediation?.snippets?.[0]?.language ?? '';
	if (codeSnippet) {
		lines.push('', `\`\`\`${codeLang}`, codeSnippet, '```');
	}
	if (issue.helpUrl) {
		lines.push('', `[Rule documentation](${issue.helpUrl})`);
	}
	return lines.join('\n');
}
