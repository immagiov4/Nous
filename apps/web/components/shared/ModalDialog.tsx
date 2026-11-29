import { X } from 'lucide-react';
import { type ReactNode, type RefObject, useId, useLayoutEffect, useRef } from 'react';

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

interface MobileSheetDialogProps {
  readonly children: ReactNode;
  readonly closeLabel: string;
  readonly eyebrow: string;
  readonly onDismiss: () => void;
  readonly openerRef?: RefObject<HTMLButtonElement | null>;
  readonly title: string;
}

export function MobileSheetDialog({
  children,
  closeLabel,
  eyebrow,
  onDismiss,
  openerRef,
  title,
}: MobileSheetDialogProps) {
  const titleId = useId();
  return (
    <ModalDialog
      labelledBy={titleId}
      onDismiss={onDismiss}
      openerRef={openerRef}
      className="items-end p-3 backdrop:bg-black/30 open:flex md:hidden"
    >
      <div className="relative z-10 w-full rounded-[1.8rem] border border-gray-200 bg-white p-5 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900">
        <div className="mb-4 flex items-center justify-between gap-3">
          <div>
            <p className="text-[0.7rem] font-semibold uppercase tracking-[0.18em] text-gray-400 dark:text-zinc-500">
              {eyebrow}
            </p>
            <h4
              id={titleId}
              className="mt-1 text-lg font-semibold text-gray-900 dark:text-zinc-100"
            >
              {title}
            </h4>
          </div>
          <button
            type="button"
            aria-label={closeLabel}
            onClick={onDismiss}
            className="inline-flex h-9 w-9 items-center justify-center rounded-full text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-800 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        {children}
      </div>
    </ModalDialog>
  );
}
