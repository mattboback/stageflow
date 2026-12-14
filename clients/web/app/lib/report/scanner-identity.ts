import {
	Accessibility,
	Braces,
	FileText,
	Link2,
	Network,
	Search,
	Shield,
	TrendingUp,
	Zap
} from 'lucide-react';

export interface ScannerMeta {
	icon: typeof Shield;
	label: string;
	description: string;
}

export const SCANNER_META: Record<string, ScannerMeta> = {
	axe: {
		icon: Accessibility,
		label: 'Axe Accessibility',
		description: 'WCAG accessibility testing with axe-core engine'
	},
	'content-seo': {
		icon: FileText,
		label: 'Content & Link Graph SEO',
		description:
			'Editorial word depth, near-duplicate & cannibalized pages, crawl depth, orphan pages, image weight, and E-E-A-T / NAP consistency'
	},
	lighthouse: {
		icon: Zap,
		label: 'Lighthouse',
		description: 'Core Web Vitals performance, accessibility, SEO, and best-practices audits'
	},
	'link-checker': {
		icon: Link2,
		label: 'Link Checker',
		description: 'Detect broken links and redirect chains'
	},
	'marketing-seo': {
		icon: TrendingUp,
		label: 'Local & Marketing SEO',
		description:
			'SERP pixel truncation, NAP & CTA conversion checks, social image uniqueness, and topic/geo alignment'
	},
	'schema-seo': {
		icon: Braces,
		label: 'Rich Results & Schema',
		description:
			'Google Rich Results validation for LocalBusiness, Service, FAQ, Breadcrumb, E.164 phones, and @id graphs'
	},
	'security-headers': {
		icon: Shield,
		label: 'Security Headers',
		description: 'HTTP security header analysis and scoring'
	},
	seo: {
		icon: Search,
		label: 'SEO',
		description: 'Meta tags, headings, and SEO optimization'
	},
	'sitemap-seo': {
		icon: Network,
		label: 'Sitemap & Image SEO',
		description:
			'XML sitemap, image-sitemap (<image:loc>), canonical coverage, and <lastmod> hygiene audits'
	}
};

const SEO_SCANNER_IDS = new Set([
	'seo',
	'content-seo',
	'marketing-seo',
	'schema-seo',
	'sitemap-seo'
]);

export function isSeoScanner(id: string): boolean {
	return SEO_SCANNER_IDS.has(id);
}

/**
 * Canonical user-facing scanner name. Prefers the SCANNER_META label so the
 * homepage, configure page, and report all say the same thing; falls back to
 * the API-provided name with any trailing " Scanner" suffix dropped.
 */
export function scannerLabel(id: string, apiName?: string | null): string {
	const meta = SCANNER_META[id];
	if (meta) return meta.label;
	if (apiName) return apiName.replace(/\s+Scanner$/i, '');
	return id;
}
