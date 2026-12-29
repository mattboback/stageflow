import type { Page } from 'playwright';
import { asNonEmptyString, extractNormalizedTypes, normalizeCompareUrl } from './helpers';
import type {
	DeclaredEntityDef,
	FlattenedSchemaEntity,
	IdReferenceOccurrence,
	ImageLicenseFragmentRef,
	JsonLdScriptBlock,
	PageSchemaData,
	RawJsonLdBlock
} from './types';

interface ExtractedSchemaDom {
	title: string | null;
	canonical: string | null;
	rawBlocks: RawJsonLdBlock[];
	anchorIds: string[];
}

function collectImageLicenseFragment(
	rawValue: unknown,
	field: 'license' | 'acquireLicensePage',
	pageUrl: string,
	block: JsonLdScriptBlock,
	out: ImageLicenseFragmentRef[]
): void {
	const rawUrl = asNonEmptyString(rawValue);
	if (!rawUrl) {
		return;
	}
	try {
		const resolved = new URL(rawUrl, pageUrl);
		if ((resolved.protocol !== 'http:' && resolved.protocol !== 'https:') || !resolved.hash) {
			return;
		}
		const rawFragment = resolved.hash.slice(1).trim();
		if (!rawFragment) {
			return;
		}
		let fragmentId = rawFragment;
		try {
			fragmentId = decodeURIComponent(rawFragment);
		} catch {
			// keep raw fragment when percent-decoding fails
		}
		const targetUrlWithoutHash = normalizeCompareUrl(resolved.toString());
		if (!targetUrlWithoutHash) {
			return;
		}
		out.push({
			field,
			rawUrl,
			targetUrlWithoutHash,
			fragmentId,
			selector: block.selector,
			html: block.html
		});
	} catch {
		// Malformed URL is caught directly by the per-page ImageObject rule
	}
}

function isSubstantiveEntityDeclaration(obj: Record<string, unknown>, types: string[]): boolean {
	if (types.length > 0 || asNonEmptyString(obj.name) !== undefined) {
		return true;
	}
	const substantiveKeys = Object.keys(obj).filter(
		(key) => key !== '@id' && key !== '@context' && obj[key] !== undefined && obj[key] !== null
	);
	return substantiveKeys.length >= 2;
}

function walkJsonLdNode(params: {
	node: unknown;
	isTopLevel: boolean;
	property: string | null;
	parentType: string | undefined;
	ancestorId: string | undefined;
	block: JsonLdScriptBlock;
	pageUrl: string;
	entities: FlattenedSchemaEntity[];
	declaredIds: Map<string, DeclaredEntityDef>;
	idReferences: IdReferenceOccurrence[];
	imageLicenseFragments: ImageLicenseFragmentRef[];
}): void {
	const {
		node,
		isTopLevel,
		property,
		parentType,
		ancestorId,
		block,
		pageUrl,
		entities,
		declaredIds,
		idReferences,
		imageLicenseFragments
	} = params;

	if (!node || typeof node !== 'object') {
		return;
	}

	if (Array.isArray(node)) {
		for (const item of node) {
			walkJsonLdNode({
				...params,
				node: item
			});
		}
		return;
	}

	const obj = node as Record<string, unknown>;
	const types = extractNormalizedTypes(obj);
	const rawId = asNonEmptyString(obj['@id']);
	const name = asNonEmptyString(obj.name) ?? asNonEmptyString(obj.headline);
	const url = asNonEmptyString(obj.url);

	if (rawId) {
		if (isSubstantiveEntityDeclaration(obj, types)) {
			if (!declaredIds.has(rawId)) {
				declaredIds.set(rawId, {
					id: rawId,
					types,
					...(name !== undefined ? { name } : {}),
					...(url !== undefined ? { url } : {}),
					pageUrl
				});
			}
		} else if (property !== null) {
			idReferences.push({
				id: rawId,
				property,
				...(parentType !== undefined ? { parentType } : {}),
				selector: block.selector,
				html: block.html
			});
		}
	}

	if (types.length > 0) {
		entities.push({
			types,
			...(rawId !== undefined ? { id: rawId } : {}),
			...(rawId === undefined && ancestorId !== undefined ? { ownerId: ancestorId } : {}),
			...(name !== undefined ? { name } : {}),
			...(url !== undefined ? { url } : {}),
			entity: obj,
			isTopLevel,
			selector: block.selector,
			html: block.html
		});

		if (types.includes('ImageObject')) {
			collectImageLicenseFragment(obj.license, 'license', pageUrl, block, imageLicenseFragments);
			collectImageLicenseFragment(
				obj.acquireLicensePage,
				'acquireLicensePage',
				pageUrl,
				block,
				imageLicenseFragments
			);
		}
	}

	if (Array.isArray(obj['@graph'])) {
		for (const graphEntry of obj['@graph']) {
			walkJsonLdNode({
				...params,
				node: graphEntry,
				isTopLevel: true,
				property: '@graph',
				parentType: types[0] ?? parentType,
				ancestorId: undefined
			});
		}
	}

	const nextParentType = types[0] ?? parentType;
	const nextAncestorId = rawId ?? ancestorId;
	for (const [key, value] of Object.entries(obj)) {
		if (key === '@graph' || key === '@context' || key === '@type' || key === '@id') {
			continue;
		}
		if (value && typeof value === 'object') {
			walkJsonLdNode({
				...params,
				node: value,
				isTopLevel: key === 'mainEntity' && isTopLevel,
				property: key,
				parentType: nextParentType,
				ancestorId: nextAncestorId
			});
		}
	}
}

export function buildPageSchemaDataFromDom(
	dom: ExtractedSchemaDom,
	pageUrl: string
): PageSchemaData {
	const blocks: JsonLdScriptBlock[] = [];
	const entities: FlattenedSchemaEntity[] = [];
	const declaredIds = new Map<string, DeclaredEntityDef>();
	const idReferences: IdReferenceOccurrence[] = [];
	const imageLicenseFragments: ImageLicenseFragmentRef[] = [];

	for (const rawBlock of dom.rawBlocks) {
		if (!rawBlock.raw.trim()) {
			blocks.push({
				...rawBlock,
				parseError: 'Empty <script type="application/ld+json"> block'
			});
			continue;
		}
		try {
			const parsed: unknown = JSON.parse(rawBlock.raw);
			const block: JsonLdScriptBlock = {
				...rawBlock,
				parsed
			};
			blocks.push(block);
			walkJsonLdNode({
				node: parsed,
				isTopLevel: true,
				property: null,
				parentType: undefined,
				ancestorId: undefined,
				block,
				pageUrl,
				entities,
				declaredIds,
				idReferences,
				imageLicenseFragments
			});
		} catch (err) {
			blocks.push({
				...rawBlock,
				parseError: err instanceof Error ? err.message : String(err)
			});
		}
	}

	return {
		url: pageUrl,
		title: dom.title,
		canonical: dom.canonical,
		blocks,
		entities,
		declaredIds,
		idReferences,
		imageLicenseFragments,
		anchorIds: new Set(dom.anchorIds)
	};
}

export async function extractPageSchemaData(page: Page, pageUrl: string): Promise<PageSchemaData> {
	const dom = await page.evaluate(() => {
		const cssPath = (el: Element): string => {
			const parts: string[] = [];
			let node: Element | null = el;
			while (node?.nodeType === 1 && node !== document.documentElement && parts.length < 20) {
				if (node.id) {
					parts.unshift(`#${CSS.escape(node.id)}`);
					break;
				}
				let part = node.tagName.toLowerCase();
				const parent: Element | null = node.parentElement;
				if (parent) {
					const nodeTag = node.tagName;
					const sameTag = Array.from(parent.children).filter((c) => c.tagName === nodeTag);
					if (sameTag.length > 1) {
						part += `:nth-of-type(${sameTag.indexOf(node) + 1})`;
					}
				}
				parts.unshift(part);
				node = node.parentElement;
			}
			return parts.join(' > ');
		};

		const rawBlocks: RawJsonLdBlock[] = [];
		for (const el of document.querySelectorAll('script[type="application/ld+json" i]')) {
			rawBlocks.push({
				raw: el.textContent,
				selector: cssPath(el),
				html: el.outerHTML.slice(0, 300)
			});
		}

		const anchorIdSet = new Set<string>();
		for (const el of document.querySelectorAll('[id]')) {
			const id = el.id.trim();
			if (id) {
				anchorIdSet.add(id);
			}
		}
		for (const el of document.querySelectorAll('a[name]')) {
			const name = (el.getAttribute('name') ?? '').trim();
			if (name) {
				anchorIdSet.add(name);
			}
		}

		let canonical: string | null = null;
		for (const el of document.querySelectorAll('head link[rel]')) {
			const relTokens = (el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
			if (relTokens.includes('canonical')) {
				const href = (el.getAttribute('href') ?? '').trim();
				if (href) {
					canonical = href;
					break;
				}
			}
		}

		return {
			title: document.title || null,
			canonical,
			rawBlocks,
			anchorIds: Array.from(anchorIdSet)
		};
	});

	return buildPageSchemaDataFromDom(dom, pageUrl);
}
