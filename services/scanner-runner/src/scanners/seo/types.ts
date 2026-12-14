import type { IssueRemediation, IssueScope } from '@stageflow/contracts-report';
import type { IssueSeverity, ProvenanceMode } from '../../core/types';

export interface SEOCheckNode {
	selector: string;
	target: string[];
	html?: string;
	failureSummary?: string;
}

export interface SEOCheckResult {
	passed: boolean;
	message: string;
	details?: Record<string, unknown>;
	nodes?: SEOCheckNode[];
	scope?: IssueScope;
	remediation?: IssueRemediation;
}

export interface SEOCheck {
	id: string;
	title: string;
	check: (data: PageSEOData) => SEOCheckResult | null;
	severity: IssueSeverity;
	category: string;
	helpUrl?: string;
}

export interface PageSEOData {
	title: string | null;
	description: string | null;
	canonical: string | null;
	robots: string | null;
	googlebot?: string | null;
	bingbot?: string | null;
	xRobotsTag?: string | null;
	linkHeader?: string | null;
	metaRobotsTags?: MetaRobotsTagData[];
	canonicalTags?: CanonicalTagData[];
	hreflangTags?: HreflangTagData[];
	structuredDataBlocks?: StructuredDataBlock[];
	viewport: string | null;
	charset: string | null;
	language: string | null;
	headings: HeadingData[];
	images: ImageData[];
	links: LinkData[];
	ogTags: Record<string, string>;
	twitterTags: Record<string, string>;
	structuredData: unknown[];
	wordCount: number;
	url: string;
	statusCode?: number;
	redirectChain?: string[];
	provenanceMode?: ProvenanceMode;
	hasNavigationHeaders?: boolean;
	contentEncoding?: string | null;
	htmlByteLength?: number;
	ttfbMs?: number | null;
	icons?: SiteIconTagData[];
	anchorIds?: string[];
}

export interface SiteIconTagData {
	rel: string;
	href: string;
	sizes: string;
	type: string;
	selector?: string;
	html?: string;
}

export interface MetaRobotsTagData {
	name: string;
	content: string;
	selector?: string;
	html?: string;
}

export interface CanonicalTagData {
	href: string;
	inHead: boolean;
	source?: 'html' | 'header';
	selector?: string;
	html?: string;
}

export interface HreflangTagData {
	hreflang: string;
	href: string;
	source?: 'html' | 'header';
	selector?: string;
	html?: string;
}

export interface StructuredDataBlock {
	raw: string;
	parsed?: unknown;
	parseError?: string;
	selector: string;
	html: string;
}

export interface HeadingData {
	level: number;
	text: string;
	isEmpty?: boolean;
	selector?: string;
	html?: string;
}

export interface ImageData {
	src: string;
	alt: string | null;
	width: number | null;
	height: number | null;
	selector?: string;
	html?: string;
}

export interface LinkData {
	href: string;
	resolvedUrl?: string;
	text: string;
	accessibleText?: string;
	isInternal: boolean;
	hasNofollow: boolean;
	selector?: string;
	html?: string;
}
