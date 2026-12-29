import { render, screen, within } from '@testing-library/react';
import { createRoutesStub } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { useScanStatus } from '../lib/hooks/useScanMonitor';
import type { ScanResult } from '../lib/types/scan';
import Scan from './scan';
import { scannerLabel } from '../lib/report';

vi.mock('../lib/hooks/useScanMonitor', () => ({ useScanStatus: vi.fn() }));

function renderScanning(
	scannerStatuses?: ScanResult['scanner_statuses'],
	transport: ReturnType<typeof useScanStatus>['transport'] = 'streaming'
) {
	vi.mocked(useScanStatus).mockReturnValue({
		status: 'scanning',
		result: {
			id: 'test-scan',
			state: 'SCANNING',
			created_at: '2026-10-02T00:00:00Z',
			updated_at: '2026-10-02T00:00:00Z',
			expected_scanners: ['axe', 'lighthouse'],
			remaining_scanners: ['axe', 'lighthouse'],
			...(scannerStatuses ? { scanner_statuses: scannerStatuses } : {})
		},
		elapsed: 5,
		logs: [],
		transport,
		error: null,
		retry: vi.fn()
	});
	const Routes = createRoutesStub([{ path: '/scan/:id', Component: Scan }]);
	render(<Routes initialEntries={['/scan/test-scan']} />);
}

function channel(name: string) {
	const row = screen.getByText(name).closest('.ch');
	if (!(row instanceof HTMLElement)) throw new Error(`Missing scanner row: ${name}`);
	return within(row);
}

describe('scanner launch status', () => {
	it('shows a durably pending scanner as waiting while another scanner runs', () => {
		renderScanning({
			axe: { state: 'running', pages_scanned: 1, total_pages: 3, violations: 0 },
			lighthouse: { state: 'pending', pages_scanned: 0, total_pages: 3, violations: 0 }
		});
		expect(channel('Lighthouse').getByText('Waiting')).toBeTruthy();
		expect(channel(scannerLabel('axe')).getByText('Running')).toBeTruthy();
		expect(channel(scannerLabel('axe')).getByText('Page progress: 1 of 3')).toBeTruthy();
	});

	it('retains the running fallback for older snapshots without scanner states', () => {
		renderScanning();
		expect(channel('Lighthouse').getByText('Running')).toBeTruthy();
	});

	it('moves the overall bar with page progress, not only settled scanners', () => {
		renderScanning({
			axe: { state: 'running', pages_scanned: 1, total_pages: 3, violations: 0 },
			lighthouse: { state: 'pending', pages_scanned: 0, total_pages: 3, violations: 0 }
		});
		// One of three pages for one of two scanners: a sixth of the work.
		const bar = screen.getByRole('progressbar', { name: 'Overall scan progress' });
		expect(bar.getAttribute('aria-valuenow')).toBe('17');
	});
});

describe('completed scanner rows', () => {
	it('shows duration, page count and issue count when a scanner finishes', () => {
		renderScanning({
			axe: {
				state: 'completed',
				pages_scanned: 12,
				total_pages: 12,
				violations: 60,
				total_ms: 17700
			},
			lighthouse: { state: 'running', pages_scanned: 1, total_pages: 12, violations: 0 }
		});
		expect(channel(scannerLabel('axe')).getByText(/Complete in 17\.7s/)).toBeTruthy();
		expect(channel(scannerLabel('axe')).getAllByText('60 issues').length).toBeGreaterThan(0);
	});
});

describe('live updates', () => {
	it('says so while the stream reconnects', () => {
		renderScanning(undefined, 'reconnecting');
		expect(screen.getByText('Reconnecting…')).toBeTruthy();
	});
});

describe('queued scan', () => {
	function renderQueued(queuePosition: number) {
		vi.mocked(useScanStatus).mockReturnValue({
			status: 'pending',
			result: {
				id: 'test-scan',
				state: 'PENDING',
				queue_position: queuePosition,
				created_at: '2026-10-02T00:00:00Z',
				updated_at: '2026-10-02T00:00:00Z',
				expected_scanners: ['axe', 'lighthouse'],
				remaining_scanners: ['axe', 'lighthouse']
			},
			elapsed: 5,
			logs: [],
			transport: 'streaming',
			error: null,
			retry: vi.fn()
		});
		const Routes = createRoutesStub([{ path: '/scan/:id', Component: Scan }]);
		render(<Routes initialEntries={['/scan/test-scan']} />);
	}

	it('says how many scans start first', () => {
		renderQueued(2);
		expect(screen.getByText('Queued, 2 ahead')).toBeTruthy();
		expect(screen.getByRole('heading', { name: 'Waiting in the queue' })).toBeTruthy();
		expect(screen.getByText('Queued')).toBeTruthy();
	});

	it('says when the scan is next', () => {
		renderQueued(0);
		expect(screen.getByText('Queued, next in line')).toBeTruthy();
	});
});

describe('cancelled scan', () => {
	it('renders cancelled heading and status pill instead of running', () => {
		vi.mocked(useScanStatus).mockReturnValue({
			status: 'cancelled',
			result: {
				id: 'cancelled-scan',
				state: 'CANCELLED',
				created_at: '2026-10-02T00:00:00Z',
				updated_at: '2026-10-02T00:00:05Z',
				expected_scanners: ['axe'],
				remaining_scanners: ['axe']
			},
			elapsed: 5,
			logs: [],
			transport: 'idle',
			error: null,
			retry: vi.fn()
		});
		const Routes = createRoutesStub([{ path: '/scan/:id', Component: Scan }]);
		render(<Routes initialEntries={['/scan/cancelled-scan']} />);

		expect(screen.getByRole('heading', { name: 'Scan cancelled' })).toBeTruthy();
		expect(screen.getByText('Cancelled')).toBeTruthy();
		expect(screen.queryByText('Running')).toBeNull();
		expect(screen.getByRole('link', { name: 'Back to playground' })).toBeTruthy();
	});
});
