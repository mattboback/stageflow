import type { PageScanResult } from '../../core/types';
import type { CrawlerFetchErrorKind } from '../seo/shared/crawler-http';

export interface ScannedPageSitemapRecord {
	pageId: string;
	url: string;
	finalUrl: string;
	canonicalUrl: string | null;
	statusCode?: number;
	redirectChain: string[];
	isNoindex: boolean;
}

export interface SitemapPageContext {
	pageResult: PageScanResult;
	record: ScannedPageSitemapRecord;
}

export interface SitemapImageEntry {
	loc: string | null;
	invalidLoc?: string;
	hasEmptyTitle: boolean;
	hasEmptyCaption: boolean;
	parentPageLoc: string;
}

export interface SitemapUrlEntry {
	loc: string;
	lastmod: string | null;
	priorityCount: number;
	changefreqCount: number;
	images: SitemapImageEntry[];
}

export interface DeepParsedSitemap {
	valid: boolean;
	kind: 'urlset' | 'sitemapindex' | null;
	declaresImageNamespace: boolean;
	urlEntries: SitemapUrlEntry[];
	childSitemaps: string[];
	totalPriorityCount: number;
	totalChangefreqCount: number;
	errors: string[];
}

export interface FetchedSitemapResource {
	url: string;
	status: number | null;
	contentType: string;
	body: string;
	exceededLimit: boolean;
	error: string | null;
	errorKind?: CrawlerFetchErrorKind;
}

export interface ProbedSitemapUrlHealth {
	url: string;
	status: number | null;
	redirects: string[];
	finalUrl: string;
	contentType: string;
	canonicalHref: string | null;
	isNoindex: boolean;
	error: string | null;
	errorKind?: CrawlerFetchErrorKind;
}

export interface ProbedImageLocHealth {
	url: string;
	status: number | null;
	contentType: string;
	redirects: string[];
	error: string | null;
}
