import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { BookOpen, FileText, FolderKanban, GitBranch, Plus } from 'lucide-react';

import { DOCS_URL, GITHUB_URL, SITE_NAME } from '../lib/site-metadata';
import { BrandMark } from './BrandMark';
import { MobileNav } from './MobileNav';
import { SiteFooter } from './SiteFooter';
import { ThemeToggle } from './ThemeToggle';

type AppSection = 'projects' | 'new' | 'sample';

interface Crumb {
	label: string;
	to?: string;
}

const SECTIONS = [
	{ id: 'projects', to: '/projects', label: 'Projects', icon: FolderKanban },
	{ id: 'sample', to: '/demo', label: 'Sample report', icon: FileText }
] as const;

/*
 * The frame every product screen sits in: a sidebar that says where you are, and
 * a top bar with the path to this page and what you can do to it.
 *
 * A component rather than a layout route, because each route exports its own
 * ErrorBoundary and a broken report still has to render inside the frame. The
 * sidebar narrows to an icon rail and then to MobileNav in CSS alone (shell.css),
 * so prerendered pages are right at every width before any script runs.
 */
export function AppShell({
	section,
	breadcrumbs,
	actions,
	children
}: {
	section?: AppSection;
	/** Path to this page; the last entry is the page itself. */
	breadcrumbs: readonly Crumb[];
	/** Page-level actions, at the right of the top bar. */
	actions?: ReactNode;
	children: ReactNode;
}) {
	const last = breadcrumbs.length - 1;
	return (
		<div className="shell">
			<aside className="sidebar" aria-label="Application">
				<Link className="brand sidebar__brand" to="/" aria-label={`${SITE_NAME} home`}>
					<BrandMark />
					<span className="brand__name">{SITE_NAME}</span>
				</Link>
				<nav className="sidebar__nav" aria-label="Primary">
					<Link
						className="btn btn--ghost sidebar__new"
						to="/playground"
						title="New scan"
						aria-current={section === 'new' ? 'page' : undefined}
					>
						<Plus size={16} aria-hidden="true" />
						<span className="sidebar__label">New scan</span>
					</Link>
					{SECTIONS.map(({ id, to, label, icon: Icon }) => (
						<Link
							key={id}
							className="sidebar__link"
							to={to}
							title={label}
							aria-current={section === id ? 'page' : undefined}
						>
							<Icon size={16} aria-hidden="true" />
							<span className="sidebar__label">{label}</span>
						</Link>
					))}
				</nav>
				<div className="sidebar__foot">
					<a className="sidebar__link" href={DOCS_URL} title="Docs">
						<BookOpen size={16} aria-hidden="true" />
						<span className="sidebar__label">Docs</span>
					</a>
					<a className="sidebar__link" href={GITHUB_URL} title="GitHub">
						<GitBranch size={16} aria-hidden="true" />
						<span className="sidebar__label">GitHub</span>
					</a>
					<ThemeToggle compact />
				</div>
			</aside>

			<div className="shell__main">
				<header className="site-header topbar">
					<Link className="brand topbar__brand" to="/" aria-label={`${SITE_NAME} home`}>
						<BrandMark />
					</Link>
					<nav className="crumbs" aria-label="Breadcrumb">
						<ol>
							{breadcrumbs.map((crumb, index) => (
								<li
									key={`${index}:${crumb.label}`}
									className={index === last ? 'crumbs__here' : undefined}
								>
									{crumb.to ? (
										<Link to={crumb.to}>{crumb.label}</Link>
									) : (
										<span aria-current={index === last ? 'page' : undefined}>{crumb.label}</span>
									)}
								</li>
							))}
						</ol>
					</nav>
					{actions && <div className="topbar__actions">{actions}</div>}
					<MobileNav>
						<Link className="navlink" to="/projects">
							Projects
						</Link>
						<Link className="navlink" to="/playground">
							New scan
						</Link>
						<Link className="navlink" to="/demo">
							Sample report
						</Link>
						<a className="navlink" href={DOCS_URL}>
							Docs
						</a>
						<a className="navlink" href={GITHUB_URL}>
							GitHub
						</a>
						<div className="navmenu__theme">
							<span className="label">Theme</span>
							<ThemeToggle compact />
						</div>
					</MobileNav>
				</header>
				<div className="shell__content">{children}</div>
				<SiteFooter slim />
			</div>
		</div>
	);
}
