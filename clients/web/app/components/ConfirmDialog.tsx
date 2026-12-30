import { useId } from 'react';

import { Dialog } from './Dialog';

/* Design-system replacement for window.confirm. Cancel receives initial focus
   so a stray Enter never confirms a destructive action. */
export function ConfirmDialog({
	title,
	detail,
	confirmLabel,
	cancelLabel = 'Cancel',
	destructive = false,
	busy = false,
	onConfirm,
	onCancel
}: {
	title: string;
	detail: string;
	confirmLabel: string;
	cancelLabel?: string;
	destructive?: boolean;
	busy?: boolean;
	onConfirm: () => void;
	onCancel: () => void;
}) {
	const titleId = useId();
	return (
		<Dialog titleId={titleId} busy={busy} onClose={onCancel}>
			<div className="cdialog__body">
				<h2 id={titleId}>{title}</h2>
				<p>{detail}</p>
			</div>
			<div className="cdialog__actions">
				<button
					className="btn btn--ghost"
					type="button"
					data-autofocus
					disabled={busy}
					onClick={onCancel}
				>
					{cancelLabel}
				</button>
				<button
					className={destructive ? 'btn btn--danger' : 'btn btn--primary'}
					type="button"
					disabled={busy}
					onClick={onConfirm}
				>
					{confirmLabel}
				</button>
			</div>
		</Dialog>
	);
}
