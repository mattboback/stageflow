import type { IssueRemediation, IssueScope } from '@stageflow/contracts-report';
import type { IssueSeverity } from '../../core/types';

export interface TelLinkData {
	href: string;
	rawNumber: string;
	text: string;
	selector: string;
	html: string;
}

export interface MarketingImageData {
	src: string;
	srcset: string;
	alt: string | null;
	loading: string | null;
	fetchPriority: string | null;
	hasWidthAttr: boolean;
	hasHeightAttr: boolean;
	hasCssAspectRatio: boolean;
	hasExplicitInlineSize: boolean;
	isOutOfFlowFill: boolean;
	rectTop: number;
	rectWidth: number;
	rectHeight: number;
	naturalWidth: number;
	naturalHeight: number;
	isVisible: boolean;
	selector: string;
	html: string;
}

export interface ContextualInternalLinkData {
	href: string;
	resolvedUrl: string;
	text: string;
	accessibleText: string;
	isGenericAnchor: boolean;
	selector: string;
	html: string;
}

export interface PreloadedImageData {
	href: string;
	imagesrcset: string;
}

export interface UntypedContactInputData {
	expectedType: 'email' | 'tel';
	nameOrLabel: string;
	selector: string;
	html: string;
}

export interface MarketingLeadFormData {
	selector: string;
	html: string;
	totalFields: number;
	requiredFields: number;
	hasSubmitButton: boolean;
	untypedContactInputs: UntypedContactInputData[];
	contactInputsCount: number;
	autocompleteCount: number;
}

export interface PageMarketingSEOData {
	url: string;
	statusCode?: number;
	isNoindex: boolean;
	title: string | null;
	titlePixelWidth: number;
	description: string | null;
	descriptionPixelWidth: number;
	canonical: string | null;
	ogImage: string | null;
	ogImageSelector?: string;
	ogImageHtml?: string;
	hasLocalBusinessSchema: boolean;
	hasServiceSchema: boolean;
	jsonLdPhones: string[];
	geoSignals: string[];
	jsonLdImageUrls: string[];
	visiblePhones: string[];
	telLinks: TelLinkData[];
	mailtoLinksCount: number;
	leadFormCount: number;
	leadForms?: MarketingLeadFormData[];
	mainCtaLinksCount: number;
	h1Texts: string[];
	mainText: string;
	introText150Words: string;
	wordCount: number;
	viewportHeight?: number;
	preloadedImages: PreloadedImageData[];
	images: MarketingImageData[];
	chromeInternalLinkCount: number;
	contextualInternalLinks: ContextualInternalLinkData[];
}

export interface MarketingCheckNode {
	selector: string;
	target: string[];
	html?: string;
	failureSummary?: string;
}

export interface MarketingCheckResult {
	passed: boolean;
	message: string;
	details?: Record<string, unknown>;
	nodes?: MarketingCheckNode[];
	scope?: IssueScope;
	remediation?: IssueRemediation;
}

export interface MarketingCheck {
	id: string;
	title: string;
	severity: IssueSeverity;
	category: 'meta' | 'social' | 'content' | 'images';
	helpUrl?: string;
	howToFix: string;
	check: (data: PageMarketingSEOData) => MarketingCheckResult | null;
}
