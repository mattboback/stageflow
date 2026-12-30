import { fireEvent, render, screen } from '@testing-library/react';
import { createRoutesStub } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { loadAllScansFixture } from '../../test/load-fixture';
import { ReportView, type ReportViewProps } from './ReportView';

function renderView(overrides: Partial<ReportViewProps> = {}, entry = '/') {
	const Stub = createRoutesStub([
		{
			path: '/',
			Component: () => (
				<ReportView
					jobId="job"
					report={null}
					screenshots={[]}
					status="complete"
					error={null}
					toolbar={null}
					comparisonPanel={null}
					artifactsPanel={null}
					{...overrides}
				/>
			)
		}
	]);
	return render(<Stub initialEntries={[entry]} />);
}

describe('ReportView acquisition states', () => {
	it('announces unavailable reports and exposes report retry', () => {
		const retry = vi.fn();
		renderView({ reportError: 'Report fetch failed: 500', onRetryReport: retry });
		expect(screen.getByRole('alert').textContent).toContain('Report unavailable');
		expect(screen.queryByText('Preparing report…')).toBeNull();
		fireEvent.click(screen.getByRole('button', { name: 'Retry loading report' }));
		expect(retry).toHaveBeenCalledOnce();
	});
	it('keeps preparing while the report is not ready', () => {
		renderView();
		expect(screen.getByRole('heading', { name: 'Preparing report…' })).toBeTruthy();
		expect(screen.queryByRole('alert')).toBeNull();
	});
	it.each(['failed', 'cancelled'] as const)('preserves the %s job state', (status) => {
		renderView({ status, error: 'Job stopped', reportError: 'Report fetch failed' });
		expect(
			screen.getByRole('heading', { name: status === 'failed' ? 'Scan failed' : 'Scan cancelled' })
		).toBeTruthy();
		expect(screen.queryByText('Report unavailable')).toBeNull();
	});
	it('shows an archived report even when live retrieval failed', () => {
		renderView({ report: loadAllScansFixture(), reportError: 'Live report unavailable' });
		expect(screen.queryByText('Report unavailable')).toBeNull();
		expect(screen.getAllByRole('tab').length).toBeGreaterThan(0);
	});
	it('offers Retry connection when status acquisition fails', () => {
		const retryStatus = vi.fn();
		renderView({ status: 'error', error: 'Network down', onRetryStatus: retryStatus });
		expect(screen.getByRole('heading', { name: 'Unable to load scan status' })).toBeTruthy();
		fireEvent.click(screen.getByRole('button', { name: 'Retry connection' }));
		expect(retryStatus).toHaveBeenCalledOnce();
	});
	it('keeps Lighthouse is-crawlable in Fix these first when no SEO section exists', () => {
		const base = loadAllScansFixture();
		const report = {
			...base,
			scanners: [{ id: 'lighthouse', status: 'success' as const }],
			pages: [{ id: 'p1', url: 'https://example.com/login', issueCount: 1, durationMs: 10 }],
			issues: [
				{
					id: 'lh-crawl',
					scanner: 'lighthouse',
					ruleId: 'is-crawlable',
					severity: 'serious' as const,
					title: 'Page is blocked from indexing',
					description: 'Blocked.',
					pageId: 'p1',
					pageUrl: 'https://example.com/login',
					elementCount: 0
				}
			]
		};
		renderView({ report });
		expect(screen.queryByRole('tab', { name: 'SEO & Previews' })).toBeNull();
		expect(screen.getByRole('heading', { name: 'Fix these first' })).toBeTruthy();
		expect(screen.getAllByText('Page is blocked from indexing').length).toBeGreaterThan(0);
	});
});

describe('report source address', () => {
	it('keeps real report sources clickable by default', () => {
		const report = loadAllScansFixture();
		report.meta.baseUrl = 'https://example.com/';
		renderView({ report });
		expect(screen.getByRole('link', { name: 'https://example.com/ ↗' }).getAttribute('href')).toBe(
			'https://example.com/'
		);
	});

	it('labels an example source without linking to a fictional website', () => {
		const report = loadAllScansFixture();
		report.meta.baseUrl = 'https://sample.stageflow.org/';
		renderView({ report, sourceUrlMode: 'label' });
		expect(screen.getByText('Example site · https://sample.stageflow.org/')).toBeTruthy();
		expect(screen.queryByRole('link', { name: /https:\/\/sample\.stageflow\.org/ })).toBeNull();
	});
});

describe('report links', () => {
	const report = loadAllScansFixture();
	const pageId = report.pages[0]!.id;

	it.each([
		['/', 'overview'],
		// Saved before the tabs were split: both named what is now the landing tab.
		['/?section=overview', 'overview'],
		['/?section=review', 'overview'],
		// A bare page id has always opened that page's screenshot.
		[`/?page=${pageId}`, 'visual'],
		['/?section=visual', 'visual'],
		[`/?section=issues&page=${pageId}`, 'issues'],
		['/?section=artifacts', 'artifacts'],
		['/?section=unknown', 'overview']
	])('%s opens the %s tab', (entry, section) => {
		const { container } = renderView({ report }, entry);
		expect(container.querySelector(`#report-tab-${section}`)?.getAttribute('aria-selected')).toBe(
			'true'
		);
		expect(container.querySelector(`#report-panel-${section}`)).toBeTruthy();
	});

	it('returns to Overview from a page without falling back into Visual review', () => {
		const { container } = renderView({ report }, `/?page=${pageId}`);
		fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
		expect(container.querySelector('#report-panel-overview')).toBeTruthy();
	});
});
