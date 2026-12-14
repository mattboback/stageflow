/**
 * Link Checker Types
 */

export interface LinkInfo {
	href: string;
	text: string;
	isInternal: boolean;
	element: string;
	lineNumber?: number;
	/** CSS selector locating this link in the live DOM, for visual evidence. */
	selector?: string;
	/** Outer HTML snippet of the originating `<a ...>` element. */
	html?: string;
}

export interface LinkCheckResult {
	url: string;
	status: number | null;
	error: string | null;
	redirects: string[];
	responseTime: number;
	/** Same host as the scanned page; set by the scanner, not by the request. */
	isInternal?: boolean;
	/** CSS selector for the originating anchor, carried through for visual evidence. */
	selector?: string;
	/** Outer HTML snippet of the originating `<a ...>` element. */
	html?: string;
}

export interface FragmentLinkInfo {
	href: string;
	targetUrlWithoutHash: string;
	fragment: string;
	isSamePage: boolean;
	isInternal: boolean;
	selector: string;
	html: string;
}

export interface BrokenFragmentOccurrence {
	href: string;
	targetUrl: string;
	targetPageUrl: string;
	fragment: string;
	isSamePage: boolean;
	selector: string;
	html: string;
}
