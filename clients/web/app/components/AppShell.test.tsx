import { render, screen, within } from '@testing-library/react';
import { createRoutesStub } from 'react-router';
import { describe, expect, it } from 'vitest';

import { AppShell } from './AppShell';

function renderShell(props: Partial<Parameters<typeof AppShell>[0]> = {}) {
	const Stub = createRoutesStub([
		{
			path: '/',
			Component: () => (
				<AppShell breadcrumbs={[{ label: 'Report' }]} {...props}>
					<main id="main">content</main>
				</AppShell>
			)
		}
	]);
	return render(<Stub />);
}

describe('AppShell', () => {
	it('keeps every primary destination on every app screen', () => {
		renderShell();
		const nav = within(screen.getByRole('navigation', { name: 'Primary' }));
		expect(nav.getByRole('link', { name: 'New scan' }).getAttribute('href')).toBe('/playground');
		expect(nav.getByRole('link', { name: 'Projects' }).getAttribute('href')).toBe('/projects');
		expect(nav.getByRole('link', { name: 'Sample report' }).getAttribute('href')).toBe('/demo');
	});

	it('marks the current section and the current page', () => {
		renderShell({
			section: 'projects',
			breadcrumbs: [{ label: 'Projects', to: '/projects' }, { label: 'My site' }]
		});
		const nav = within(screen.getByRole('navigation', { name: 'Primary' }));
		expect(nav.getByRole('link', { name: 'Projects' }).getAttribute('aria-current')).toBe('page');
		expect(nav.getByRole('link', { name: 'New scan' }).getAttribute('aria-current')).toBeNull();

		const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
		expect(crumbs.getByRole('link', { name: 'Projects' })).toBeTruthy();
		expect(crumbs.getByText('My site').getAttribute('aria-current')).toBe('page');
	});

	it('shows page actions in the top bar', () => {
		renderShell({ actions: <button type="button">Export</button> });
		expect(within(screen.getByRole('banner')).getByRole('button', { name: 'Export' })).toBeTruthy();
	});
});
