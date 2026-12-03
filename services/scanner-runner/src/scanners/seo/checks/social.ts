import { SEO_FIXES } from '../fix-guidance';
import {
	cleanCanonicalUrl,
	escapeHtmlAttr,
	htmlRemediation,
	normalizeUrlForComparison
} from '../remediation';
import type { SEOCheck } from '../types';

function validateSocialImageUrl(rawValue: string): string | null {
	const trimmed = rawValue.trim();
	if (!trimmed) {
		return 'URL is empty';
	}
	if (!/^https?:\/\//i.test(trimmed)) {
		return `relative or non-HTTP URL "${trimmed}" (social crawlers require absolute http(s):// URLs)`;
	}
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return `unsupported protocol "${parsed.protocol}"`;
		}
		return null;
	} catch {
		return `malformed URL "${trimmed}"`;
	}
}

export const SOCIAL_CHECKS: SEOCheck[] = [
	{
		id: 'missing-og-tags',
		title: 'Missing Open Graph Tags',
		severity: 'moderate',
		category: 'social',
		helpUrl: 'https://ogp.me/',
		check: (data) => {
			const required = ['og:title', 'og:description', 'og:image'];
			const missing = required.filter((tag) => !data.ogTags[tag]);
			if (missing.length > 0) {
				const origin = (() => {
					try {
						return new URL(data.url).origin;
					} catch {
						return 'https://example.com';
					}
				})();
				const ogTitle = data.ogTags['og:title'] ?? data.title ?? 'Page Title';
				const ogDesc =
					data.ogTags['og:description'] ?? data.description ?? 'Concise summary of this page.';
				const ogImage = data.ogTags['og:image'] ?? `${origin}/og-image.png`;

				return {
					passed: false,
					message: `Missing Open Graph tags: ${missing.join(', ')}. These improve social media sharing.`,
					details: { missing, present: Object.keys(data.ogTags) },
					scope: 'page',
					remediation: htmlRemediation({
						summary: SEO_FIXES['missing-og-tags'] ?? 'Add required Open Graph meta tags.',
						afterCode: [
							`<meta property="og:title" content="${escapeHtmlAttr(ogTitle)}">`,
							`<meta property="og:description" content="${escapeHtmlAttr(ogDesc)}">`,
							`<meta property="og:image" content="${escapeHtmlAttr(ogImage)}">`
						].join('\n')
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'invalid-social-image',
		title: 'Invalid Social Preview Image URL',
		severity: 'moderate',
		category: 'social',
		helpUrl: 'https://ogp.me/',
		check: (data) => {
			const ogImage = data.ogTags['og:image'];
			const twitterImage =
				data.twitterTags['twitter:image'] ?? data.twitterTags['twitter:image:src'];
			if (!ogImage && !twitterImage) {
				return null;
			}

			const problems: { tag: string; value: string; reason: string }[] = [];
			if (ogImage) {
				const err = validateSocialImageUrl(ogImage);
				if (err) {
					problems.push({ tag: 'og:image', value: ogImage, reason: err });
				}
			}
			if (twitterImage) {
				const err = validateSocialImageUrl(twitterImage);
				if (err) {
					problems.push({ tag: 'twitter:image', value: twitterImage, reason: err });
				}
			}

			const first = problems[0];
			if (first) {
				let resolvedAfter = 'https://example.com/og-image.png';
				try {
					resolvedAfter = new URL(first.value, data.url).toString();
				} catch {
					// keep default
				}
				const attrName = first.tag.startsWith('og:') ? 'property' : 'name';
				return {
					passed: false,
					message: `Invalid social preview image (${problems.map((p) => `${p.tag}: ${p.reason}`).join('; ')}).`,
					details: { problems },
					scope: 'page',
					remediation: htmlRemediation({
						summary: SEO_FIXES['invalid-social-image'] ?? 'Use an absolute https:// image URL.',
						beforeCode: `<meta ${attrName}="${first.tag}" content="${escapeHtmlAttr(first.value)}">`,
						afterCode: `<meta ${attrName}="${first.tag}" content="${escapeHtmlAttr(resolvedAfter)}">`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'incomplete-social-meta',
		title: 'Incomplete Social Sharing Metadata',
		severity: 'minor',
		category: 'social',
		helpUrl: 'https://ogp.me/',
		check: (data) => {
			const issues: string[] = [];
			const ogUrl = data.ogTags['og:url'];
			const ogType = data.ogTags['og:type'];
			const twitterCard = data.twitterTags['twitter:card'];

			if (!ogUrl) {
				issues.push('missing og:url');
			} else if (data.canonical) {
				const normOg = normalizeUrlForComparison(ogUrl, data.url);
				const normCanonical = normalizeUrlForComparison(data.canonical, data.url);
				if (normOg && normCanonical && normOg !== normCanonical) {
					issues.push(`og:url (${ogUrl}) does not match canonical (${data.canonical})`);
				}
			}

			if (!ogType) {
				issues.push('missing og:type');
			}
			if (!twitterCard) {
				issues.push('missing twitter:card');
			}

			if (issues.length > 0) {
				const preferredUrl = data.canonical
					? (normalizeUrlForComparison(data.canonical, data.url) ?? cleanCanonicalUrl(data.url))
					: cleanCanonicalUrl(data.url);
				return {
					passed: false,
					message: `Incomplete social metadata: ${issues.join(', ')}.`,
					details: { issues },
					scope: 'page',
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['incomplete-social-meta'] ??
							'Add og:url, og:type, and twitter:card inside <head>.',
						afterCode: [
							`<meta property="og:url" content="${escapeHtmlAttr(preferredUrl)}">`,
							`<meta property="og:type" content="${escapeHtmlAttr(ogType && ogType.length > 0 ? ogType : 'website')}">`,
							`<meta name="twitter:card" content="${escapeHtmlAttr(twitterCard && twitterCard.length > 0 ? twitterCard : 'summary_large_image')}">`
						].join('\n')
					})
				};
			}

			return { passed: true, message: '' };
		}
	}
];
