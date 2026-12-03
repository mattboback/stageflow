import type { Page } from 'playwright';

/**
 * Configuration for context snippet extraction.
 */
export interface ContextSnippetConfig {
	/** Maximum total characters for contextHtml (default: 2000) */
	maxContextChars: number;
	/** Maximum ancestor depth to include (default: 5) */
	maxAncestorDepth: number;
	/** Maximum siblings before/after to include (default: 1) */
	maxSiblings: number;
	/** Maximum characters per sibling element (default: 200) */
	maxSiblingChars: number;
}

export const DEFAULT_CONTEXT_CONFIG: ContextSnippetConfig = {
	maxContextChars: 2000,
	maxAncestorDepth: 5,
	maxSiblings: 1,
	maxSiblingChars: 200
};

/**
 * Result of context snippet extraction.
 */
export interface ContextSnippetResult {
	/** The element's outer HTML with surrounding context */
	contextHtml: string;
	/** Breadcrumb path of ancestors (e.g., "html > body > main > div.container") */
	ancestorPath: string;
}

/**
 * Extract DOM context snippets for multiple top-level CSS selectors in a single
 * `page.evaluate` roundtrip. Entries whose selectors cannot be resolved via
 * `document.querySelector` return `{ status: 'invalid' }` so callers can fall back
 * to `extractContextSnippet` (Playwright locator engine) only when needed.
 */
export async function extractContextSnippetsBatch(
	page: Page,
	selectors: string[],
	config: Partial<ContextSnippetConfig> = {}
): Promise<(ContextSnippetResult | undefined)[]> {
	if (selectors.length === 0) {
		return [];
	}

	const cfg: ContextSnippetConfig = { ...DEFAULT_CONTEXT_CONFIG, ...config };

	if (typeof page.evaluate !== 'function') {
		return Promise.all(selectors.map((selector) => extractContextSnippet(page, selector, cfg)));
	}

	try {
		const rawResults = await page.evaluate(
			({ selectorList, opts }) => {
				function describeElement(elem: Element): string {
					const tag = elem.tagName.toLowerCase();
					const id = elem.id ? `#${elem.id}` : '';
					const classes =
						elem.className && typeof elem.className === 'string'
							? elem.className
									.split(/\s+/)
									.filter(Boolean)
									.slice(0, 2)
									.map((c) => `.${c}`)
									.join('')
							: '';
					return `${tag}${id}${classes}`;
				}

				function buildAncestorPath(elem: Element, maxDepth: number): string {
					const parts: string[] = [];
					let current: Element | null = elem;
					let depth = 0;

					while (current && depth < maxDepth) {
						parts.unshift(describeElement(current));
						current = current.parentElement;
						depth++;
					}

					if (current && current !== document.documentElement) {
						parts.unshift('...');
					}

					return parts.join(' > ');
				}

				function truncateHtml(html: string, maxLen: number): string {
					if (html.length <= maxLen) {
						return html;
					}
					const truncated = html.slice(0, maxLen - 3);
					const lastOpenBracket = truncated.lastIndexOf('<');
					const lastCloseBracket = truncated.lastIndexOf('>');
					if (lastOpenBracket > lastCloseBracket) {
						return truncated.slice(0, lastOpenBracket) + '...';
					}
					return truncated + '...';
				}

				function buildContextHtml(
					elem: Element,
					maxSiblings: number,
					maxSiblingChars: number,
					maxTotal: number
				): string {
					const parent = elem.parentElement;
					if (!parent) {
						return truncateHtml(elem.outerHTML, maxTotal);
					}

					const siblings = Array.from(parent.children);
					const elemIndex = siblings.indexOf(elem);

					const startIdx = Math.max(0, elemIndex - maxSiblings);
					const endIdx = Math.min(siblings.length - 1, elemIndex + maxSiblings);

					const pieces: string[] = [];
					let totalLen = 0;

					const parentTag = parent.tagName.toLowerCase();
					const parentId = parent.id ? ` id="${parent.id}"` : '';
					const parentClass =
						parent.className && typeof parent.className === 'string'
							? ` class="${parent.className.split(/\s+/).slice(0, 3).join(' ')}"`
							: '';
					const openTag = `<${parentTag}${parentId}${parentClass}>`;
					const closeTag = `</${parentTag}>`;
					totalLen += openTag.length + closeTag.length + 10;

					if (startIdx > 0) {
						pieces.push('  <!-- ... -->');
						totalLen += 15;
					}

					for (let i = startIdx; i <= endIdx && totalLen < maxTotal; i++) {
						const sibling = siblings[i];
						if (!sibling) {
							continue;
						}
						if (sibling === elem) {
							const remainingSpace = maxTotal - totalLen - 100;
							const elemHtml = truncateHtml(elem.outerHTML, Math.max(500, remainingSpace));
							pieces.push(`  ${elemHtml} <!-- TARGET -->`);
							totalLen += elemHtml.length + 20;
						} else {
							const siblingHtml = truncateHtml(sibling.outerHTML, maxSiblingChars);
							if (totalLen + siblingHtml.length + 10 < maxTotal) {
								pieces.push(`  ${siblingHtml}`);
								totalLen += siblingHtml.length + 2;
							}
						}
					}

					if (endIdx < siblings.length - 1) {
						pieces.push('  <!-- ... -->');
					}

					return `${openTag}\n${pieces.join('\n')}\n${closeTag}`;
				}

				return selectorList.map((sel) => {
					try {
						const el = document.querySelector(sel);
						if (!el) {
							return { status: 'missing' as const };
						}
						return {
							status: 'ok' as const,
							value: {
								contextHtml: buildContextHtml(
									el,
									opts.maxSiblings,
									opts.maxSiblingChars,
									opts.maxContextChars
								),
								ancestorPath: buildAncestorPath(el, opts.maxAncestorDepth)
							}
						};
					} catch {
						return { status: 'invalid' as const };
					}
				});
			},
			{ selectorList: selectors, opts: cfg }
		);

		if (!Array.isArray(rawResults)) {
			return await Promise.all(
				selectors.map((selector) => extractContextSnippet(page, selector, cfg))
			);
		}

		const resolved: (ContextSnippetResult | undefined)[] = [];
		for (let i = 0; i < selectors.length; i++) {
			const entry = rawResults[i];
			const selector = selectors[i];
			if (!entry || !selector) {
				resolved.push(undefined);
				continue;
			}
			if (entry.status === 'ok') {
				resolved.push(entry.value);
			} else if (entry.status === 'invalid') {
				resolved.push(await extractContextSnippet(page, selector, cfg));
			} else {
				resolved.push(undefined);
			}
		}
		return resolved;
	} catch {
		return Promise.all(selectors.map((selector) => extractContextSnippet(page, selector, cfg)));
	}
}

/**
 * Extract DOM context around an element for debugging purposes.
 */
export async function extractContextSnippet(
	page: Page,
	selector: string,
	config: Partial<ContextSnippetConfig> = {}
): Promise<ContextSnippetResult | undefined> {
	const cfg: ContextSnippetConfig = { ...DEFAULT_CONTEXT_CONFIG, ...config };

	try {
		const locator = page.locator(selector).first();

		const result = await locator.evaluate((el: Element, opts: ContextSnippetConfig) => {
			function describeElement(elem: Element): string {
				const tag = elem.tagName.toLowerCase();
				const id = elem.id ? `#${elem.id}` : '';
				const classes =
					elem.className && typeof elem.className === 'string'
						? elem.className
								.split(/\s+/)
								.filter(Boolean)
								.slice(0, 2)
								.map((c) => `.${c}`)
								.join('')
						: '';
				return `${tag}${id}${classes}`;
			}

			function buildAncestorPath(elem: Element, maxDepth: number): string {
				const parts: string[] = [];
				let current: Element | null = elem;
				let depth = 0;

				while (current && depth < maxDepth) {
					parts.unshift(describeElement(current));
					current = current.parentElement;
					depth++;
				}

				if (current && current !== document.documentElement) {
					parts.unshift('...');
				}

				return parts.join(' > ');
			}

			function truncateHtml(html: string, maxLen: number): string {
				if (html.length <= maxLen) {
					return html;
				}
				const truncated = html.slice(0, maxLen - 3);
				const lastOpenBracket = truncated.lastIndexOf('<');
				const lastCloseBracket = truncated.lastIndexOf('>');
				if (lastOpenBracket > lastCloseBracket) {
					return truncated.slice(0, lastOpenBracket) + '...';
				}
				return truncated + '...';
			}

			function getTruncatedHtml(elem: Element, maxLen: number): string {
				const html = elem.outerHTML;
				return truncateHtml(html, maxLen);
			}

			function buildContextHtml(
				elem: Element,
				maxSiblings: number,
				maxSiblingChars: number,
				maxTotal: number
			): string {
				const parent = elem.parentElement;
				if (!parent) {
					return truncateHtml(elem.outerHTML, maxTotal);
				}

				const siblings = Array.from(parent.children);
				const elemIndex = siblings.indexOf(elem);

				const startIdx = Math.max(0, elemIndex - maxSiblings);
				const endIdx = Math.min(siblings.length - 1, elemIndex + maxSiblings);

				const pieces: string[] = [];
				let totalLen = 0;

				const parentTag = parent.tagName.toLowerCase();
				const parentId = parent.id ? ` id="${parent.id}"` : '';
				const parentClass =
					parent.className && typeof parent.className === 'string'
						? ` class="${parent.className.split(/\s+/).slice(0, 3).join(' ')}"`
						: '';
				const openTag = `<${parentTag}${parentId}${parentClass}>`;
				const closeTag = `</${parentTag}>`;
				totalLen += openTag.length + closeTag.length + 10;

				if (startIdx > 0) {
					pieces.push('  <!-- ... -->');
					totalLen += 15;
				}

				for (let i = startIdx; i <= endIdx && totalLen < maxTotal; i++) {
					const sibling = siblings[i];
					if (!sibling) {
						continue;
					}
					if (sibling === elem) {
						const remainingSpace = maxTotal - totalLen - 100;
						const elemHtml = truncateHtml(elem.outerHTML, Math.max(500, remainingSpace));
						pieces.push(`  ${elemHtml} <!-- TARGET -->`);
						totalLen += elemHtml.length + 20;
					} else {
						const siblingHtml = getTruncatedHtml(sibling, maxSiblingChars);
						if (totalLen + siblingHtml.length + 10 < maxTotal) {
							pieces.push(`  ${siblingHtml}`);
							totalLen += siblingHtml.length + 2;
						}
					}
				}

				if (endIdx < siblings.length - 1) {
					pieces.push('  <!-- ... -->');
				}

				return `${openTag}\n${pieces.join('\n')}\n${closeTag}`;
			}

			const ancestorPath = buildAncestorPath(el, opts.maxAncestorDepth);
			const contextHtml = buildContextHtml(
				el,
				opts.maxSiblings,
				opts.maxSiblingChars,
				opts.maxContextChars
			);

			return { contextHtml, ancestorPath };
		}, cfg);

		return result;
	} catch {
		return undefined;
	}
}
