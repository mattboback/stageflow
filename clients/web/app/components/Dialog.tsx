import { useEffect, useRef, type ReactNode } from 'react';

import { useScrollLock } from '../lib/hooks/useScrollLock';
import { cycleTabFocus, focusableWithin } from '../lib/utils/focus-trap';

/*
 * A small modal panel with the same focus, scroll and Escape behavior as
 * IssueDetailModal, through the shared focus-trap and scroll-lock helpers.
 * Focus starts on the element marked data-autofocus, or the first control.
 */
export function Dialog({
	titleId,
	busy = false,
	dismissOnBackdrop = true,
	onClose,
	children
}: {
	/** The id of the heading that names the dialog. */
	titleId: string;
	/** While true, nothing closes the dialog. */
	busy?: boolean;
	/** False for forms: a drag that ends outside would throw away what was typed. */
	dismissOnBackdrop?: boolean;
	onClose: () => void;
	children: ReactNode;
}) {
	const panelRef = useRef<HTMLDivElement>(null);

	useScrollLock();

	useEffect(() => {
		const previousActiveElement = document.activeElement as HTMLElement | null;
		const panel = panelRef.current;
		if (panel)
			(panel.querySelector<HTMLElement>('[data-autofocus]') ?? focusableWithin(panel)[0])?.focus();
		return () => {
			if (previousActiveElement && typeof previousActiveElement.focus === 'function') {
				previousActiveElement.focus();
			}
		};
	}, []);

	useEffect(() => {
		const handleKeydown = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.preventDefault();
				if (!busy) onClose();
				return;
			}
			if (event.key === 'Tab' && panelRef.current) {
				cycleTabFocus(focusableWithin(panelRef.current), event);
			}
		};
		window.addEventListener('keydown', handleKeydown);
		return () => window.removeEventListener('keydown', handleKeydown);
	}, [onClose, busy]);

	return (
		<div
			className="cdialog__backdrop"
			role="dialog"
			aria-modal="true"
			aria-labelledby={titleId}
			onClick={() => {
				if (dismissOnBackdrop && !busy) onClose();
			}}
		>
			<div className="panel cdialog" ref={panelRef} onClick={(event) => event.stopPropagation()}>
				{children}
			</div>
		</div>
	);
}
