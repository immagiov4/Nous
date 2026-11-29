import { type ReactNode, type RefObject, useLayoutEffect, useRef } from 'react';

export const SHARED_MODAL_CHANGE_EVENT = 'nous:shared-modal-change';
export const SHARED_OPEN_MODAL_SELECTOR = 'dialog[data-shared-modal][open]';

interface ModalDialogProps {
  readonly children: ReactNode;
  readonly className: string;
  readonly labelledBy: string;
  readonly onDismiss: () => void;
  readonly openerRef?: RefObject<HTMLButtonElement | null>;
}

/** Mount an open modal and let the browser own focus containment and restoration. */
export default function ModalDialog({
  children,
  className,
  labelledBy,
  onDismiss,
  openerRef,
}: ModalDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    // A sheet can replace its desktop panel without the trigger being clicked again.
    openerRef?.current?.focus({ preventScroll: true });
    dialog.showModal();
    const ownerDocument = dialog.ownerDocument;
    const notifyModalChange = () =>
      ownerDocument.dispatchEvent(new Event(SHARED_MODAL_CHANGE_EVENT));
    const stopPageEscape = (event: KeyboardEvent) => {
      // At the edge of the native Tab order, the event can originate from the body.
      if (event.key === 'Escape') event.stopPropagation();
    };
    ownerDocument.addEventListener('keydown', stopPageEscape);
    notifyModalChange();
    return () => {
      ownerDocument.removeEventListener('keydown', stopPageEscape);
      dialog.close();
      notifyModalChange();
    };
  }, [openerRef]);

  return (
    <dialog
      ref={dialogRef}
      data-shared-modal=""
      aria-labelledby={labelledBy}
      className={`fixed inset-0 m-0 h-full max-h-none w-full max-w-none overscroll-contain border-0 bg-transparent backdrop:overflow-hidden backdrop:overscroll-contain ${className}`}
      onCancel={event => {
        event.preventDefault();
        onDismiss();
      }}
    >
      {children}
      <button
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        className="absolute inset-0"
        onClick={onDismiss}
      />
    </dialog>
  );
}
