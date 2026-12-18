import { useCallback, useEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { ReceivedVault } from 'app/extension-host/sync-contribution';
import { storageKey } from 'comp/settings/storage-namespace';
import { t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';
import { memberKind, presence, type MemberKind, type Presence } from './member-state';
import { runtime } from './runtime';
import type { Device } from './store';
import { deviceName } from './vault-status';
import { SharedVaults } from './shared-vaults';

const localName = storageKey('deviceSync.localName.v1');
const icons = { desktop: 'desktop', mobile: 'mobile', headless: 'server' } as const;

function kindLabel(kind?: MemberKind) {
    switch (kind) {
        case 'desktop': return t('Desktop browser');
        case 'mobile': return t('Mobile browser');
        case 'headless': return t('Headless node');
        default: return t('Choose device type');
    }
}

function statusLabel(status: Presence) {
    switch (status) {
        case 'online': return t('Online');
        case 'connecting': return t('Connecting…');
        case 'offline': return t('This browser is offline');
        case 'paused': return t('Sync paused');
        case 'disconnected': return t('Not connected');
    }
}

function readName() {
    try { return localStorage.getItem(localName)?.trim().slice(0, 50) ?? ''; }
    catch { return ''; }
}

export function ThisDevice() {
    const mobile = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const kind = mobile ? 'mobile' : 'desktop';
    const [name, setName] = useState(readName);
    const [draft, setDraft] = useState<string>();
    const [error, setError] = useState(false);
    function save(value: string) {
        const next = value.trim().slice(0, 50);
        try {
            if (next) localStorage.setItem(localName, next);
            else localStorage.removeItem(localName);
            setName(next);
            setDraft(undefined);
        } catch { setError(true); }
    }
    return <div class="device-sync__self">
        <Icon name={icons[kind]} size={19} />
        {draft === undefined ? <>
            <span><strong>{name || kindLabel(kind)}</strong> <small class="muted">{t('This device')}</small></span>
            <button class="link" type="button" onClick={() => { setDraft(name); setError(false); }}>
                {t('Rename')}
            </button>
        </> : <form onSubmit={e => { e.preventDefault(); save(draft); }}>
            <label>{t('This device name')}
                <input type="text" maxLength={50} autoComplete="off" value={draft} placeholder={kindLabel(kind)}
                    onInput={e => setDraft(e.currentTarget.value)} />
            </label>
            <small class="muted">{t('This label stays in this browser.')}</small>
            {error && <small role="alert">{t('Could not save the device name.')}</small>}
            <div class="device-sync__actions">
                <button type="submit" class="pill pill--tinted">{t('Save name')}</button>
                <button type="button" class="link" onClick={() => setDraft(undefined)}>{t('Cancel')}</button>
            </div>
        </form>}
    </div>;
}

interface MembersProps {
    model: AppModel;
    list: Device[];
    files: FileModel[];
    paired?: Device;
    manage: boolean;
    receive?: (copy: ReceivedVault) => void;
    removed(device: Device): void;
    failed(): void;
}

export function Members({ model, list, files, paired, manage, receive, removed, failed }: MembersProps) {
    const sync = runtime(model);
    const { enabled } = sync.config;
    const [offline, setOffline] = useState(navigator.onLine === false);
    const [catalogs, setCatalogs] = useState<ReadonlySet<string>>(() => new Set());
    useEffect(() => {
        const update = () => setOffline(navigator.onLine === false);
        window.addEventListener('online', update);
        window.addEventListener('offline', update);
        return () => {
            window.removeEventListener('online', update);
            window.removeEventListener('offline', update);
        };
    }, []);
    const connected = useCallback((key: string, ready: boolean) => {
        setCatalogs(previous => {
            if (previous.has(key) === ready) return previous;
            const next = new Set(previous);
            if (ready) next.add(key);
            else next.delete(key);
            return next;
        });
    }, []);
    const members = list.map(device => ({
        device, status: presence(enabled, offline, catalogs.has(device.key), files.map(file => sync.status(file, device)))
    }));
    const count = members.filter(({ status }) => status === 'online').length;
    return <section class="device-sync__devices" aria-label={t('Paired devices')}>
        <div class="device-sync__members-heading">
            <h3>{t('Paired devices')}</h3>
            <small role="status">{t('{} of {} online', String(count), String(members.length))}</small>
        </div>
        {members.map(({ device, status }) => {
            const kind = memberKind(device.kind);
            const name = deviceName(device);
            return <div key={device.key} class="device-sync__peer">
                <div class="device-sync__member">
                    <Icon name={kind ? icons[kind] : 'user-lock'} size={20} />
                    <strong>{name}</strong>
                    <small data-presence={status}>{statusLabel(status)}</small>
                    {manage && <select aria-label={t('Device type for {}', name)} value={kind ?? ''}
                        onChange={event => {
                            const value = memberKind(event.currentTarget.value);
                            event.currentTarget.value = kind ?? '';
                            void sync.labelDevice(device, value).catch(failed);
                        }}>
                        <option value="">{kindLabel()}</option>
                        {(['desktop', 'mobile', 'headless'] as const).map(type =>
                            <option value={type} key={type}>{kindLabel(type)}</option>)}
                    </select>}
                    {manage && <button type="button" class="link" onClick={() => {
                        if (confirm(t('Unpair {}? Sharing and sync stop for all vaults. Both devices keep their copies.', name))) {
                            void sync.revoke(device).then(() => removed(device)).catch(failed);
                        }
                    }}>{t('Remove device')}</button>}
                </div>
                {receive && enabled && <SharedVaults model={model} device={device} connected={connected}
                    initialOpen={device.key === paired?.key || list.length === 1} receive={receive} />}
            </div>;
        })}
        {manage && <small class="muted">{t('Device types are labels you choose in this browser.')}</small>}
    </section>;
}
