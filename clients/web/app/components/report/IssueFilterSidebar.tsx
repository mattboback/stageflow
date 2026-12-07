import type { PageSummary, ScannerSummary } from '../../lib/types/unified-report';
import {
	SCANNER_META,
	SEVERITY_LEVELS,
	formatCategoryLabel,
	getSeverityChipClass
} from '../../lib/report';

interface Props {
	scanners: ScannerSummary[];
	pages: PageSummary[];
	categories: string[];
	activeScanner: string | null;
	activeSeverity: string | null;
	activePage: string | null;
	activeCategory: string | null;
	activeDomain?: string | null;
	activeDisposition?: string | null;
	activeVerdict?: string | null;
	searchQuery: string;
	totalCount: number;
	filteredCount: number;
	onScannerChange: (next: string | null) => void;
	onSeverityChange: (next: string | null) => void;
	onPageChange: (next: string | null) => void;
	onCategoryChange: (next: string | null) => void;
	onDomainChange?: ((next: string | null) => void) | undefined;
	onDispositionChange?: ((next: string | null) => void) | undefined;
	onVerdictChange?: ((next: string | null) => void) | undefined;
	onSearchChange: (next: string) => void;
	onClear: () => void;
}

const DOMAIN_OPTIONS = [
	{ value: 'accessibility', label: 'Accessibility' },
	{ value: 'performance', label: 'Performance' },
	{ value: 'seo', label: 'SEO' },
	{ value: 'security', label: 'Security' },
	{ value: 'links', label: 'Links' },
	{ value: 'best-practices', label: 'Best Practices' }
] as const;

export function IssueFilterSidebar({
	scanners,
	pages,
	categories,
	activeScanner,
	activeSeverity,
	activePage,
	activeCategory,
	activeDomain = null,
	activeDisposition = null,
	activeVerdict = null,
	searchQuery,
	totalCount,
	filteredCount,
	onScannerChange,
	onSeverityChange,
	onPageChange,
	onCategoryChange,
	onDomainChange,
	onDispositionChange,
	onVerdictChange,
	onSearchChange,
	onClear
}: Props) {
	const hasActiveFilters =
		!!activeScanner ||
		!!activeSeverity ||
		!!activePage ||
		!!activeCategory ||
		!!activeDomain ||
		!!activeDisposition ||
		!!activeVerdict ||
		searchQuery.trim().length > 0;

	return (
		<aside className="iview__panel isidebar" aria-label="Finding filters">
			<div className="isidebar__group">
				<h3>Search</h3>
				<input
					type="search"
					className="isidebar__search"
					placeholder="Title · rule · selector · HTML…"
					value={searchQuery}
					onChange={(e) => onSearchChange(e.target.value)}
					aria-label="Search findings"
				/>
			</div>

			<div className="isidebar__group" aria-label="Filter by severity">
				<h3>Severity</h3>
				<div className="isidebar__chips">
					<button
						type="button"
						className={`sev-chip${!activeSeverity ? ' active' : ''}`}
						aria-pressed={!activeSeverity}
						onClick={() => onSeverityChange(null)}
					>
						All
					</button>
					{SEVERITY_LEVELS.map((sev) => {
						const isActive = activeSeverity === sev;
						return (
							<button
								key={sev}
								type="button"
								className={getSeverityChipClass(sev, isActive)}
								aria-pressed={isActive}
								onClick={() => onSeverityChange(isActive ? null : sev)}
							>
								{sev}
							</button>
						);
					})}
				</div>
			</div>

			{onDomainChange && (
				<div className="isidebar__group">
					<h3>Domain</h3>
					<select
						className="isidebar__select"
						value={activeDomain ?? ''}
						onChange={(e) => onDomainChange(e.target.value || null)}
						aria-label="Filter by domain"
					>
						<option value="">All domains</option>
						{DOMAIN_OPTIONS.map((opt) => (
							<option key={opt.value} value={opt.value}>
								{opt.label}
							</option>
						))}
					</select>
				</div>
			)}

			<div className="isidebar__group">
				<h3>Scanner</h3>
				<select
					className="isidebar__select"
					value={activeScanner ?? ''}
					onChange={(e) => onScannerChange(e.target.value || null)}
					aria-label="Filter by scanner"
				>
					<option value="">All scanners</option>
					{scanners.map((scanner) => {
						const label = SCANNER_META[scanner.id]?.label ?? scanner.name ?? scanner.id;
						return (
							<option key={scanner.id} value={scanner.id}>
								{label} ({scanner.issueCount ?? 0})
							</option>
						);
					})}
				</select>
			</div>

			{pages.length > 1 && (
				<div className="isidebar__group">
					<h3>Page</h3>
					<select
						className="isidebar__select"
						value={activePage ?? ''}
						onChange={(e) => onPageChange(e.target.value || null)}
						aria-label="Filter by page"
					>
						<option value="">All pages</option>
						{pages.map((page) => (
							<option key={page.id} value={page.id}>
								{page.path || page.url}
							</option>
						))}
					</select>
				</div>
			)}

			{categories.length > 0 && (
				<div className="isidebar__group">
					<h3>Category</h3>
					<select
						className="isidebar__select"
						value={activeCategory ?? ''}
						onChange={(e) => onCategoryChange(e.target.value || null)}
						aria-label="Filter by category"
					>
						<option value="">All categories</option>
						{categories.map((cat) => (
							<option key={cat} value={cat}>
								{formatCategoryLabel(cat)}
							</option>
						))}
					</select>
				</div>
			)}

			{onDispositionChange && (
				<div className="isidebar__group">
					<h3>Disposition</h3>
					<select
						className="isidebar__select"
						value={activeDisposition ?? ''}
						onChange={(e) => onDispositionChange(e.target.value || null)}
						aria-label="Filter by disposition"
					>
						<option value="">All dispositions</option>
						<option value="actionable">Actionable</option>
						<option value="needs-review">Needs review</option>
						<option value="expected">Expected</option>
					</select>
				</div>
			)}

			{onVerdictChange && (
				<div className="isidebar__group">
					<h3>Review Verdict</h3>
					<select
						className="isidebar__select"
						value={activeVerdict ?? ''}
						onChange={(e) => onVerdictChange(e.target.value || null)}
						aria-label="Filter by review verdict"
					>
						<option value="">All verdicts</option>
						<option value="unreviewed">Unreviewed</option>
						<option value="pass">Passed</option>
						<option value="fail">Verified fail</option>
					</select>
				</div>
			)}

			<div className="isidebar__group isidebar__group--footer">
				<p className="isidebar__tally">
					Showing <b className="num">{filteredCount}</b> of {totalCount}
				</p>
				{hasActiveFilters && (
					<button
						type="button"
						className="btn btn--quiet btn--sm isidebar__clear"
						onClick={onClear}
					>
						Reset filters
					</button>
				)}
			</div>
		</aside>
	);
}
