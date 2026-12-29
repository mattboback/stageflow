import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { loadAllScansFixture } from '../../test/load-fixture';
import { googlebotNoindexState, seoCSV, seoDashboard } from '../../lib/report/seo-dashboard';
import { isUnifiedReport } from '../../lib/report-validation';
import type { IssueDetail, UnifiedReport } from '../../lib/types/unified-report';
import { SeoDashboard } from './SeoDashboard';

function sample(): UnifiedReport {
	const pages = ['/a', '/b', '/subcontractors/login'].map((path, i) => ({
		id: String(i),
		url: 'https://example.test' + path,
		issueCount: 1,
		durationMs: 10,
		seo: {
			statusCode: 200,
			googlebotAllowed: true,
			googlebotNoindex: i === 2,
			inSitemap: i === 0,
			sitemapGap: i === 1,
			canonical: 'https://example.test' + path
		}
	}));
	const issues: IssueDetail[] = pages.map((p) => ({
		id: 'issue' + p.id,
		ruleId: p.id === '2' ? 'seo-noindex-detected' : 'seo-invalid-canonical',
		title: p.id === '2' ? 'Account restriction' : 'Repair canonical',
		pageId: p.id,
		pageUrl: p.url,
		description: 'Finding',
		scanner: 'seo',
		elementCount: 0,
		severity: 'serious'
	}));
	return { ...loadAllScansFixture(), pages, issues, scanners: [{ id: 'seo', status: 'success' }] };
}
describe('SEO dashboard', () => {
	it('sorts, filters and opens evidence, including new and account restrictions', () => {
		const report = sample(),
			onIssueSelect = vi.fn(),
			onSelectPage = vi.fn();
		render(
			<SeoDashboard
				report={report}
				onIssueSelect={onIssueSelect}
				onSelectPage={onSelectPage}
				newIssueIds={new Set(['issue0'])}
			/>
		);
		expect(screen.getByText('Repair canonical · New')).toBeTruthy();
		expect(screen.getByText('2 URLs')).toBeTruthy();
		expect(screen.getByText('Review separately')).toBeTruthy();
		fireEvent.click(screen.getByText(/Account page findings/));
		fireEvent.click(screen.getByText('Account restriction'));
		fireEvent.click(screen.getByRole('button', { name: /login ↗/ }));
		expect(onIssueSelect).toHaveBeenCalledWith(report.issues[2]);
		const table = within(screen.getByRole('table'));
		fireEvent.click(table.getByText('Page URL'));
		fireEvent.click(table.getByText('Page URL'));
		expect(table.getAllByRole('row')[1]?.textContent).toContain('/login');
		fireEvent.click(screen.getByRole('button', { name: /Sitemap gaps/ }));
		expect(table.getAllByRole('row')).toHaveLength(2);
		fireEvent.click(table.getByText('https://example.test/b'));
		expect(onSelectPage).toHaveBeenCalledWith('1');
		fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'missing' } });
		expect(screen.getByText('Reset filters')).toBeTruthy();
	});
	it('ranks shared schema fixes by their reported reach and separates sites', () => {
		const report = sample();
		const shared: IssueDetail = {
			...report.issues[0]!,
			id: 'shared',
			scanner: 'schema-seo',
			scope: 'origin',
			ruleId: 'schema-seo-localbusiness-address',
			scannerData: { affectedPagesCount: 12 }
		};
		report.issues.push(shared, {
			...shared,
			id: 'second',
			pageUrl: 'https://other.example/',
			scannerData: { affectedPagesCount: 1 }
		});
		expect(seoDashboard(report).fixes.map((g) => g.count)).toEqual([12, 2, 1]);
	});
	it('preserves unknowns, excludes staging exceptions and escapes CSV cells', () => {
		const report = sample();
		const page = report.pages[0]!;
		page.seo = {
			robots: '=HYPERLINK("a,b")',
			title: 'A title',
			description: 'A description',
			headings: [{ level: 1, text: 'A heading' }]
		};
		report.assessment = {
			profile: 'staging',
			policyVersion: 'test',
			actionable: 2,
			expected: 1,
			needsReview: 0,
			dispositionByIssue: { issue2: 'expected' }
		};
		const data = seoDashboard(report);
		expect(data.review).toHaveLength(0);
		expect(data.rows[0]?.crawl).toBe('Unknown');
		expect(data.rows[0]?.coverage).toContain('unknown');
		expect(seoCSV(data.rows)).toContain(`"'=HYPERLINK(""a,b"")"`);
		expect(seoCSV(data.rows)).toContain('"A title","A description","A heading","Repair canonical"');
		expect(isUnifiedReport(report)).toBe(true);
		expect(
			isUnifiedReport({ ...report, pages: [{ ...page, seo: { coverageNotes: 'bad' } }] })
		).toBe(false);
		expect(googlebotNoindexState({ googlebotNoindex: false, robots: 'noindex' })).toBe(false);
		expect(googlebotNoindexState({ robots: 'noindex, nofollow' })).toBe(true);
		expect(googlebotNoindexState({ robots: 'index, follow' })).toBeUndefined();
		expect(googlebotNoindexState({ robots: 'bingbot: noindex' })).toBeUndefined();
	});

	it('reports canonical as None when an SEO snapshot has no canonical tag and Unknown without a snapshot', () => {
		const report = sample();
		report.issues = [];
		report.pages[0]!.seo = { title: 'Captured page' };
		delete report.pages[1]!.seo;
		const data = seoDashboard(report);
		expect(data.rows[0]?.canonical).toBe('None');
		expect(data.rows[1]?.canonical).toBe('Unknown');
	});
});
