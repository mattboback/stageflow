import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Menu, X } from 'lucide-react';

import { cycleTabFocus, focusableWithin } from '../lib/utils/focus-trap';

/*
 * The narrow-viewport primary nav.
 *
 * At 960px and below the sidebar and the public pages' inline links are both
 * `display: none`. This is that navigation, not an extra affordance.
 *
 * A disclosure rather than a dialog: it is a menu of links, not a modal task,
 * and aria-expanded on a button that controls a panel is the honest pairing.
 * Focus is still trapped while it is open, because a panel covering the page
 * with tabbable content behind it is the same trap problem a modal has, and
 * the helper is already written and used by ConfirmDialog and IssueDetailModal.
 */
export function MobileNav({ children }: { children: ReactNode }) {
	const [open, setOpen] = useState(false);
	const panelId = useId();
	const panelRef = useRef<HTMLDivElement | null>(null);
	const triggerRef = useRef<HTMLButtonElement | null>(null);

	useEffect(() => {
		if (!open) return;

		const handleKeydown = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.preventDefault();
				setOpen(false);
				// Focus has to come home, or Escape leaves it on document.body and
				// the next Tab restarts from the top of the page.
				triggerRef.current?.focus();
				return;
			}
			if (event.key === 'Tab' && panelRef.current) {
				const focusables = [
					...focusableWithin(panelRef.current),
					...(triggerRef.current ? [triggerRef.current] : [])
				];
				cycleTabFocus(focusables, event);
			}
		};

		const handlePointerDown = (event: PointerEvent) => {
			const target = event.target as Node | null;
			if (!target) return;
			if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
			setOpen(false);
		};

		window.addEventListener('keydown', handleKeydown);
		document.addEventListener('pointerdown', handlePointerDown);
		focusableWithin(panelRef.current ?? document.body)[0]?.focus();
		return () => {
			window.removeEventListener('keydown', handleKeydown);
			document.removeEventListener('pointerdown', handlePointerDown);
		};
	}, [open]);

	return (
		<>
			<button
				ref={triggerRef}
				type="button"
				className="navmenu__trigger"
				aria-expanded={open}
				aria-controls={panelId}
				onClick={() => setOpen((prev) => !prev)}
			>
				{open ? <X size={20} aria-hidden="true" /> : <Menu size={20} aria-hidden="true" />}
				<span className="sr-only">{open ? 'Close menu' : 'Menu'}</span>
			</button>

			{open && (
				<div
					id={panelId}
					ref={panelRef}
					className="navmenu__panel"
					/* Following a link closes the menu; the theme choice does not, so its
					   effect can be seen before leaving. Listening once here keeps this
					   component agnostic about what it contains. */
					onClick={(event) => {
						if ((event.target as Element).closest('a')) setOpen(false);
					}}
				>
					{children}
				</div>
			)}
		</>
	);
}
