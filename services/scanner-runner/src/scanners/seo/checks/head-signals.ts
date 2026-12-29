const NAMED_HTML_ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'"
};

export function decodeHtmlEntities(value: string): string {
	if (!value.includes('&')) {
		return value;
	}
	return value.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g, (match, dec, hex, named) => {
		if (typeof named === 'string') {
			return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? match;
		}
		const codePoint =
			typeof dec === 'string'
				? Number.parseInt(dec, 10)
				: typeof hex === 'string'
					? Number.parseInt(hex, 16)
					: Number.NaN;
		if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
			return match;
		}
		try {
			return String.fromCodePoint(codePoint);
		} catch {
			return match;
		}
	});
}

interface ParsedLinkHeaderEntries {
	canonicals: string[];
	hreflangs: { hreflang: string; href: string }[];
}

export function parseLinkHeaderEntries(
	linkHeader: string | null | undefined
): ParsedLinkHeaderEntries {
	const canonicals: string[] = [];
	const hreflangs: { hreflang: string; href: string }[] = [];
	if (!linkHeader) {
		return { canonicals, hreflangs };
	}

	for (const entry of linkHeader.split(/[,\n](?=\s*<)/)) {
		const urlMatch = /<([^>]+)>/.exec(entry);
		if (!urlMatch?.[1]) {
			continue;
		}
		const href = urlMatch[1].trim();
		if (!href) {
			continue;
		}
		const paramsPart = entry.slice(urlMatch.index + urlMatch[0].length);
		const relMatch = /;\s*rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;]+))/i.exec(paramsPart);
		const rels = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? '')
			.toLowerCase()
			.split(/\s+/)
			.filter(Boolean);

		if (rels.includes('canonical')) {
			canonicals.push(href);
		}

		if (rels.includes('alternate')) {
			const hreflangMatch = /;\s*hreflang\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;]+))/i.exec(
				paramsPart
			);
			const hreflang = (
				hreflangMatch?.[1] ??
				hreflangMatch?.[2] ??
				hreflangMatch?.[3] ??
				''
			).trim();
			if (hreflang) {
				hreflangs.push({ hreflang, href });
			}
		}
	}

	return { canonicals, hreflangs };
}

export function extractLinkHeaderCanonical(linkHeader: string | null | undefined): string | null {
	return parseLinkHeaderEntries(linkHeader).canonicals[0] ?? null;
}

const RAWTEXT_AND_SKIPPED_TAGS = new Set([
	'script',
	'style',
	'noscript',
	'template',
	'textarea',
	'title'
]);

function isAsciiWhitespace(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isTagNameChar(code: number): boolean {
	return (
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		(code >= 48 && code <= 57) ||
		code === 45 ||
		code === 58
	);
}

function skipToTagEnd(html: string, start: number): number {
	const len = html.length;
	let i = start;
	let quote = 0;
	while (i < len) {
		const code = html.charCodeAt(i);
		if (quote !== 0) {
			if (code === quote) {
				quote = 0;
			}
		} else if (code === 34 || code === 39) {
			quote = code;
		} else if (code === 62) {
			return i + 1;
		}
		i += 1;
	}
	return len;
}

function parseTagAttributes(
	html: string,
	start: number
): { attrs: Map<string, string>; nextIndex: number } {
	const len = html.length;
	const attrs = new Map<string, string>();
	let i = start;

	while (i < len) {
		while (i < len && (isAsciiWhitespace(html.charCodeAt(i)) || html.charCodeAt(i) === 47)) {
			i += 1;
		}
		if (i >= len || html.charCodeAt(i) === 62) {
			return { attrs, nextIndex: Math.min(i + 1, len) };
		}

		const nameStart = i;
		while (i < len) {
			const c = html.charCodeAt(i);
			if (isAsciiWhitespace(c) || c === 61 || c === 62 || c === 47) {
				break;
			}
			i += 1;
		}
		const name = html.slice(nameStart, i).toLowerCase();

		while (i < len && isAsciiWhitespace(html.charCodeAt(i))) {
			i += 1;
		}

		let value = '';
		if (i < len && html.charCodeAt(i) === 61) {
			i += 1;
			while (i < len && isAsciiWhitespace(html.charCodeAt(i))) {
				i += 1;
			}
			if (i < len) {
				const q = html.charCodeAt(i);
				if (q === 34 || q === 39) {
					i += 1;
					const valStart = i;
					const closeIdx = html.indexOf(q === 34 ? '"' : "'", i);
					if (closeIdx === -1) {
						value = html.slice(valStart);
						i = len;
					} else {
						value = html.slice(valStart, closeIdx);
						i = closeIdx + 1;
					}
				} else {
					const valStart = i;
					while (i < len && !isAsciiWhitespace(html.charCodeAt(i)) && html.charCodeAt(i) !== 62) {
						i += 1;
					}
					value = html.slice(valStart, i);
				}
			}
		}

		if (name && !attrs.has(name)) {
			attrs.set(name, value);
		}
	}

	return { attrs, nextIndex: len };
}

function skipSkippedElement(
	html: string,
	lowerHtml: string,
	tagName: string,
	afterOpen: number
): number {
	const closeNeedle = `</${tagName}`;
	let searchPos = afterOpen;
	while (searchPos < html.length) {
		const idx = lowerHtml.indexOf(closeNeedle, searchPos);
		if (idx === -1) {
			return html.length;
		}
		const afterName = idx + closeNeedle.length;
		if (afterName >= html.length) {
			return html.length;
		}
		const boundary = html.charCodeAt(afterName);
		if (boundary === 62 || isAsciiWhitespace(boundary) || boundary === 47) {
			const endGt = html.indexOf('>', afterName);
			return endGt === -1 ? html.length : endGt + 1;
		}
		searchPos = afterName;
	}
	return html.length;
}

function extractCanonicalFromAttrs(attrs: Map<string, string>): string | null {
	const relRaw = attrs.get('rel');
	const hrefRaw = attrs.get('href');
	if (!relRaw || !hrefRaw) {
		return null;
	}
	const relTokens = decodeHtmlEntities(relRaw).toLowerCase().split(/\s+/).filter(Boolean);
	if (!relTokens.includes('canonical')) {
		return null;
	}
	const decodedHref = decodeHtmlEntities(hrefRaw).trim();
	return decodedHref || null;
}

function hasGoogleNoindexMetaAttrs(attrs: Map<string, string>): boolean {
	const nameAttr = attrs.get('name');
	const contentAttr = attrs.get('content');
	if (!nameAttr || !contentAttr) {
		return false;
	}
	const botName = decodeHtmlEntities(nameAttr).trim().toLowerCase();
	if (botName !== 'robots' && botName !== 'googlebot') {
		return false;
	}
	const tokens = decodeHtmlEntities(contentAttr)
		.toLowerCase()
		.split(/[,\s;]+/)
		.filter(Boolean);
	return tokens.includes('noindex') || tokens.includes('none');
}

export function parseHtmlHeadSignals(html: string): {
	canonicalHref: string | null;
	hasNoindexMeta: boolean;
} {
	let canonicalHref: string | null = null;
	let hasNoindexMeta = false;
	const len = html.length;
	const lowerHtml = html.toLowerCase();
	let i = 0;

	while (i < len) {
		const lt = html.indexOf('<', i);
		if (lt === -1 || lt + 1 >= len) {
			break;
		}
		i = lt;

		if (html.startsWith('<!--', i)) {
			const endComment = html.indexOf('-->', i + 4);
			if (endComment === -1) {
				break;
			}
			i = endComment + 3;
			continue;
		}

		const second = html.charCodeAt(i + 1);
		if (second === 33 || second === 63) {
			const endDecl = html.indexOf('>', i + 2);
			if (endDecl === -1) {
				break;
			}
			i = endDecl + 1;
			continue;
		}

		const isClosing = second === 47;
		let nameStart = i + (isClosing ? 2 : 1);
		while (nameStart < len && isAsciiWhitespace(html.charCodeAt(nameStart))) {
			nameStart += 1;
		}
		let nameEnd = nameStart;
		while (nameEnd < len && isTagNameChar(html.charCodeAt(nameEnd))) {
			nameEnd += 1;
		}
		if (nameEnd === nameStart) {
			i += 1;
			continue;
		}

		const tagName = lowerHtml.slice(nameStart, nameEnd);
		if (isClosing) {
			if (tagName === 'head') {
				break;
			}
			i = skipToTagEnd(html, nameEnd);
			continue;
		}

		if (tagName === 'body') {
			break;
		}

		if (RAWTEXT_AND_SKIPPED_TAGS.has(tagName)) {
			const afterOpen = skipToTagEnd(html, nameEnd);
			i = skipSkippedElement(html, lowerHtml, tagName, afterOpen);
			continue;
		}

		if (tagName === 'link' || tagName === 'meta') {
			const { attrs, nextIndex } = parseTagAttributes(html, nameEnd);
			i = nextIndex;

			if (tagName === 'link' && canonicalHref === null) {
				canonicalHref = extractCanonicalFromAttrs(attrs);
			} else if (tagName === 'meta' && !hasNoindexMeta) {
				hasNoindexMeta = hasGoogleNoindexMetaAttrs(attrs);
			}

			if (canonicalHref !== null && hasNoindexMeta) {
				break;
			}
			continue;
		}

		i = skipToTagEnd(html, nameEnd);
	}

	return {
		canonicalHref,
		hasNoindexMeta
	};
}
