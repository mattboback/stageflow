/**
 * Security Headers Scanner
 *
 * Analyzes HTTP security headers and detects common security misconfigurations.
 */

import type { IssueRemediation, PageSecuritySnapshot } from '@stageflow/contracts-report';
import type { APIResponse, Page } from 'playwright';

import type {
	Issue,
	IssueSeverity,
	PageScanResult,
	Provenance,
	ProvenanceMode,
	ScanContext
} from '../../core/types';

import { ScannerBase } from '../../core/scanner-base';
import { followValidatedRedirects } from '../../core/redirect-guard';
import type { TargetValidationPolicy } from '../../core/target-validation';
import { SCANNER_VERSION } from '../version';

interface SecurityHeader {
	name: string;
	displayName: string;
	recommendedValue: string;
	severity: IssueSeverity;
	title: string;
	description: string;
	helpUrl: string;
	validator?: (value: string) => boolean;
}

const HEADER_FIXES: Record<string, string> = {
	'content-security-policy':
		"Start with Content-Security-Policy: default-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'. Test in report-only mode and allow the sources your application needs before enforcing it.",
	'strict-transport-security':
		'After verifying HTTPS works for every route, send Strict-Transport-Security: max-age=31536000. Add includeSubDomains only when all subdomains support HTTPS.',
	'x-frame-options':
		"Send Content-Security-Policy: frame-ancestors 'self' (or 'none' when framing is unnecessary), or X-Frame-Options: SAMEORIGIN.",
	'x-content-type-options':
		'Send X-Content-Type-Options: nosniff and serve resources with their correct Content-Type.',
	'referrer-policy': 'Send Referrer-Policy: strict-origin-when-cross-origin.',
	'permissions-policy':
		'Send Permissions-Policy: camera=(), microphone=(), geolocation=(). Enable only the features and origins your application needs.'
};

const VALID_REFERRER_POLICIES = new Set([
	'no-referrer',
	'no-referrer-when-downgrade',
	'origin',
	'origin-when-cross-origin',
	'same-origin',
	'strict-origin',
	'strict-origin-when-cross-origin',
	'unsafe-url'
]);

const SECURITY_HEADERS: SecurityHeader[] = [
	{
		name: 'content-security-policy',
		displayName: 'Content-Security-Policy',
		recommendedValue:
			"default-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
		severity: 'serious',
		title: 'Missing Content Security Policy',
		description:
			'CSP helps prevent XSS attacks by specifying allowed content sources. Without it, your site is more vulnerable to cross-site scripting attacks.',
		helpUrl: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/CSP'
	},
	{
		name: 'strict-transport-security',
		displayName: 'Strict-Transport-Security',
		recommendedValue: 'max-age=31536000',
		severity: 'serious',
		title: 'Missing HSTS Header',
		description:
			'HSTS ensures browsers only connect via HTTPS, protecting against protocol downgrade attacks and cookie hijacking.',
		helpUrl: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Strict-Transport-Security',
		validator: (value) => {
			const match = /(?:^|;)\s*max-age\s*=\s*(\d+)(?:\s*;|$)/i.exec(value.trim());
			return match?.[1] !== undefined && Number(match[1]) > 0;
		}
	},
	{
		name: 'x-frame-options',
		displayName: 'X-Frame-Options',
		recommendedValue: 'SAMEORIGIN',
		severity: 'moderate',
		title: 'Missing X-Frame-Options',
		description:
			'Prevents clickjacking by controlling whether the page can be embedded in iframes on other sites.',
		helpUrl: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/X-Frame-Options',
		validator: (value) => /^(?:deny|sameorigin)$/i.test(value.trim())
	},
	{
		name: 'x-content-type-options',
		displayName: 'X-Content-Type-Options',
		recommendedValue: 'nosniff',
		severity: 'moderate',
		title: 'Missing X-Content-Type-Options',
		description:
			'Prevents MIME type sniffing attacks by ensuring browsers respect the declared Content-Type.',
		helpUrl: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/X-Content-Type-Options',
		validator: (value) => value.trim().toLowerCase() === 'nosniff'
	},
	{
		name: 'referrer-policy',
		displayName: 'Referrer-Policy',
		recommendedValue: 'strict-origin-when-cross-origin',
		severity: 'minor',
		title: 'Missing Referrer Policy',
		description:
			'Controls how much referrer information is sent with requests, helping protect user privacy.',
		helpUrl: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Referrer-Policy',
		validator: (value) => {
			const tokens = value
				.split(',')
				.map((token) => token.trim().toLowerCase())
				.filter((token) => VALID_REFERRER_POLICIES.has(token));
			const effective = tokens[tokens.length - 1];
			return effective !== undefined && effective !== 'unsafe-url';
		}
	},
	{
		name: 'permissions-policy',
		displayName: 'Permissions-Policy',
		recommendedValue: 'camera=(), microphone=(), geolocation=()',
		severity: 'minor',
		title: 'Missing Permissions Policy',
		description:
			'Controls which browser features (camera, microphone, geolocation, etc.) can be used by the page.',
		helpUrl: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Permissions-Policy'
	}
];

function buildHeaderRemediation(
	check: Partial<SecurityHeader> & { name: string }
): IssueRemediation {
	const known = SECURITY_HEADERS.find((h) => h.name === check.name);
	const header = check.displayName ?? known?.displayName ?? check.name;
	const value = check.recommendedValue ?? known?.recommendedValue ?? '';
	const escapedForDoubleQuotes = value.replaceAll('"', '\\"');
	const escapedForSingleQuotes = value.replaceAll("'", "\\'");
	const summary = HEADER_FIXES[check.name] ?? `Send ${header}: ${value}.`;

	return {
		summary,
		snippets: [
			{
				label: 'Nginx',
				language: 'nginx',
				code: `add_header ${header} "${escapedForDoubleQuotes}" always;`
			},
			{
				label: 'Caddy',
				language: 'caddyfile',
				code: `header ${header} "${escapedForDoubleQuotes}"`
			},
			{
				label: 'Cloudflare / _headers',
				language: 'text',
				code: `/*\n  ${header}: ${value}`
			},
			{
				label: 'Next.js',
				language: 'javascript',
				code: `// next.config.js\nasync headers() {\n  return [\n    {\n      source: '/:path*',\n      headers: [{ key: '${header}', value: '${escapedForSingleQuotes}' }]\n    }\n  ];\n}`
			}
		]
	};
}

function normalizeHeaders(raw: Record<string, string>): Record<string, string> {
	const normalized: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw)) {
		const lower = key.toLowerCase();
		if (lower in normalized) {
			normalized[lower] = `${normalized[lower]}\n${value}`;
		} else {
			normalized[lower] = value;
		}
	}
	return normalized;
}

async function fetchWithValidatedRedirects(
	page: Page,
	url: string,
	targetValidationPolicy: TargetValidationPolicy
): Promise<{ response: APIResponse; finalURL: string; redirects: string[] }> {
	return followValidatedRedirects<APIResponse>(
		url,
		targetValidationPolicy,
		async (currentURL) => {
			const response = await page.request.fetch(currentURL, {
				method: 'GET',
				timeout: 30_000,
				maxRedirects: 0
			});

			return {
				response,
				status: response.status(),
				location: response.headers().location ?? null
			};
		},
		{
			onDiscard: (resp) => {
				if (typeof resp.dispose === 'function') {
					void resp.dispose().catch(() => undefined);
				}
			}
		}
	);
}

export class SecurityHeadersScanner extends ScannerBase {
	readonly metadata = {
		name: 'security-headers',
		version: SCANNER_VERSION,
		description: 'HTTP security headers analysis'
	};

	private provenanceMode: ProvenanceMode | undefined;

	protected override validateProvenance(provenance: Provenance): void {
		super.validateProvenance(provenance);
		this.provenanceMode = provenance.mode;
	}

	async scanPage(context: ScanContext): Promise<PageScanResult> {
		const { page, pageEntry, logger } = context;
		const startTime = Date.now();
		const issues: Issue[] = [];
		const rules: NonNullable<PageScanResult['rules']> = [];
		const isStaticMode = (context.provenanceMode ?? this.provenanceMode) === 'static';

		try {
			const currentPageURL = page.url();
			const targetURL =
				currentPageURL.startsWith('http://') || currentPageURL.startsWith('https://')
					? currentPageURL
					: pageEntry.url;

			// Static ZIP uploads are served by StageFlow's internal local extractor container.
			// Skip synthetic HTTP response header checks while still checking DOM mixed content.
			if (isStaticMode) {
				for (const check of SECURITY_HEADERS) {
					rules.push(
						{ ruleId: `${this.metadata.name}-missing-${check.name}`, outcome: 'inapplicable' },
						{ ruleId: `${this.metadata.name}-invalid-${check.name}`, outcome: 'inapplicable' }
					);
				}

				const allowedOrigins = new Set(context.targetValidationPolicy?.allowedOrigins ?? []);
				const rawMixedContent = await this.checkMixedContent(page);
				const mixedContent = rawMixedContent.filter((resourceUrl) => {
					try {
						return !allowedOrigins.has(new URL(resourceUrl).origin);
					} catch {
						return true;
					}
				});

				if (mixedContent.length > 0) {
					issues.push({
						id: `${this.metadata.name}-mixed-content`,
						scanner: this.metadata.name,
						severity: 'serious',
						category: 'security',
						scope: 'page',
						title: 'Mixed Content Detected',
						description: `Page loads ${mixedContent.length} insecure resource(s) over HTTP. This can compromise the security of HTTPS pages.`,
						helpUrl: 'https://developer.mozilla.org/en-US/docs/Web/Security/Mixed_content',
						howToFix:
							'Replace each http:// resource URL with a working https:// URL, or serve the resource from your HTTPS origin.',
						metadata: {
							resources: mixedContent.slice(0, 10),
							totalCount: mixedContent.length
						}
					});
				}

				rules.push(
					{
						ruleId: `${this.metadata.name}-mixed-content`,
						outcome: mixedContent.length ? 'fail' : 'pass'
					},
					{
						ruleId: `${this.metadata.name}-insecure-cookies`,
						outcome: 'inapplicable'
					}
				);

				return {
					pageId: pageEntry.id,
					url: pageEntry.url,
					path: pageEntry.path,
					success: true,
					finalUrl: targetURL,
					rules,
					issues,
					durationMs: Date.now() - startTime,
					startedAt: new Date(startTime).toISOString(),
					finishedAt: new Date().toISOString()
				};
			}

			let headers: Record<string, string>;
			let statusCode: number;
			let finalURL: string;
			let redirects: string[];

			if (context.navigationResponse) {
				headers = normalizeHeaders(context.navigationResponse.headers);
				statusCode = context.navigationResponse.status;
				finalURL = context.navigationResponse.url || targetURL;
				redirects = context.navigationResponse.redirectChain;
			} else {
				const fetched = await fetchWithValidatedRedirects(
					page,
					targetURL,
					context.targetValidationPolicy ?? { allowedOrigins: [] }
				);
				try {
					headers = normalizeHeaders(fetched.response.headers());
					statusCode = fetched.response.status();
					finalURL = fetched.finalURL;
					redirects = fetched.redirects;
				} finally {
					if (typeof fetched.response.dispose === 'function') {
						await fetched.response.dispose().catch(() => undefined);
					}
				}
			}

			const isHttps = (() => {
				try {
					return new URL(finalURL).protocol === 'https:';
				} catch {
					return false;
				}
			})();

			const { presentHeaders, missingHeaders } = this.evaluateSecurityHeaders(
				headers,
				isHttps,
				rules,
				issues
			);

			const mixedContent = isHttps ? await this.checkMixedContent(page) : [];
			if (mixedContent.length > 0) {
				issues.push({
					id: `${this.metadata.name}-mixed-content`,
					scanner: this.metadata.name,
					severity: 'serious',
					category: 'security',
					scope: 'page',
					title: 'Mixed Content Detected',
					description: `Page loads ${mixedContent.length} insecure resource(s) over HTTP. This can compromise the security of HTTPS pages.`,
					helpUrl: 'https://developer.mozilla.org/en-US/docs/Web/Security/Mixed_content',
					howToFix:
						'Replace each http:// resource URL with a working https:// URL, or serve the resource from your HTTPS origin.',
					metadata: {
						resources: mixedContent.slice(0, 10),
						totalCount: mixedContent.length
					}
				});
			}

			const insecureCookies = this.checkCookieSecurity(headers);
			if (insecureCookies.length > 0) {
				issues.push({
					id: `${this.metadata.name}-insecure-cookies`,
					scanner: this.metadata.name,
					severity: 'moderate',
					category: 'security',
					scope: 'origin',
					title: 'Insecure Cookie Configuration',
					description: `Found ${insecureCookies.length} cookie(s) without recommended security flags (Secure, SameSite).`,
					helpUrl: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Cookies#security',
					howToFix:
						'For cookies on HTTPS, send Set-Cookie: name=value; Secure; SameSite=Lax; Path=/. Add HttpOnly for session cookies that JavaScript does not need. Cross-site cookies need SameSite=None; Secure.',
					metadata: {
						cookies: insecureCookies
					}
				});
			}

			rules.push(
				{
					ruleId: `${this.metadata.name}-mixed-content`,
					outcome: !isHttps ? 'inapplicable' : mixedContent.length ? 'fail' : 'pass'
				},
				{
					ruleId: `${this.metadata.name}-insecure-cookies`,
					outcome: insecureCookies.length ? 'fail' : 'pass'
				}
			);
			logger.info('Security scan complete', {
				url: pageEntry.url,
				finalURL,
				redirects: redirects.length,
				issues: issues.length,
				statusCode
			});

			const securityHeadersSnapshot: PageSecuritySnapshot = {
				statusCode,
				presentHeaders,
				missingHeaders
			};

			return {
				pageId: pageEntry.id,
				url: pageEntry.url,
				path: pageEntry.path,
				success: true,
				finalUrl: finalURL,
				securityHeaders: securityHeadersSnapshot,
				rules:
					statusCode >= 400 ? rules.map((rule) => ({ ...rule, outcome: 'error' as const })) : rules,
				issues,
				durationMs: Date.now() - startTime,
				startedAt: new Date(startTime).toISOString(),
				finishedAt: new Date().toISOString()
			};
		} catch (error) {
			logger.error('Security scan failed', {
				url: pageEntry.url,
				error: error instanceof Error ? error.message : String(error)
			});
			return this.createErrorResult(
				pageEntry,
				startTime,
				error instanceof Error ? error.message : String(error)
			);
		}
	}

	private evaluateSecurityHeaders(
		headers: Record<string, string>,
		isHttps: boolean,
		rules: NonNullable<PageScanResult['rules']>,
		issues: Issue[]
	): { presentHeaders: Record<string, string>; missingHeaders: string[] } {
		const headerKeys = new Set(Object.keys(headers));
		const presentHeaders: Record<string, string> = {};
		const missingHeaders: string[] = [];
		const hasCspFrameAncestors = /(?:^|;)\s*frame-ancestors\s+[^;]+/i.test(
			headers['content-security-policy'] ?? ''
		);

		for (const check of SECURITY_HEADERS) {
			const headerName = check.name.toLowerCase();
			const hasHeader = headerKeys.has(headerName);
			const headerValue = headers[headerName];

			if (hasHeader && headerValue !== undefined) {
				presentHeaders[headerName] = headerValue;
			}

			if (headerName === 'strict-transport-security' && !isHttps) {
				rules.push(
					{ ruleId: `${this.metadata.name}-missing-${check.name}`, outcome: 'inapplicable' },
					{ ruleId: `${this.metadata.name}-invalid-${check.name}`, outcome: 'inapplicable' }
				);
				continue;
			}

			if (headerName === 'x-frame-options' && hasCspFrameAncestors) {
				rules.push(
					{ ruleId: `${this.metadata.name}-missing-${check.name}`, outcome: 'pass' },
					{ ruleId: `${this.metadata.name}-invalid-${check.name}`, outcome: 'pass' }
				);
				continue;
			}

			if (!hasHeader) {
				missingHeaders.push(headerName);
			}

			const isInvalid =
				hasHeader && Boolean(check.validator && !check.validator(headerValue ?? ''));
			rules.push(
				{
					ruleId: `${this.metadata.name}-missing-${check.name}`,
					outcome: hasHeader ? 'pass' : 'fail'
				},
				{
					ruleId: `${this.metadata.name}-invalid-${check.name}`,
					outcome: !hasHeader ? 'inapplicable' : isInvalid ? 'fail' : 'pass'
				}
			);
			if (!hasHeader) {
				issues.push(this.createIssue(check, 'missing'));
			} else if (isInvalid) {
				issues.push(this.createIssue(check, 'invalid', headerValue));
			}
		}

		return { presentHeaders, missingHeaders };
	}

	private createIssue(check: SecurityHeader, type: 'missing' | 'invalid', value?: string): Issue {
		const id =
			type === 'missing'
				? `${this.metadata.name}-missing-${check.name}`
				: `${this.metadata.name}-invalid-${check.name}`;

		const title = type === 'missing' ? check.title : `Invalid ${check.name} Header`;

		const description =
			type === 'missing'
				? check.description
				: `Header present but has invalid value: "${value}". ${check.description}`;

		return {
			id,
			scanner: this.metadata.name,
			severity: check.severity,
			category: 'security-headers',
			scope: 'origin',
			title,
			description,
			helpUrl: check.helpUrl,
			...(HEADER_FIXES[check.name] ? { howToFix: HEADER_FIXES[check.name] } : {}),
			remediation: buildHeaderRemediation(check),
			metadata: {
				headerName: check.name,
				...(value && { headerValue: value })
			}
		};
	}

	private async checkMixedContent(page: Page): Promise<string[]> {
		return page.evaluate(() => {
			const insecureResources = new Set<string>();
			const recordIfHttp = (rawUrl: string | null | undefined) => {
				if (!rawUrl) {
					return;
				}
				const trimmed = rawUrl.trim();
				if (trimmed.toLowerCase().startsWith('http://')) {
					insecureResources.add(trimmed);
				}
			};
			const recordSrcsetIfHttp = (rawSrcset: string | null | undefined) => {
				if (!rawSrcset) {
					return;
				}
				for (const candidate of rawSrcset.split(',')) {
					const firstToken = candidate.trim().split(/\s+/)[0];
					recordIfHttp(firstToken);
				}
			};

			for (const el of document.querySelectorAll('img')) {
				recordIfHttp(el.getAttribute('src'));
				recordSrcsetIfHttp(el.getAttribute('srcset'));
			}

			for (const el of document.querySelectorAll('script[src]')) {
				recordIfHttp(el.getAttribute('src'));
			}

			for (const el of document.querySelectorAll('link[rel][href]')) {
				const relTokens = (el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
				if (relTokens.includes('stylesheet')) {
					recordIfHttp(el.getAttribute('href'));
				}
			}

			for (const el of document.querySelectorAll(
				'iframe[src], video[src], audio[src], source[src], embed[src]'
			)) {
				recordIfHttp(el.getAttribute('src'));
			}

			for (const el of document.querySelectorAll('source[srcset]')) {
				recordSrcsetIfHttp(el.getAttribute('srcset'));
			}

			for (const el of document.querySelectorAll('object[data]')) {
				recordIfHttp(el.getAttribute('data'));
			}

			return Array.from(insecureResources);
		});
	}

	private checkCookieSecurity(
		headers: Record<string, string>
	): { name: string; issues: string[] }[] {
		const setCookieHeaders = Object.entries(headers)
			.filter(([k]) => k.toLowerCase() === 'set-cookie')
			.flatMap(([, v]) => v.split('\n'));

		const insecureCookies: { name: string; issues: string[] }[] = [];

		for (const cookie of setCookieHeaders) {
			if (!cookie) {
				continue;
			}
			const parts = cookie.split(';').map((p) => p.trim().toLowerCase());
			const [rawName] = cookie.split('=');
			const cookieName = (rawName ?? '').trim();
			const issues: string[] = [];

			if (!parts.some((p) => p === 'secure')) {
				issues.push('Missing Secure flag');
			}
			const sameSiteParts = parts.filter((p) => p.startsWith('samesite='));
			const hasBareSameSite = parts.some((p) => p === 'samesite');
			if (sameSiteParts.length === 0 && !hasBareSameSite) {
				issues.push('Missing SameSite attribute');
			} else {
				const lastSameSite = sameSiteParts[sameSiteParts.length - 1];
				const sameSiteValue = lastSameSite?.slice('samesite='.length).trim() ?? '';
				if (sameSiteValue !== 'strict' && sameSiteValue !== 'lax' && sameSiteValue !== 'none') {
					issues.push(`Invalid SameSite attribute (${sameSiteValue || 'empty'})`);
				}
			}

			if (issues.length > 0) {
				insecureCookies.push({ name: cookieName, issues });
			}
		}

		return insecureCookies;
	}

	private createErrorResult(
		pageEntry: { id: string; url: string; path?: string },
		startTime: number,
		error: string
	): PageScanResult {
		return {
			pageId: pageEntry.id,
			url: pageEntry.url,
			success: false,
			issues: [],
			durationMs: Date.now() - startTime,
			startedAt: new Date(startTime).toISOString(),
			finishedAt: new Date().toISOString(),
			error,
			...(pageEntry.path !== undefined ? { path: pageEntry.path } : {})
		};
	}
}
