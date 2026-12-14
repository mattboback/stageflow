import type { IssueRemediation, IssueScope } from '@stageflow/contracts-report';
import type { IssueSeverity } from '../../core/types';

export interface ContentImageData {
	src: string;
	rawSrc: string;
	srcset: string;
	hasResponsiveSrcset: boolean;
	alt: string | null;
	byteWeight: number;
	rectWidth: number;
	rectHeight: number;
	naturalWidth: number;
	naturalHeight: number;
	isVisible: boolean;
	selector: string;
	html: string;
}

export interface ContentInternalLinkData {
	href: string;
	resolvedUrl: string;
	text: string;
	hasNofollow: boolean;
	zone: 'contextual' | 'chrome';
}

export interface ContentTelLinkData {
	href: string;
	rawNumber: string;
	isVisible: boolean;
}

export interface PageContentSEOData {
	url: string;
	statusCode?: number;
	isNoindex: boolean;
	title: string | null;
	canonical: string | null;
	h1Texts: string[];
	editorialText: string;
	editorialWordCount: number;
	totalWordCount: number;
	chromeWordRatio: number;
	hasForm: boolean;
	nonSearchFormCount: number;
	hasOrganizationSchema: boolean;
	hasLocalBusinessSchema: boolean;
	hasServiceSchema: boolean;
	hasProductSchema: boolean;
	orgJsonLdPhones: string[];
	orgJsonLdEmails: string[];
	telLinks: ContentTelLinkData[];
	mailtoEmails: string[];
	images: ContentImageData[];
	internalLinks: ContentInternalLinkData[];
}

export interface ContentSEOCheckNode {
	selector: string;
	target: string[];
	html?: string;
	failureSummary?: string;
}

export interface ContentSEOCheckResult {
	passed: boolean;
	message: string;
	details?: Record<string, unknown>;
	nodes?: ContentSEOCheckNode[];
	scope?: IssueScope;
	remediation?: IssueRemediation;
}

export interface ContentSEOCheck {
	id: string;
	title: string;
	severity: IssueSeverity;
	category: 'content' | 'images' | 'link-graph' | 'eeat';
	helpUrl?: string;
	howToFix: string;
	check: (data: PageContentSEOData) => ContentSEOCheckResult | null;
}
