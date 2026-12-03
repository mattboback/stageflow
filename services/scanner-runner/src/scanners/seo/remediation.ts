import type { IssueRemediation } from '@stageflow/contracts-report';
import type { SEOCheckNode } from './types';

export function escapeHtmlAttr(value: string): string {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('"', '&quot;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;');
}

export function escapeHtmlText(value: string): string {
	return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function normalizeUrlForComparison(rawUrl: string, baseUrl?: string): string | null {
	try {
		const parsed = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return null;
		}
		parsed.hash = '';
		if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
			parsed.pathname = parsed.pathname.replace(/\/+$/, '');
		}
		return parsed.toString();
	} catch {
		return null;
	}
}

export function cleanCanonicalUrl(pageUrl: string): string {
	try {
		const parsed = new URL(pageUrl);
		parsed.hash = '';
		return parsed.toString();
	} catch {
		return pageUrl;
	}
}

export function htmlRemediation(params: {
	summary: string;
	beforeCode?: string;
	afterCode: string;
	language?: string;
}): IssueRemediation {
	return {
		summary: params.summary,
		language: params.language ?? 'html',
		...(params.beforeCode !== undefined ? { beforeCode: params.beforeCode } : {}),
		afterCode: params.afterCode
	};
}

export function buildCheckNodes(
	items: { selector?: string | undefined; html?: string | undefined }[],
	failureSummary?: string
): SEOCheckNode[] {
	return items
		.filter((item): item is { selector: string; html?: string } => Boolean(item.selector))
		.map((item, index) => ({
			selector: item.selector,
			target: [item.selector],
			...(index < 5 && item.html !== undefined ? { html: item.html } : {}),
			...(failureSummary !== undefined ? { failureSummary } : {})
		}));
}

export function extractStructuredDataTypes(items: unknown[]): string[] {
	const types = new Set<string>();
	const visit = (node: unknown): void => {
		if (!node || typeof node !== 'object') {
			return;
		}
		if (Array.isArray(node)) {
			for (const entry of node) {
				visit(entry);
			}
			return;
		}
		const obj = node as Record<string, unknown>;
		const rawType = obj['@type'];
		if (typeof rawType === 'string' && rawType.trim()) {
			types.add(rawType.trim());
		} else if (Array.isArray(rawType)) {
			for (const t of rawType) {
				if (typeof t === 'string' && t.trim()) {
					types.add(t.trim());
				}
			}
		}
		if (Array.isArray(obj['@graph'])) {
			for (const entry of obj['@graph']) {
				visit(entry);
			}
		}
	};
	visit(items);
	return [...types];
}
