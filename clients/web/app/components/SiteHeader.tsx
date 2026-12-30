import { Link } from 'react-router';
import { DOCS_URL, GITHUB_URL, SITE_NAME } from '../lib/site-metadata';
import { BrandMark } from './BrandMark';
import { MobileNav } from './MobileNav';
import { ThemeToggle } from './ThemeToggle';

/* The public pages' header: home, privacy and not-found. Product screens sit in
   AppShell instead. */
export function SiteHeader() {
	const about = (
		<>
			<Link className="navlink" to="/demo">
				Sample report
			</Link>
			<Link className="navlink" to="/#scanners">
				Scanners
			</Link>
			<a className="navlink" href={DOCS_URL}>
				Docs
			</a>
			<a className="navlink" href={GITHUB_URL}>
				GitHub
			</a>
		</>
	);

	return (
		<header className="site-header">
			<div className="wrap site-header__bar">
				<Link className="brand" to="/" aria-label={`${SITE_NAME} home`}>
					<BrandMark />
					<span className="brand__name">{SITE_NAME}</span>
				</Link>
				<nav className="nav" aria-label="Primary">
					{/* Only ever one of the two placements is interactive: the inline row
					    is display:none below 960px, and the panel's children do not exist
					    until it is opened. */}
					<div className="navlinks">{about}</div>
					<ThemeToggle compact />
					<Link className="btn btn--ghost btn--sm navapp" to="/projects">
						Open app
					</Link>
					<MobileNav>
						<Link className="navlink" to="/projects">
							Projects
						</Link>
						<Link className="navlink" to="/playground">
							New scan
						</Link>
						{about}
					</MobileNav>
				</nav>
			</div>
		</header>
	);
}
