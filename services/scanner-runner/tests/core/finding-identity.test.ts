import { describe, expect, it } from 'vitest';
import {
	hasMultipleOrigins,
	stablePageId,
	issueFingerprint,
	occurrenceFingerprint
} from '../../src/core/finding-identity';
import { WebServerFormatter } from '../../src/core/web-server-formatter';
import { collectPageOverviewTargets } from '../../src/screenshots/axe/page-overview';

describe('finding identity', () => {
	it('compares deployments by case-sensitive path and query, ignoring fragments', () => {
		expect(stablePageId('https://preview.example/About?q=1#top')).toBe(
			stablePageId('https://live.example/About?q=1')
		);
		expect(stablePageId('https://live.example/About')).not.toBe(
			stablePageId('https://live.example/about')
		);
		expect(stablePageId('https://live.example/about?q=1')).not.toBe(
			stablePageId('https://live.example/about?q=2')
		);
	});
	it('keeps origins when a scan spans domains and stays independent of URL order', () => {
		const urls = ['https://a.example/about', 'https://b.example/about'];
		expect(hasMultipleOrigins(urls)).toBe(true);
		expect(urls.map((url) => stablePageId(url, hasMultipleOrigins(urls)))).toEqual(
			[...urls]
				.reverse()
				.map((url) => stablePageId(url, hasMultipleOrigins(urls)))
				.reverse()
		);
		expect(stablePageId(urls[0]!, true)).not.toBe(stablePageId(urls[1]!, true));
	});
	it('uses identical case-sensitive fingerprints for report issues and screenshot markers', () => {
		const [marker] = collectPageOverviewTargets(
			[{ id: 'image-alt', impact: 'serious', nodes: [{ target: ['#Logo'] }] }],
			5,
			{ scanner: 'axe', pageId: 'page-v2-root' }
		);
		expect(marker?.issueId).toBe(issueFingerprint('axe', 'image-alt', 'page-v2-root', '#Logo'));
		expect(issueFingerprint('axe', 'image-alt', 'page-v2-root', '#Logo')).not.toBe(
			issueFingerprint('axe', 'image-alt', 'page-v2-root', '#logo')
		);
		expect(occurrenceFingerprint('axe', 'image-alt', 'page-v2-root', ['#Logo'])).not.toBe(
			occurrenceFingerprint('axe', 'image-alt', 'page-v2-root', ['#logo'])
		);
	});

	it('disambiguates multi-frame target chains identically across WebServerFormatter and collectPageOverviewTargets', () => {
		const markers = collectPageOverviewTargets(
			[
				{ id: 'button-name', impact: 'serious', nodes: [{ target: ['iframe#a', '.btn-1'] }] },
				{ id: 'button-name', impact: 'serious', nodes: [{ target: ['iframe#a', '.btn-2'] }] }
			],
			10,
			{ scanner: 'axe', pageId: 'page-v2-root' }
		);

		expect(markers).toHaveLength(2);
		expect(markers[0]?.issueId).not.toBe(markers[1]?.issueId);

		const report = new WebServerFormatter().format(
			{
				version: '1.0.0',
				job_id: 'frame-id-job',
				base_url: 'https://example.com',
				pages: [{ id: 'page-v2-root', url: 'https://example.com/', path: '/' }]
			},
			{
				jobId: 'frame-id-job',
				scanner: 'axe',
				version: '1.0.0',
				totalPages: 1,
				pages: [
					{
						pageId: 'page-v2-root',
						url: 'https://example.com/',
						path: '/',
						success: true,
						durationMs: 10,
						startedAt: '2026-01-01T00:00:00.000Z',
						finishedAt: '2026-01-01T00:00:00.010Z',
						issues: [
							{
								id: 'button-name',
								scanner: 'axe',
								severity: 'serious',
								category: 'accessibility',
								title: 'Button name 1',
								description: 'Desc',
								metadata: { nodes: [{ target: ['iframe#a', '.btn-1'], selector: 'iframe#a' }] }
							},
							{
								id: 'button-name',
								scanner: 'axe',
								severity: 'serious',
								category: 'accessibility',
								title: 'Button name 2',
								description: 'Desc',
								metadata: { nodes: [{ target: ['iframe#a', '.btn-2'], selector: 'iframe#a' }] }
							}
						]
					}
				],
				summary: {
					totalIssues: 2,
					bySeverity: { critical: 0, serious: 2, moderate: 0, minor: 0, info: 0 },
					byCategory: { accessibility: 2 },
					pagesScanned: 1,
					pagesFailed: 0,
					pagesWithIssues: 1,
					avgDurationMs: 10
				},
				startedAt: '2026-01-01T00:00:00.000Z',
				completedAt: '2026-01-01T00:00:00.010Z',
				durationMs: 10
			},
			{ name: 'axe', version: '1.0.0', description: 'Axe' }
		);

		expect(report.issues[0]?.id).toBe(markers[0]?.issueId);
		expect(report.issues[1]?.id).toBe(markers[1]?.issueId);
		expect(report.issues[0]?.id).not.toBe(report.issues[1]?.id);
	});
});
