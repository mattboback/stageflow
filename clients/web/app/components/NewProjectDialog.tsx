import { useId, useState, type SyntheticEvent } from 'react';

import { createLocalProject } from '../lib/local-project-store';
import type { LocalProject } from '../lib/projects';
import { normalizeUrlInput, validateHttpUrl } from '../lib/url';
import { Dialog } from './Dialog';

/** Names a site and its profile; the scan setup screen takes it from there. */
export function NewProjectDialog({
	onCreated,
	onClose
}: {
	onCreated: (project: LocalProject) => void;
	onClose: () => void;
}) {
	const titleId = useId();
	const [name, setName] = useState('');
	const [url, setUrl] = useState('');
	const [profile, setProfile] = useState<'staging' | 'production'>('staging');
	const [error, setError] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);

	async function onSubmit(event: SyntheticEvent) {
		event.preventDefault();
		setError(null);
		const projectName = name.trim();
		const normalizedUrl = normalizeUrlInput(url);
		if (!projectName) {
			setError('Give this project a name.');
			return;
		}
		if (!normalizedUrl) {
			setError('Enter the website URL for this project.');
			return;
		}
		const checkedUrl = validateHttpUrl(normalizedUrl);
		if (!checkedUrl.ok) {
			setError(checkedUrl.reason);
			return;
		}

		setCreating(true);
		try {
			onCreated(
				await createLocalProject(projectName, {
					urls: [checkedUrl.url],
					scanners: [],
					browser: 'chromium',
					highlightStyle: 'solid',
					profile
				})
			);
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : 'Could not create the project.');
			setCreating(false);
		}
	}

	return (
		<Dialog titleId={titleId} busy={creating} dismissOnBackdrop={false} onClose={onClose}>
			<form onSubmit={(event) => void onSubmit(event)} noValidate>
				<div className="cdialog__body cdialog__form">
					<h2 id={titleId}>New project</h2>
					<label className="field">
						<span className="label">Project name</span>
						<input
							className="input"
							placeholder="My website"
							value={name}
							onChange={(event) => setName(event.target.value)}
							maxLength={80}
							autoComplete="off"
							data-autofocus
						/>
					</label>
					<label className="field">
						<span className="label">Website URL</span>
						<input
							className="input"
							type="url"
							placeholder="https://example.com"
							value={url}
							onChange={(event) => setUrl(event.target.value)}
							autoComplete="url"
						/>
					</label>
					<label className="field">
						<span className="label">Assessment profile</span>
						<select
							className="input"
							value={profile}
							onChange={(event) => setProfile(event.target.value as 'staging' | 'production')}
						>
							<option value="staging">Staging / preview</option>
							<option value="production">Production</option>
						</select>
						<span className="muted">
							Staging treats confirmed indexing restrictions as expected. Other checks still apply.
						</span>
					</label>
					{error && (
						<p className="cdialog__error" role="alert">
							{error}
						</p>
					)}
				</div>
				<div className="cdialog__actions">
					<button className="btn btn--ghost" type="button" disabled={creating} onClick={onClose}>
						Cancel
					</button>
					<button className="btn btn--primary" type="submit" disabled={creating}>
						{creating ? 'Creating…' : 'Create and configure'}
					</button>
				</div>
			</form>
		</Dialog>
	);
}
