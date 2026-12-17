/** @jsxImportSource preact */
import type { ComponentChildren } from 'preact';
import { CONNECT_SETTINGS_ID } from '../../../../../core/ui-kit/src/connect/app-server';
import type { ConnectViewState } from 'ui-kit/connect';

// The marker describes the App UI even while its settings are unmounted.
// It grants no permissions and cannot select or authorize an endpoint.
export const supportsInlineSettings = () =>
    !!document.querySelector('meta[name="keewebx-connect-settings"][content="inline-v1"]');

export function mountAppSettings(controls: HTMLElement, opened: () => void, closed: () => void): void {
    const mounts = new WeakMap<HTMLElement, ShadowRoot>();
    let current: HTMLElement | undefined;
    const mount = () => {
        const slot = document.getElementById(CONNECT_SETTINGS_ID) ?? undefined;
        if (slot === current) return;
        if (current) {
            controls.remove();
            current = undefined;
            if (!slot) closed();
        }
        if (!slot) return;
        // The page supplies an empty mount, never commands or server credentials.
        let root = mounts.get(slot);
        if (!root) {
            try { root = slot.attachShadow({ mode: 'closed' }); }
            catch { return; }
            mounts.set(slot, root);
        }
        root.append(controls);
        current = slot;
        opened();
    };
    new MutationObserver(mount).observe(document.body, { childList: true, subtree: true });
    mount();
}

type Action = 'authorize' | 'revoke';
type Props = {
    state: ConnectViewState;
    onAction(name: Action, event: MouseEvent): void;
    children?: ComponentChildren;
};

const styles = `
    :host { display:block; padding:12px 16px; overflow-wrap:anywhere; }
    small, p { color:var(--kx-muted); font-size:13px; line-height:1.5; }
    strong { display:block; margin-top:4px; font-size:14px; }
    p { margin:6px 0 12px; }
    [role=alert] { color:var(--kx-error); }
    .actions { display:flex; gap:8px; flex-wrap:wrap; }
    button { font:inherit; font-weight:600; font-size:14px; cursor:pointer; min-height:44px;
        color:var(--kx-text); background:var(--kx-sub); border:none;
        border-radius:var(--kx-radius-control); padding:10px 16px; }
    .actions button:first-child { background:var(--kx-acc); color:var(--kx-acc-text); }
    button:disabled { opacity:0.65; cursor:default; }
    details { margin-top:12px; font-size:13px; }
    summary { cursor:pointer; padding:8px 0; }
    label { display:flex; gap:6px; align-items:center; }
    textarea { box-sizing:border-box; width:100%; margin-top:8px; background:var(--kx-sub); color:var(--kx-text); }
`;

export function AppSettings({ state, onAction, children }: Props) {
    const button = (name: Action) => <button type="button" data-action={name}
        disabled={state.actions[name].disabled} onClick={event => onAction(name, event)}>
        {state.actions[name].label}
    </button>;
    return <>
        <style>{styles}</style>
        <small>App server · {state.version}</small>
        <strong dir="ltr">{state.address}</strong>
        <p role={state.status === 'Error' ? 'alert' : 'status'}>{state.message}</p>
        <div class="actions">{button('authorize')}{button('revoke')}</div>
        {children}
    </>;
}
