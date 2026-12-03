import { SEO_FIXES } from '../fix-guidance';
import { escapeHtmlAttr, escapeHtmlText, htmlRemediation } from '../remediation';
import type { SEOCheck } from '../types';

export const META_CHECKS: SEOCheck[] = [
	{
		id: 'missing-title',
		title: 'Missing Page Title',
		severity: 'critical',
		category: 'meta',
		helpUrl: 'https://moz.com/learn/seo/title-tag',
		check: (data) => {
			if (!data.title) {
				const h1 = data.headings.find((h) => h.level === 1 && h.text.trim())?.text.trim();
				const suggested = h1 ? `${h1} | Site Name` : 'Descriptive Page Title | Site Name';
				return {
					passed: false,
					message:
						'Page is missing a title tag. Title tags are crucial for SEO and user experience.',
					scope: 'page',
					remediation: htmlRemediation({
						summary: SEO_FIXES['missing-title'] ?? 'Add a unique <title> inside <head>.',
						beforeCode: '<head>\n  <!-- Missing <title> -->\n</head>',
						afterCode: `<head>\n  <title>${escapeHtmlText(suggested)}</title>\n</head>`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'title-length',
		title: 'Title Tag Length',
		severity: 'minor',
		category: 'meta',
		helpUrl: 'https://moz.com/learn/seo/title-tag',
		check: (data) => {
			if (!data.title) {
				return null;
			}

			const len = data.title.length;
			if (len < 30) {
				return {
					passed: false,
					message: `Title is too short (${len} characters). Recommended: 50-60 characters.`,
					details: { length: len, recommended: '50-60' },
					scope: 'page',
					remediation: htmlRemediation({
						summary: SEO_FIXES['title-length'] ?? 'Expand the <title> to ~50-60 characters.',
						beforeCode: `<title>${escapeHtmlText(data.title)}</title>`,
						afterCode: `<title>${escapeHtmlText(data.title)} — Detailed Topic | Site Name</title>`
					})
				};
			}

			if (len > 60) {
				const trimmed = `${data.title.slice(0, 57).trimEnd()}...`;
				return {
					passed: false,
					message: `Title is too long (${len} characters). It may be truncated in search results. Recommended: 50-60 characters.`,
					details: { length: len, recommended: '50-60' },
					scope: 'page',
					remediation: htmlRemediation({
						summary: SEO_FIXES['title-length'] ?? 'Shorten the <title> to ~50-60 characters.',
						beforeCode: `<title>${escapeHtmlText(data.title)}</title>`,
						afterCode: `<title>${escapeHtmlText(trimmed)}</title>`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'missing-description',
		title: 'Missing Meta Description',
		severity: 'serious',
		category: 'meta',
		helpUrl: 'https://moz.com/learn/seo/meta-description',
		check: (data) => {
			if (!data.description) {
				const topic = data.title ?? data.headings[0]?.text ?? data.url;
				return {
					passed: false,
					message:
						'Page is missing a meta description. This affects click-through rates from search results.',
					scope: 'page',
					remediation: htmlRemediation({
						summary: SEO_FIXES['missing-description'] ?? 'Add a <meta name="description"> tag.',
						beforeCode: '<head>\n  <!-- Missing meta description -->\n</head>',
						afterCode: `<head>\n  <meta name="description" content="Learn about ${escapeHtmlAttr(topic)} and explore key details, features, and resources on this page.">\n</head>`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'description-length',
		title: 'Meta Description Length',
		severity: 'minor',
		category: 'meta',
		helpUrl: 'https://moz.com/learn/seo/meta-description',
		check: (data) => {
			if (!data.description) {
				return null;
			}

			const len = data.description.length;
			if (len < 70) {
				return {
					passed: false,
					message: `Meta description is too short (${len} characters). Recommended: 120-160 characters.`,
					details: { length: len, recommended: '120-160' },
					scope: 'page',
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['description-length'] ?? 'Provide a ~120-160 character meta description.',
						beforeCode: `<meta name="description" content="${escapeHtmlAttr(data.description)}">`,
						afterCode: `<meta name="description" content="${escapeHtmlAttr(data.description)} Summarize the key benefit and what visitors will find on this page.">`
					})
				};
			}

			if (len > 160) {
				const concise = `${data.description.slice(0, 155).trimEnd()}.`;
				return {
					passed: false,
					message: `Meta description is too long (${len} characters). It may be truncated. Recommended: 120-160 characters.`,
					details: { length: len, recommended: '120-160' },
					scope: 'page',
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['description-length'] ??
							'Keep the meta description within ~120-160 characters.',
						beforeCode: `<meta name="description" content="${escapeHtmlAttr(data.description)}">`,
						afterCode: `<meta name="description" content="${escapeHtmlAttr(concise)}">`
					})
				};
			}

			return { passed: true, message: '' };
		}
	}
];
