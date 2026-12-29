import { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';

import type { IssueDetail, PageSummary, UnifiedReport } from '../../lib/types/unified-report';
import { useScrollLock } from '../../lib/hooks/useScrollLock';
import { cycleTabFocus, focusableWithin } from '../../lib/utils/focus-trap';
import {
	ISSUE_SORTS,
	ISSUE_SORT_LABELS,
	filterIssues,
	formatCategoryLabel,
	groupIssuesByRule,
	isIssueSortKey,
	scannerLabel,
	sortIssues,
	type IssueSortKey
} from '../../lib/report';

import type { ReviewVerdict } from '../../lib/report/review-verdict';
import { IssueFilterSidebar } from './IssueFilterSidebar';
import { IssueGroupRow } from './IssueGroupRow';
import { IssueRowCard } from './IssueRowCard';

interface Props {
	report: UnifiedReport;
	activeScanner: string | null;
	activeSeverity: string | null;
	activePage: string | null;
	activeCategory: string | null;
	activeDomain?: string | null;
	activeDisposition?: string | null;
	activeVerdict?: string | null;
	searchQuery: string;
	sortKey: IssueSortKey;
	groupByRule: boolean;
	newIssueIds?: ReadonlySet<string> | undefined;
	newOnly?: boolean;
	onNewOnlyChange?: (next: boolean) => void;
	onScannerChange: (next: string | null) => void;
	onSeverityChange: (next: string | null) => void;
	onPageChange: (next: string | null) => void;
	onCategoryChange: (next: string | null) => void;
	onDomainChange?: ((next: string | null) => void) | undefined;
	onDispositionChange?: ((next: string | null) => void) | undefined;
	onVerdictChange?: ((next: string | null) => void) | undefined;
	onSearchChange: (next: string) => void;
	onSortChange: (next: IssueSortKey) => void;
	onGroupToggle: (next: boolean) => void;
	onClear: () => void;
	onIssueSelect?: (issue: IssueDetail) => void;
	getReviewVerdict?: ((issueId: string) => ReviewVerdict | null) | undefined;
}

const DISPOSITION_CHIP_LABELS: Record<string, string> = {
	actionable: 'Actionable',
	'needs-review': 'Needs review',
	expected: 'Expected'
};

const VERDICT_CHIP_LABELS: Record<string, string> = {
	unreviewed: 'Unreviewed',
	pass: 'Passed',
	fail: 'Verified fail'
};

export function IssuesView({
	report,
	activeScanner,
	activeSeverity,
	activePage,
	activeCategory,
	activeDomain = null,
	activeDisposition = null,
	activeVerdict = null,
	searchQuery,
	sortKey,
	groupByRule,
	newIssueIds,
	newOnly = false,
	onNewOnlyChange,
	onScannerChange,
	onSeverityChange,
	onPageChange,
	onCategoryChange,
	onDomainChange,
	onDispositionChange,
	onVerdictChange,
	onSearchChange,
	onSortChange,
	onGroupToggle,
	onClear,
	onIssueSelect,
	getReviewVerdict
}: Props) {
	const [, setBumpKey] = useState(0); // keeps URL→state reactive when groupToggle changes

	const categories = useMemo(() => {
		const set = new Set<string>();
		for (const issue of report.issues) {
			if (issue.category) set.add(issue.category);
		}
		return Array.from(set).sort();
	}, [report.issues]);

	const pageById = useMemo(() => {
		const map = new Map<string, PageSummary>();
		for (const page of report.pages) map.set(page.id, page);
		return map;
	}, [report.pages]);

	const filtered = useMemo(
		() =>
			filterIssues(
				newOnly && newIssueIds
					? report.issues.filter((issue) => newIssueIds.has(issue.id))
					: report.issues,
				{
					scannerId: activeScanner,
					pageId: activePage,
					severity: activeSeverity,
					category: activeCategory,
					domain: activeDomain,
					disposition: activeDisposition,
					dispositionByIssue: report.assessment?.dispositionByIssue,
					verdict: activeVerdict,
					getReviewVerdict,
					query: searchQuery
				}
			),
		[
			report.issues,
			report.assessment?.dispositionByIssue,
			activeScanner,
			activePage,
			activeSeverity,
			activeCategory,
			activeDomain,
			activeDisposition,
			activeVerdict,
			getReviewVerdict,
			searchQuery,
			newOnly,
			newIssueIds
		]
	);

	const sorted = useMemo(() => sortIssues(filtered, sortKey), [filtered, sortKey]);
	const groups = useMemo(
		() => (groupByRule ? groupIssuesByRule(sorted) : []),
		[sorted, groupByRule]
	);

	const totalCount = report.issues.length;
	const filteredCount = sorted.length;

	/* Grouping only earns its checkbox when it would actually merge rows. */
	const distinctRules = useMemo(
		() => new Set(sorted.map((issue) => `${issue.scanner}:${issue.ruleId}`)).size,
		[sorted]
	);
	const groupingUseful = distinctRules < filteredCount;

	const [filtersOpen, setFiltersOpen] = useState(false);
	const filtersBtnRef = useRef<HTMLButtonElement | null>(null);
	const sheetRef = useRef<HTMLDivElement | null>(null);

	useScrollLock(filtersOpen);

	useEffect(() => {
		if (!filtersOpen) return;
		const sheet = sheetRef.current;
		if (sheet) {
			focusableWithin(sheet)[0]?.focus();
		}
		const handleKeydown = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.preventDefault();
				setFiltersOpen(false);
				filtersBtnRef.current?.focus();
				return;
			}
			if (event.key === 'Tab' && sheetRef.current) {
				cycleTabFocus(focusableWithin(sheetRef.current), event);
			}
		};
		window.addEventListener('keydown', handleKeydown);
		return () => window.removeEventListener('keydown', handleKeydown);
	}, [filtersOpen]);

	const activeChips: { key: string; label: string; onClear: () => void }[] = [];
	if (newOnly && newIssueIds && onNewOnlyChange)
		activeChips.push({
			key: 'new',
			label: 'New in this deploy',
			onClear: () => onNewOnlyChange(false)
		});
	if (activeSeverity)
		activeChips.push({
			key: 'severity',
			label: activeSeverity,
			onClear: () => onSeverityChange(null)
		});
	if (activeDomain && onDomainChange)
		activeChips.push({
			key: 'domain',
			label: formatCategoryLabel(activeDomain),
			onClear: () => onDomainChange(null)
		});
	if (activeScanner)
		activeChips.push({
			key: 'scanner',
			label: scannerLabel(activeScanner),
			onClear: () => onScannerChange(null)
		});
	if (activePage) {
		const page = pageById.get(activePage);
		activeChips.push({
			key: 'page',
			label: page?.path ?? page?.url ?? activePage,
			onClear: () => onPageChange(null)
		});
	}
	if (activeCategory)
		activeChips.push({
			key: 'category',
			label: formatCategoryLabel(activeCategory),
			onClear: () => onCategoryChange(null)
		});
	if (activeDisposition && onDispositionChange)
		activeChips.push({
			key: 'disposition',
			label: DISPOSITION_CHIP_LABELS[activeDisposition] ?? activeDisposition,
			onClear: () => onDispositionChange(null)
		});
	if (activeVerdict && onVerdictChange)
		activeChips.push({
			key: 'verdict',
			label: VERDICT_CHIP_LABELS[activeVerdict] ?? activeVerdict,
			onClear: () => onVerdictChange(null)
		});

	const sidebar = (
		<IssueFilterSidebar
			scanners={report.scanners}
			pages={report.pages}
			categories={categories}
			activeScanner={activeScanner}
			activeSeverity={activeSeverity}
			activePage={activePage}
			activeCategory={activeCategory}
			activeDomain={activeDomain}
			activeDisposition={activeDisposition}
			activeVerdict={activeVerdict}
			searchQuery={searchQuery}
			totalCount={totalCount}
			filteredCount={filteredCount}
			onScannerChange={onScannerChange}
			onSeverityChange={onSeverityChange}
			onPageChange={onPageChange}
			onCategoryChange={onCategoryChange}
			onDomainChange={onDomainChange}
			onDispositionChange={onDispositionChange}
			onVerdictChange={onVerdictChange}
			onSearchChange={onSearchChange}
			onClear={onClear}
		/>
	);

	return (
		<div className="iview">
			{/* Mobile: search + Filters button; the full controls live in a sheet. */}
			<div className="iview__toolbar">
				<input
					type="search"
					className="isidebar__search"
					placeholder="Search findings…"
					value={searchQuery}
					onChange={(e) => onSearchChange(e.target.value)}
					aria-label="Search findings"
				/>
				<button
					ref={filtersBtnRef}
					type="button"
					className="btn btn--ghost iview__filters-btn"
					onClick={() => setFiltersOpen(true)}
					aria-expanded={filtersOpen}
				>
					Filters{activeChips.length > 0 ? ` (${activeChips.length})` : ''}
				</button>
				{activeChips.length > 0 && (
					<div className="iview__chips" aria-label="Active filters">
						{activeChips.map((chip) => (
							<button key={chip.key} type="button" className="iview__chip" onClick={chip.onClear}>
								{chip.label} <X size={12} aria-hidden="true" />
							</button>
						))}
					</div>
				)}
			</div>

			{filtersOpen && (
				<button
					type="button"
					className="iview__backdrop"
					aria-label="Close filters"
					onClick={() => {
						setFiltersOpen(false);
						filtersBtnRef.current?.focus();
					}}
				/>
			)}
			<div
				ref={sheetRef}
				className={`iview__side${filtersOpen ? ' iview__side--open' : ''}`}
				role={filtersOpen ? 'dialog' : undefined}
				aria-modal={filtersOpen ? 'true' : undefined}
				aria-label={filtersOpen ? 'Filter findings sheet' : undefined}
			>
				{sidebar}
				<button
					type="button"
					className="btn btn--primary iview__sheet-done"
					onClick={() => {
						setFiltersOpen(false);
						filtersBtnRef.current?.focus();
					}}
				>
					Show {filteredCount} finding{filteredCount === 1 ? '' : 's'}
				</button>
			</div>

			<div className="iview__panel iview__panel--flush">
				<div className="ilist__head">
					<span className="ilist__head-count">
						<b>{filteredCount}</b> finding{filteredCount === 1 ? '' : 's'}
						{groupingUseful && groupByRule && groups.length > 0 && (
							<>
								{' '}
								· <b>{groups.length}</b> rule{groups.length === 1 ? '' : 's'}
							</>
						)}
					</span>
					<div className="ilist__sort">
						{newIssueIds && onNewOnlyChange && (
							<label className="ilist__group-toggle">
								<input
									type="checkbox"
									checked={newOnly}
									onChange={(event) => onNewOnlyChange(event.target.checked)}
								/>
								New in this deploy
							</label>
						)}
						{groupingUseful && (
							<label className="ilist__group-toggle">
								<input
									type="checkbox"
									checked={groupByRule}
									onChange={(e) => {
										onGroupToggle(e.target.checked);
										setBumpKey((n) => n + 1);
									}}
								/>
								Group by rule
							</label>
						)}
						<label className="ilist__sort">
							<span>Sort</span>
							<select
								className="isidebar__select ilist__sort-select"
								value={sortKey}
								onChange={(e) => {
									const next = e.target.value;
									if (isIssueSortKey(next)) onSortChange(next);
								}}
								aria-label="Sort findings"
							>
								{ISSUE_SORTS.map((key) => (
									<option key={key} value={key}>
										{ISSUE_SORT_LABELS[key]}
									</option>
								))}
							</select>
						</label>
					</div>
				</div>

				{filteredCount === 0 ? (
					<div className="blankslate">
						<p>No findings match the current filters.</p>
						<small>
							{totalCount === 0
								? 'This scan completed without any findings.'
								: 'Clear filters above to see all findings.'}
						</small>
					</div>
				) : groupByRule && groupingUseful ? (
					groups.map((group, index) => (
						<IssueGroupRow
							key={group.fingerprint}
							group={group}
							newIssueIds={newIssueIds}
							pageById={pageById}
							defaultOpen={index === 0}
							onSelectOccurrence={onIssueSelect}
							totalPages={report.pages.length}
							{...(getReviewVerdict ? { getVerdict: getReviewVerdict } : {})}
						/>
					))
				) : (
					sorted.map((issue) => (
						<IssueRowCard
							key={issue.id}
							issue={issue}
							isNew={newIssueIds?.has(issue.id) ?? false}
							onSelect={onIssueSelect}
						/>
					))
				)}
			</div>
		</div>
	);
}
