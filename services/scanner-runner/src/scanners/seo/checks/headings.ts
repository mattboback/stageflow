import { SEO_FIXES } from '../fix-guidance';
import { buildCheckNodes, escapeHtmlText, htmlRemediation } from '../remediation';
import type { HeadingData, SEOCheck } from '../types';

export const HEADING_CHECKS: SEOCheck[] = [
	{
		id: 'missing-h1',
		title: 'Missing H1 Heading',
		severity: 'serious',
		category: 'headings',
		helpUrl: 'https://moz.com/learn/seo/headings',
		check: (data) => {
			const h1s = data.headings.filter((h) => h.level === 1);
			if (h1s.length === 0) {
				const topic = data.title ?? 'Primary Page Heading';
				return {
					passed: false,
					message: 'Page is missing an H1 heading. Every page should have exactly one H1.',
					scope: 'page',
					remediation: htmlRemediation({
						summary: SEO_FIXES['missing-h1'] ?? 'Add a visible <h1> heading.',
						afterCode: `<h1>${escapeHtmlText(topic)}</h1>`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'multiple-h1',
		title: 'Multiple H1 Headings',
		severity: 'moderate',
		category: 'headings',
		helpUrl: 'https://moz.com/learn/seo/headings',
		check: (data) => {
			const h1s = data.headings.filter((h) => h.level === 1);
			if (h1s.length === 0) {
				return null;
			}
			if (h1s.length > 1) {
				const nodes = buildCheckNodes(h1s, SEO_FIXES['multiple-h1']);
				const firstText = h1s[0]?.text ?? '';
				const secondText = h1s[1]?.text ?? '';
				const first = firstText.length > 0 ? firstText : 'Primary Heading';
				const second = secondText.length > 0 ? secondText : 'Section Heading';
				return {
					passed: false,
					message: `Page has ${h1s.length} H1 headings. Best practice is to have exactly one H1.`,
					details: { h1s: h1s.map((h) => h.text) },
					...(nodes.length > 0 ? { nodes, scope: 'element' as const } : { scope: 'page' as const }),
					remediation: htmlRemediation({
						summary: SEO_FIXES['multiple-h1'] ?? 'Demote secondary <h1> headings to <h2>.',
						beforeCode: `<h1>${escapeHtmlText(first)}</h1>\n<h1>${escapeHtmlText(second)}</h1>`,
						afterCode: `<h1>${escapeHtmlText(first)}</h1>\n<h2>${escapeHtmlText(second)}</h2>`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'heading-hierarchy',
		title: 'Heading Hierarchy',
		severity: 'minor',
		category: 'headings',
		helpUrl: 'https://moz.com/learn/seo/headings',
		check: (data) => {
			if (data.headings.length < 2) {
				return null;
			}

			const skipped: HeadingData[] = [];
			let firstSkip: { prev: number; curr: number } | null = null;
			for (let i = 1; i < data.headings.length; i++) {
				const current = data.headings[i];
				const previous = data.headings[i - 1];
				if (current !== undefined && previous !== undefined && current.level > previous.level + 1) {
					skipped.push(current);
					firstSkip ??= { prev: previous.level, curr: current.level };
				}
			}

			if (firstSkip) {
				const nodes = buildCheckNodes(skipped, SEO_FIXES['heading-hierarchy']);
				const nextLevel = Math.min(6, firstSkip.prev + 1);
				return {
					passed: false,
					message: `Heading hierarchy skips levels (H${firstSkip.prev} followed by H${firstSkip.curr}). This may confuse screen readers and search engines.`,
					details: {
						headings: data.headings.slice(0, 10).map((h) => ({ level: h.level, text: h.text }))
					},
					...(nodes.length > 0 ? { nodes, scope: 'element' as const } : { scope: 'page' as const }),
					remediation: htmlRemediation({
						summary:
							SEO_FIXES['heading-hierarchy'] ?? 'Use sequential heading levels without skipping.',
						beforeCode: `<h${firstSkip.prev}>Section</h${firstSkip.prev}>\n<h${firstSkip.curr}>Subsection</h${firstSkip.curr}>`,
						afterCode: `<h${firstSkip.prev}>Section</h${firstSkip.prev}>\n<h${nextLevel}>Subsection</h${nextLevel}>`
					})
				};
			}

			return { passed: true, message: '' };
		}
	},
	{
		id: 'empty-headings',
		title: 'Empty Heading Elements',
		severity: 'moderate',
		category: 'headings',
		helpUrl: 'https://moz.com/learn/seo/headings',
		check: (data) => {
			if (data.headings.length === 0) {
				return null;
			}

			const empty = data.headings.filter((h) => h.isEmpty ?? h.text.trim().length === 0);
			if (empty.length > 0) {
				const nodes = buildCheckNodes(empty, SEO_FIXES['empty-headings']);
				const level = empty[0]?.level ?? 2;
				return {
					passed: false,
					message: `Found ${empty.length} empty heading element(s). Empty headings hurt document structure and accessibility.`,
					details: {
						count: empty.length,
						levels: empty.map((h) => `h${h.level}`)
					},
					...(nodes.length > 0 ? { nodes, scope: 'element' as const } : { scope: 'page' as const }),
					remediation: htmlRemediation({
						summary: SEO_FIXES['empty-headings'] ?? 'Provide text inside heading tags.',
						beforeCode: `<h${level}></h${level}>`,
						afterCode: `<h${level}>Descriptive Section Heading</h${level}>`
					})
				};
			}

			return { passed: true, message: '' };
		}
	}
];
