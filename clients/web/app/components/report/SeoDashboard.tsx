import { useMemo, useState } from 'react';
import { Download, ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import { getSeverityBadgeClass, isOriginScopedIssue } from '../../lib/report';
import {
	columns,
	columnKeys,
	seoCSV,
	seoDashboard,
	type SeoColumn,
	type SeoRow
} from '../../lib/report/seo-dashboard';
import type { IssueDetail, UnifiedReport } from '../../lib/types/unified-report';

interface Props {
	report: UnifiedReport;
	newIssueIds?: ReadonlySet<string> | undefined;
	onIssueSelect: (issue: IssueDetail) => void;
	onSelectPage: (page: string) => void;
}

function exportRows(rows: SeoRow[]) {
	const blob = new Blob([seoCSV(rows)], { type: 'text/csv;charset=utf-8' });
	const link = document.createElement('a');
	link.href = URL.createObjectURL(blob);
	link.download = 'stageflow-seo.csv';
	link.click();
	setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

type SeoFilterKey = 'all' | 'allowed' | 'restricted' | 'canonical' | 'gaps' | 'incomplete';

interface SeoFilter {
	key: SeoFilterKey;
	label: string;
	matches: (row: SeoRow) => boolean;
	isKnown?: (rows: SeoRow[]) => boolean;
}

const ALL_FILTER: SeoFilter = { key: 'all', label: 'Pages', matches: () => true };

const SEO_FILTERS: readonly SeoFilter[] = [
	ALL_FILTER,
	{
		key: 'allowed',
		label: 'Crawl allowed',
		matches: (r) => r.crawl === 'Allowed',
		isKnown: (rows) => rows.some((row) => row.crawl !== 'Unknown')
	},
	{ key: 'restricted', label: 'Restrictions', matches: (r) => r.restricted },
	{ key: 'canonical', label: 'Canonical issues', matches: (r) => r.canonicalProblem },
	{
		key: 'gaps',
		label: 'Sitemap gaps',
		matches: (r) => r.gap,
		isKnown: (rows) => rows.some((row) => row.page.seo?.inSitemap !== undefined)
	},
	{ key: 'incomplete', label: 'Incomplete', matches: (r) => Boolean(r.coverage) }
];

function FixList({
	groups,
	newIssueIds,
	onIssueSelect,
	review = false
}: Pick<Props, 'onIssueSelect' | 'newIssueIds'> & {
	groups: ReturnType<typeof seoDashboard>['fixes'];
	review?: boolean;
}) {
	return (
		<div className="seo-fixes">
			{groups.map(({ key, first, examples, count, issues }) => {
				const fresh = issues.some((i) => newIssueIds?.has(i.id));
				const reach = count ? `${count} ${count === 1 ? 'URL' : 'URLs'}` : 'Site-wide';
				return (
					<details key={key}>
						<summary>
							<span className={getSeverityBadgeClass(first.severity)}>{first.severity}</span>
							<strong>
								{first.title}
								{fresh ? ' · New' : ''}
							</strong>
							<span className="num">{reach}</span>
						</summary>
						<div className="seo-fixes__body">
							<p>
								{review
									? 'Confirm whether this account page should appear in search before changing its metadata.'
									: first.howToFix || first.remediation?.summary || first.description}
							</p>
							{first.remediation?.afterCode && !review && (
								<pre className="code-well">
									<code>{first.remediation.afterCode}</code>
								</pre>
							)}
							<p className="muted">
								{review
									? 'Review each restriction with the site owner.'
									: 'Open a finding for evidence and verification options.'}
							</p>
							<div>
								{examples.map((issue) => (
									<button
										className="pcard__filter-btn"
										type="button"
										key={issue.id}
										onClick={() => onIssueSelect(issue)}
									>
										{isOriginScopedIssue(issue) ? 'View site evidence' : issue.pageUrl}
										{newIssueIds?.has(issue.id) ? ' · New' : ''} ↗
									</button>
								))}
							</div>
						</div>
					</details>
				);
			})}
		</div>
	);
}

export function SeoDashboard({ report, onSelectPage, onIssueSelect, newIssueIds }: Props) {
	const { rows, fixes, review, failures } = useMemo(() => seoDashboard(report), [report]);
	const [search, setSearch] = useState('');
	const [filter, setFilter] = useState<SeoFilterKey>('all');
	const [sort, setSort] = useState<{ key: SeoColumn; asc: boolean }>({ key: 'count', asc: false });
	const [expanded, setExpanded] = useState(false);
	const query = search.trim().toLowerCase();
	const activeFilter = SEO_FILTERS.find((item) => item.key === filter) ?? ALL_FILTER;
	const shown = rows
		.filter(
			(row) =>
				activeFilter.matches(row) &&
				[row.url, row.canonical, row.page.seo?.title].some((s) => s?.toLowerCase().includes(query))
		)
		.sort((a, b) => {
			const left = a[sort.key],
				right = b[sort.key];
			const cmp =
				typeof left === 'number' && typeof right === 'number'
					? left - right
					: String(left ?? '').localeCompare(String(right ?? ''));
			return (sort.asc ? cmp : -cmp) || a.url.localeCompare(b.url);
		});
	const listProps = { newIssueIds, onIssueSelect };
	if (!rows.length) return null;
	return (
		<section className="seo-board" aria-labelledby="seo-overview">
			<div className="seopanel__intro">
				<h2 id="seo-overview">SEO overview</h2>
				<p>
					Choose a metric to filter the page explorer. These checks show crawler access and indexing
					instructions. Only search engines can confirm indexing.
				</p>
			</div>
			{failures.length > 0 && (
				<p role="status">Incomplete scan coverage — {failures.join(', ')}.</p>
			)}
			<div className="seo-metrics" role="group" aria-label="Filter SEO pages">
				{SEO_FILTERS.map((item) => {
					const known = item.isKnown ? item.isKnown(rows) : true;
					return (
						<button
							type="button"
							key={item.key}
							aria-pressed={filter === item.key}
							disabled={!known}
							onClick={() => setFilter(filter === item.key ? 'all' : item.key)}
						>
							<span>{item.label}</span>
							<strong className="num">
								{known ? rows.filter(item.matches).length : 'Unknown'}
							</strong>
						</button>
					);
				})}
			</div>
			<section className="seocard" aria-labelledby="seo-priority">
				<header className="seocard__head">
					<div>
						<h3 id="seo-priority">Prioritized SEO fixes</h3>
						<p className="seocard__sub">
							Highest severity first, then the number of affected URLs.
						</p>
					</div>
					{fixes.length > 5 && (
						<button
							type="button"
							className="btn btn--ghost btn--sm"
							aria-expanded={expanded}
							onClick={() => setExpanded(!expanded)}
						>
							{expanded ? 'Show top 5' : `Show all ${fixes.length}`}
						</button>
					)}
				</header>
				{fixes.length ? (
					<FixList groups={expanded ? fixes : fixes.slice(0, 5)} {...listProps} />
				) : (
					<div className="blankslate">
						<strong>No actionable SEO findings</strong>
						<p>No actionable SEO findings recorded. Check coverage below.</p>
					</div>
				)}
				{review.length > 0 && (
					<>
						<h4 className="seo-account__heading">Review separately</h4>
						<p className="seocard__sub">
							These account pages restrict search access. Review their directives and related
							metadata together. Their findings still count toward the score.
						</p>
						<details className="seo-account">
							<summary>Account page findings ({review.length} groups)</summary>
							<FixList groups={review} review {...listProps} />
						</details>
					</>
				)}
			</section>
			<section className="seocard" aria-labelledby="seo-explorer">
				<header className="seocard__head">
					<div>
						<h3 id="seo-explorer">Page explorer</h3>
						<p className="seocard__sub" role="status">
							<span className="num">
								{shown.length} of {rows.length}
							</span>{' '}
							pages
							{activeFilter.key !== 'all' ? ` · ${activeFilter.label}` : ''}
						</p>
					</div>
					<div className="seo-tools">
						<input
							className="input"
							type="search"
							aria-label="Search SEO pages"
							placeholder="URL, title or canonical"
							value={search}
							onChange={(e) => setSearch(e.target.value)}
						/>
						<button
							type="button"
							className="btn btn--ghost btn--sm"
							disabled={!shown.length}
							onClick={() => exportRows(shown)}
						>
							<Download size={15} aria-hidden="true" />
							Export CSV
						</button>
					</div>
				</header>
				<div className="seo-scroll" role="region" aria-label="SEO comparison table" tabIndex={0}>
					<table>
						<thead>
							<tr>
								{columnKeys.map((key) => {
									const active = key === sort.key;
									const Icon = active ? (sort.asc ? ArrowUp : ArrowDown) : ArrowUpDown;
									return (
										<th
											key={key}
											scope="col"
											aria-sort={active ? (sort.asc ? 'ascending' : 'descending') : undefined}
										>
											<button
												type="button"
												onClick={() => setSort({ key, asc: !active || !sort.asc })}
											>
												{columns[key]} <Icon aria-hidden="true" size={13} />
											</button>
										</th>
									);
								})}
							</tr>
						</thead>
						<tbody>
							{shown.map((row) => (
								<tr key={row.page.id}>
									<th scope="row">
										<button
											type="button"
											className="pcard__filter-btn"
											onClick={() => {
												onSelectPage(row.page.id);
												document.getElementById('seo-preview-heading')?.focus();
											}}
										>
											{row.url}
										</button>
										{row.coverage && (
											<details>
												<summary>Coverage notes</summary>
												{row.coverage}
											</details>
										)}
									</th>
									<td className="num">{row.status ?? 'Unknown'}</td>
									<td>{row.crawl}</td>
									<td>
										{row.indexing}
										{row.page.seo?.bingbotNoindex && <small>Bing noindex</small>}
										{row.page.seo?.robots && <small>{row.page.seo.robots}</small>}
									</td>
									<td>{row.canonical === row.url ? 'Self' : row.canonical}</td>
									<td>{row.sitemap}</td>
									<td className="num">{row.count}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
				{!shown.length && (
					<div className="blankslate">
						<strong>No matching pages</strong>
						<p>No pages match these filters.</p>
						<button
							type="button"
							className="btn btn--ghost btn--sm"
							onClick={() => {
								setSearch('');
								setFilter('all');
							}}
						>
							Reset filters
						</button>
					</div>
				)}
				<p className="seocard__sub">
					Select a URL to inspect its preview. Counts exclude site-wide findings. Unknown values
					indicate missing evidence.
				</p>
			</section>
		</section>
	);
}
