import type { DeepParsedSitemap, SitemapImageEntry, SitemapUrlEntry } from './types';

function decodeXmlEntities(value: string): string {
	return value
		.replaceAll('&amp;', '&')
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>')
		.replaceAll('&quot;', '"')
		.replaceAll('&apos;', "'");
}

export function isValidSitemapIsoDate(raw: string): boolean {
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

function parseImageBlocksInUrlEntry(urlBlock: string, parentPageLoc: string): SitemapImageEntry[] {
	const images: SitemapImageEntry[] = [];
	const imgBlockRegex = /<(?:\w+:)?image\b[^>]*>([\s\S]*?)<\/(?:\w+:)?image>/gi;
	let imgMatch: RegExpExecArray | null;

	while ((imgMatch = imgBlockRegex.exec(urlBlock)) !== null) {
		const inner = imgMatch[1] ?? '';
		const locMatch = /<(?:\w+:)?loc\b[^>]*>([\s\S]*?)<\/(?:\w+:)?loc>/i.exec(inner);
		const rawLoc = locMatch?.[1] ? decodeXmlEntities(locMatch[1].trim()) : '';

		let validLoc: string | null = null;
		let invalidLoc: string | undefined;
		if (rawLoc) {
			if (/^https?:\/\//i.test(rawLoc)) {
				try {
					new URL(rawLoc);
					validLoc = rawLoc;
				} catch {
					invalidLoc = rawLoc;
				}
			} else {
				invalidLoc = rawLoc;
			}
		}

		const selfClosingTitle = /<(?:\w+:)?title\b[^>]*\/\s*>/i.test(inner);
		const titleMatch = /<(?:\w+:)?title\b[^>]*>([\s\S]*?)<\/(?:\w+:)?title>/i.exec(inner);
		const hasEmptyTitle =
			selfClosingTitle ||
			(titleMatch !== null && decodeXmlEntities(titleMatch[1] ?? '').trim() === '');

		const selfClosingCaption = /<(?:\w+:)?caption\b[^>]*\/\s*>/i.test(inner);
		const captionMatch = /<(?:\w+:)?caption\b[^>]*>([\s\S]*?)<\/(?:\w+:)?caption>/i.exec(inner);
		const hasEmptyCaption =
			selfClosingCaption ||
			(captionMatch !== null && decodeXmlEntities(captionMatch[1] ?? '').trim() === '');

		images.push({
			loc: validLoc,
			...(invalidLoc !== undefined ? { invalidLoc } : {}),
			hasEmptyTitle,
			hasEmptyCaption,
			parentPageLoc
		});
	}

	return images;
}

function parseUrlsetBlocks(
	withoutComments: string,
	errors: string[]
): {
	urlEntries: SitemapUrlEntry[];
	totalPriorityCount: number;
	totalChangefreqCount: number;
} {
	const urlEntries: SitemapUrlEntry[] = [];
	let totalPriorityCount = 0;
	let totalChangefreqCount = 0;

	const urlBlockRegex = /<(?:\w+:)?url\b[^>]*>([\s\S]*?)<\/(?:\w+:)?url>/gi;
	let blockMatch: RegExpExecArray | null;

	while ((blockMatch = urlBlockRegex.exec(withoutComments)) !== null) {
		const block = blockMatch[1] ?? '';
		const withoutImageSubblocks = block.replace(
			/<(?:\w+:)?image\b[^>]*>[\s\S]*?<\/(?:\w+:)?image>/gi,
			''
		);

		const locMatch = /<(?:\w+:)?loc\b[^>]*>([\s\S]*?)<\/(?:\w+:)?loc>/i.exec(withoutImageSubblocks);
		const rawLoc = locMatch?.[1] ? decodeXmlEntities(locMatch[1].trim()) : '';

		if (!rawLoc) {
			errors.push('<url> entry is missing <loc>');
			continue;
		}
		if (!/^https?:\/\//i.test(rawLoc)) {
			errors.push(`invalid non-HTTP <loc> "${rawLoc.slice(0, 80)}"`);
			continue;
		}
		try {
			new URL(rawLoc);
		} catch {
			errors.push(`malformed URL in <loc>: "${rawLoc.slice(0, 80)}"`);
			continue;
		}

		const lastmodMatch = /<(?:\w+:)?lastmod\b[^>]*>([\s\S]*?)<\/(?:\w+:)?lastmod>/i.exec(
			withoutImageSubblocks
		);
		const rawLastmod = lastmodMatch?.[1] ? decodeXmlEntities(lastmodMatch[1].trim()) : null;
		const lastmod = rawLastmod && rawLastmod.length > 0 ? rawLastmod : null;

		const priorityMatches = withoutImageSubblocks.match(
			/<(?:\w+:)?priority\b[^>]*>[\s\S]*?<\/(?:\w+:)?priority>|<(?:\w+:)?priority\b[^>]*\/\s*>/gi
		);
		const changefreqMatches = withoutImageSubblocks.match(
			/<(?:\w+:)?changefreq\b[^>]*>[\s\S]*?<\/(?:\w+:)?changefreq>|<(?:\w+:)?changefreq\b[^>]*\/\s*>/gi
		);
		const priorityCount = priorityMatches?.length ?? 0;
		const changefreqCount = changefreqMatches?.length ?? 0;

		totalPriorityCount += priorityCount;
		totalChangefreqCount += changefreqCount;

		const images = parseImageBlocksInUrlEntry(block, rawLoc);
		urlEntries.push({
			loc: rawLoc,
			lastmod,
			priorityCount,
			changefreqCount,
			images
		});
	}

	return {
		urlEntries,
		totalPriorityCount,
		totalChangefreqCount
	};
}

function parseSitemapIndexBlocks(withoutComments: string, errors: string[]): string[] {
	const childSitemaps: string[] = [];
	const smBlockRegex = /<(?:\w+:)?sitemap\b[^>]*>([\s\S]*?)<\/(?:\w+:)?sitemap>/gi;
	let blockMatch: RegExpExecArray | null;

	while ((blockMatch = smBlockRegex.exec(withoutComments)) !== null) {
		const block = blockMatch[1] ?? '';
		const locMatch = /<(?:\w+:)?loc\b[^>]*>([\s\S]*?)<\/(?:\w+:)?loc>/i.exec(block);
		const rawLoc = locMatch?.[1] ? decodeXmlEntities(locMatch[1].trim()) : '';
		if (!rawLoc || !/^https?:\/\//i.test(rawLoc)) {
			errors.push(`invalid <sitemap><loc> "${rawLoc.slice(0, 80)}"`);
			continue;
		}
		try {
			new URL(rawLoc);
			childSitemaps.push(rawLoc);
		} catch {
			errors.push(`malformed <sitemap><loc> "${rawLoc.slice(0, 80)}"`);
		}
	}

	return childSitemaps;
}

export function parseDeepSitemapXml(rawXml: string): DeepParsedSitemap {
	const xml = rawXml.replace(/^\uFEFF/, '').trim();
	if (!xml) {
		return {
			valid: false,
			kind: null,
			declaresImageNamespace: false,
			urlEntries: [],
			childSitemaps: [],
			totalPriorityCount: 0,
			totalChangefreqCount: 0,
			errors: ['empty sitemap XML body']
		};
	}

	const errors: string[] = [];
	const withoutComments = xml.replace(/<!--[\s\S]*?-->/g, '');
	const withoutCdata = withoutComments.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, 'cdata');
	const textSegments = withoutCdata.replace(/<[^>]*>/g, ' ');
	if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(textSegments)) {
		errors.push('malformed XML: unescaped "&" entity');
	}

	const withoutDecls = withoutCdata
		.replace(/<\?xml[\s\S]*?\?>/gi, '')
		.replace(/<\?[\s\S]*?\?>/g, '');

	if (/<!DOCTYPE/i.test(withoutDecls)) {
		errors.push('DOCTYPE declarations are not allowed in XML sitemaps');
	}

	const stack: string[] = [];
	let rootLocalName: string | null = null;
	let rootAttrs = '';
	const tagRegex = /<(\/?)([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>/g;
	let match: RegExpExecArray | null;

	while ((match = tagRegex.exec(withoutDecls)) !== null) {
		const isClosing = match[1] === '/';
		const fullName = match[2] ?? '';
		const attrs = match[3] ?? '';
		const isSelfClosing = match[4] === '/';
		const colonIdx = fullName.lastIndexOf(':');
		const localName = (colonIdx >= 0 ? fullName.slice(colonIdx + 1) : fullName).toLowerCase();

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
		errors.push(`malformed XML: unclosed tag <${stack[stack.length - 1] ?? 'unknown'}>`);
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

	const declaresImageNamespace = /schemas\/sitemap-image\/1\.1/i.test(rootAttrs);

	const parsedUrlset =
		rootLocalName === 'urlset'
			? parseUrlsetBlocks(withoutComments, errors)
			: { urlEntries: [], totalPriorityCount: 0, totalChangefreqCount: 0 };

	const childSitemaps =
		rootLocalName === 'sitemapindex' ? parseSitemapIndexBlocks(withoutComments, errors) : [];

	return {
		valid: errors.length === 0,
		kind: rootLocalName === 'urlset' || rootLocalName === 'sitemapindex' ? rootLocalName : null,
		declaresImageNamespace,
		urlEntries: parsedUrlset.urlEntries,
		childSitemaps,
		totalPriorityCount: parsedUrlset.totalPriorityCount,
		totalChangefreqCount: parsedUrlset.totalChangefreqCount,
		errors: [...new Set(errors)]
	};
}
