import type { ComponentChildren } from 'preact';
import { useId, useLayoutEffect, useRef } from 'preact/hooks';
import { IdleTracker } from 'comp/browser/idle-tracker';
import { Icon } from 'ui-kit/mark';
import { t } from './i18n';
import './prompt-dialog.css';

const rowStyle = { display: 'flex', alignItems: 'center', gap: '10px', minHeight: '44px' };

export function PromptDialog({ title, icon, cancel, children, confirm, confirmLabel, disabled = false, cancelDisabled = false,
    focusSearch = false, focusHeading = false, getReturnFocus, closeLabel }: {
    title: string; icon: string; cancel: () => void; children: ComponentChildren;
    confirm?: () => void; confirmLabel?: string; disabled?: boolean; focusSearch?: boolean; focusHeading?: boolean;
    getReturnFocus?: () => HTMLElement | null;
    closeLabel?: string; cancelDisabled?: boolean;
}) {
    const dialog = useRef<HTMLDialogElement>(null);
    const cancelButton = useRef<HTMLButtonElement>(null);
    const heading = useRef<HTMLHeadingElement>(null);
    const titleId = useId();
    const callbacks = useRef({ cancel });
    callbacks.current = { cancel };
    useLayoutEffect(() => {
        const element = dialog.current!;
        const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        try {
            element.showModal();
            if (focusSearch) element.querySelector<HTMLInputElement>('input[type=search]')?.focus();
            else if (focusHeading) { heading.current?.focus({ preventScroll: true }); element.scrollTop = 0; }
            else cancelButton.current?.focus();
        } catch { callbacks.current.cancel(); }
        // close() queues an event. Detach before teardown so an old dialog cannot
        // cancel a newer one opened by the same launcher on the next keystroke.
        const closed = () => { if (!element.open) callbacks.current.cancel(); };
        element.addEventListener('close', closed);
        return () => {
            element.removeEventListener('close', closed);
            if (element.open) element.close();
            requestAnimationFrame(() => {
                const target = previous?.getClientRects().length ? previous : getReturnFocus?.();
                if (target?.isConnected && target.getClientRects().length && !target.closest('[inert], [hidden]') && !target.matches(':disabled')
                    && !document.querySelector('dialog[open]')) target.focus();
            });
        };
    }, []);
    const titleNode = <h2 id={titleId} ref={heading} tabIndex={focusHeading ? -1 : undefined}
        style={{ ...rowStyle, margin: closeLabel ? '0' : '0 0 12px', fontSize: closeLabel ? 'clamp(17px, 5vw, 20px)' : '20px' }}>
        <Icon name={icon} /><span>{title}</span>
    </h2>;
    return <dialog ref={dialog} class={closeLabel ? 'prompt-dialog--closable' : undefined} data-extension-prompt aria-labelledby={titleId} aria-modal="true"
        onCancel={(event) => { event.preventDefault(); if (!cancelDisabled) cancel(); }}
        onKeyDown={(event) => { IdleTracker.regUserAction(); event.stopPropagation(); }}
        onClick={(event) => { IdleTracker.regUserAction(); event.stopPropagation(); }}
        style={{ width: 'min(520px, calc(100vw - 24px))', maxHeight: 'calc(100dvh - 24px)',
            margin: 'auto', padding: closeLabel ? '0' : '20px', overflow: closeLabel ? 'hidden' : 'auto', overflowWrap: 'anywhere',
            border: '1px solid var(--kx-line)', borderRadius: 'var(--kx-radius-card)',
            background: 'var(--kx-bg)', color: 'var(--kx-text)' }}>
        <form onSubmit={(event) => { event.preventDefault(); if (!disabled) confirm?.(); }}>
            {closeLabel ? <>
                <header class="prompt-dialog__header">
                    {titleNode}
                    <button ref={cancelButton} type="button" class="icon-btn prompt-dialog__close" aria-label={closeLabel}
                        title={closeLabel} disabled={cancelDisabled} onClick={cancel}>×</button>
                </header>
                <div class="prompt-dialog__body">{children}</div>
            </> : <>{titleNode}{children}</>}
            {(!closeLabel || confirm) && <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '8px', marginTop: '20px' }}>
                {!closeLabel && <button ref={cancelButton} type="button" class="pill" disabled={cancelDisabled} onClick={cancel}>{t('Cancel')}</button>}
                {confirm && <button type="submit" class="pill pill--primary" disabled={disabled}>{confirmLabel ?? t('Allow')}</button>}
            </div>}
        </form>
    </dialog>;
}
