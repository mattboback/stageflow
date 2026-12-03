import { SEO_FIXES } from '../fix-guidance';
import {
	buildCheckNodes,
	cleanCanonicalUrl,
	escapeHtmlText,
	htmlRemediation
} from '../remediation';
import type { SEOCheck, StructuredDataBlock } from '../types';

function hasNonEmptyValue(value: unknown): boolean {
	if (value === null || value === undefined) {
		return false;
	}
	if (typeof value === 'string') {
		return value.trim().length > 0;
	}
	if (Array.isArray(value)) {
		return value.length > 0 && value.some(hasNonEmptyValue);
	}
	if (typeof value === 'object') {
		return Object.keys(value).length > 0;
	}
	return true;
}

function contextHasSchemaOrg(ctx: unknown): boolean {
	if (typeof ctx === 'string') {
		return /^https?:\/\/(?:www\.)?schema\.org\/?$/i.test(ctx.trim());
	}
	if (Array.isArray(ctx)) {
		return ctx.some(contextHasSchemaOrg);
	}
	if (ctx && typeof ctx === 'object') {
		const vocab = (ctx as Record<string, unknown>)['@vocab'];
		return typeof vocab === 'string' && /schema\.org/i.test(vocab);
	}
	return false;
}

function getTypes(entity: Record<string, unknown>): string[] {
	const raw = entity['@type'];
	if (typeof raw === 'string' && raw.trim()) {
		return [raw.trim()];
	}
	if (Array.isArray(raw)) {
		return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
	}
	return [];
}

function validateRichResultFields(entity: Record<string, unknown>, typeName: string): string[] {
	const missing: string[] = [];

	switch (typeName) {
		case 'Article':
		case 'BlogPosting':
		case 'NewsArticle':
			if (!hasNonEmptyValue(entity.headline)) {
				missing.push(`${typeName} missing required "headline"`);
			}
			if (!hasNonEmptyValue(entity.datePublished) && !hasNonEmptyValue(entity.author)) {
				missing.push(`${typeName} missing "datePublished" or "author"`);
			}
			break;
		case 'Product':
			if (!hasNonEmptyValue(entity.name)) {
				missing.push('Product missing required "name"');
			}
			if (
				!hasNonEmptyValue(entity.offers) &&
				!hasNonEmptyValue(entity.review) &&
				!hasNonEmptyValue(entity.aggregateRating)
			) {
				missing.push('Product missing "offers", "review", or "aggregateRating"');
			}
			break;
		case 'Organization':
		case 'LocalBusiness':
			if (!hasNonEmptyValue(entity.name)) {
				missing.push(`${typeName} missing required "name"`);
			}
			if (!hasNonEmptyValue(entity.url)) {
				missing.push(`${typeName} missing required "url"`);
			}
			break;
		case 'BreadcrumbList':
			if (!hasNonEmptyValue(entity.itemListElement)) {
				missing.push('BreadcrumbList missing required "itemListElement"');
			}
			break;
		case 'FAQPage':
			if (!hasNonEmptyValue(entity.mainEntity)) {
				missing.push('FAQPage missing required "mainEntity"');
			}
			break;
		case 'WebSite':
			if (!hasNonEmptyValue(entity.name)) {
				missing.push('WebSite missing required "name"');
			}
			if (!hasNonEmptyValue(entity.url)) {
				missing.push('WebSite missing required "url"');
			}
			break;
		default:
			break;
	}

	return missing;
}

function validateSchemaItem(item: unknown, inheritedSchemaContext = false): string[] {
	if (!item || typeof item !== 'object') {
		return ['JSON-LD root must be an object or array of objects'];
	}
	if (Array.isArray(item)) {
		if (item.length === 0) {
			return ['JSON-LD array is empty'];
		}
		return item.flatMap((entry) => validateSchemaItem(entry, inheritedSchemaContext));
	}

	const obj = item as Record<string, unknown>;
	const problems: string[] = [];
	const hasSchemaContext = inheritedSchemaContext || contextHasSchemaOrg(obj['@context']);

	if (!hasSchemaContext) {
		problems.push('missing or invalid "@context" (expected "https://schema.org")');
	}

	if (Array.isArray(obj['@graph'])) {
		const graph = obj['@graph'] as unknown[];
		if (graph.length === 0) {
			problems.push('"@graph" array is empty');
		} else {
			for (const entry of graph) {
				if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
					problems.push('invalid entry inside "@graph"');
					continue;
				}
				const graphEntity = entry as Record<string, unknown>;
				const types = getTypes(graphEntity);
				if (types.length === 0) {
					problems.push('entity inside "@graph" is missing "@type"');
				} else {
					for (const t of types) {
						problems.push(...validateRichResultFields(graphEntity, t));
					}
				}
			}
		}
		return problems;
	}

	const types = getTypes(obj);
	if (types.length === 0) {
		problems.push('missing "@type" property');
	} else {
		for (const t of types) {
			problems.push(...validateRichResultFields(obj, t));
		}
	}

	return problems;
}

export const STRUCTURED_DATA_CHECKS: SEOCheck[] = [
	{
		id: 'invalid-structured-data',
		title: 'Invalid JSON-LD Structured Data Syntax',
		severity: 'serious',
		category: 'structured-data',
		helpUrl:
			'https://developers.google.com/search/docs/appearance/structured-data/intro-structured-data',
		check: (data) => {
			const blocks = data.structuredDataBlocks ?? [];
			if (blocks.length === 0 && data.structuredData.length === 0) {
				return null;
			}

			const invalidBlocks = blocks.filter((block) => Boolean(block.parseError));
			const first = invalidBlocks[0];
			if (first) {
				const nodes = buildCheckNodes(invalidBlocks, SEO_FIXES['invalid-structured-data']);
				return {
					passed: false,
					message: `Found ${invalidBlocks.length} <script type="application/ld+json"> block(s) with invalid JSON syntax (${first.parseError}). Search engines ignore unparseable structured data.`,
					details: {
						count: invalidBlocks.length,
						errors: invalidBlocks.slice(0, 5).map((b) => ({
							selector: b.selector,
							error: b.parseError
						}))
					},
					...(nodes.length > 0 ? { nodes, scope: 'element' as const } : { scope: 'page' as const }),
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['invalid-structured-data'] ?? 'Ensure JSON-LD blocks contain valid JSON.',
						beforeCode: first.html,
						afterCode: `<script type="application/ld+json">\n{\n  "@context": "https://schema.org",\n  "@type": "WebPage",\n  "name": "${escapeHtmlText(data.title ?? 'Page Title')}",\n  "url": "${escapeHtmlText(cleanCanonicalUrl(data.url))}"\n}\n</script>`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'malformed-schema-org',
		title: 'Malformed Schema.org Structured Data',
		severity: 'moderate',
		category: 'structured-data',
		helpUrl: 'https://developers.google.com/search/docs/appearance/structured-data/search-gallery',
		check: (data) => {
			const validBlocks: { parsed: unknown; block?: StructuredDataBlock }[] =
				data.structuredDataBlocks && data.structuredDataBlocks.length > 0
					? data.structuredDataBlocks
							.filter((b) => !b.parseError && b.parsed !== undefined)
							.map((b) => ({ parsed: b.parsed, block: b }))
					: data.structuredData.map((parsed) => ({ parsed }));

			if (validBlocks.length === 0) {
				return null;
			}

			const allProblems: string[] = [];
			const failingBlocks: StructuredDataBlock[] = [];

			for (const entry of validBlocks) {
				const problems = validateSchemaItem(entry.parsed);
				if (problems.length > 0) {
					allProblems.push(...problems);
					if (entry.block) {
						failingBlocks.push(entry.block);
					}
				}
			}

			if (allProblems.length > 0) {
				const uniqueProblems = [...new Set(allProblems)];
				const nodes = buildCheckNodes(failingBlocks, SEO_FIXES['malformed-schema-org']);
				return {
					passed: false,
					message: `Structured data has Schema.org validation issues: ${uniqueProblems.slice(0, 4).join('; ')}.`,
					details: {
						problems: uniqueProblems
					},
					...(nodes.length > 0 ? { nodes, scope: 'element' as const } : { scope: 'page' as const }),
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['malformed-schema-org'] ??
							'Include @context, @type, and required Rich Result properties.',
						afterCode: `<script type="application/ld+json">\n{\n  "@context": "https://schema.org",\n  "@type": "Organization",\n  "name": "${escapeHtmlText(data.title ?? 'Organization Name')}",\n  "url": "${escapeHtmlText(cleanCanonicalUrl(data.url))}"\n}\n</script>`
					})
				};
			}

			return { passed: true, message: '' };
		}
	}
];
