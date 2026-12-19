import { useCallback, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { ReceivedVault } from 'app/extension-host/sync-contribution';
import { storageKey } from 'comp/settings/storage-namespace';
import { t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';
import { memberKind, memberNameLimit, normalizeMemberName, presence, type MemberKind, type Presence } from './member-state';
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

interface NameEditorProps {
    name: string;
    label: string;
    placeholder: string;
    save(value: string): void | Promise<void>;
    close(): void;
}

function NameEditor({ name, label, placeholder, save, close }: NameEditorProps) {
    const [draft, setDraft] = useState(name);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(false);
    async function submit() {
        if (saving) return;
        setSaving(true);
        setError(false);
        try {
            await save(draft);
            close();
        } catch {
            setSaving(false);
            setError(true);
        }
    }
    return <form class="device-sync__name-editor" onSubmit={e => { e.preventDefault(); void submit(); }}>
        <label>{label}
            <input type="text" maxLength={memberNameLimit} autoComplete="off" autoFocus disabled={saving}
                value={draft} placeholder={placeholder} onInput={e => setDraft(e.currentTarget.value)} />
        </label>
        <small class="muted">{t('This label stays in this browser.')}</small>
        {error && <small role="alert">{t('Could not save the device name.')}</small>}
        <div class="device-sync__actions">
            <button type="submit" class="pill pill--tinted" disabled={saving}>{t('Save name')}</button>
            <button type="button" class="link" disabled={saving} onClick={close}>{t('Cancel')}</button>
        </div>
    </form>;
}

function readName() {
    try { return normalizeMemberName(localStorage.getItem(localName) ?? ''); }
    catch { return ''; }
}

export function ThisDevice() {
    const mobile = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const kind = mobile ? 'mobile' : 'desktop';
    const [name, setName] = useState(readName);
    const [editing, edit] = useState(false);
    function save(value: string) {
        const next = normalizeMemberName(value);
        if (next) localStorage.setItem(localName, next);
        else localStorage.removeItem(localName);
        setName(next);
    }
    return <div class="device-sync__self">
        <Icon name={icons[kind]} size={19} />
        {editing ? <NameEditor name={name} label={t('This device name')} placeholder={kindLabel(kind)}
            save={save} close={() => edit(false)} /> : <>
            <span><strong>{name || kindLabel(kind)}</strong> <small class="muted">{t('This device')}</small></span>
            <button class="link" type="button" onClick={() => edit(true)}>{t('Rename')}</button>
        </>}
    </div>;
}

interface MembersProps {
    model: AppModel;
    list: Device[];
    files: FileModel[];
    paired?: Device;
    manage: boolean;
    offline: boolean;
    canShare(file: FileModel, key: string): boolean;
    selectedVaults(key: string): number;
    receive?: (copy: ReceivedVault) => void;
    removed(device: Device): void;
    failed(): void;
}

export function Members({ model, list, files, paired, manage, offline, canShare, selectedVaults,
    receive, removed, failed }: MembersProps) {
    const sync = runtime(model);
    const { enabled } = sync.config;
    const [editing, edit] = useState<string>();
    const [catalogs, setCatalogs] = useState<ReadonlySet<string>>(() => new Set());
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
            const destinations = manage ? selectedVaults(device.key) : 0;
            return <div key={device.key} class="device-sync__peer">
                <div class="device-sync__member">
                    <Icon name={kind ? icons[kind] : 'user-lock'} size={20} />
                    <span class="device-sync__member-name">
                        <strong>{name}</strong>
                        {manage && editing !== device.key && <button class="link" type="button"
                            aria-label={t('Rename {}', name)} onClick={() => edit(device.key)}>{t('Rename')}</button>}
                    </span>
                    <small data-presence={status}>{statusLabel(status)}</small>
                    {manage && <select aria-label={t('Device type for {}', name)} value={kind ?? ''}
                        onChange={event => {
                            const value = memberKind(event.currentTarget.value);
                            event.currentTarget.value = kind ?? '';
                            void sync.labelDevice(device, { kind: value }).catch(failed);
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
                {manage && editing === device.key && <NameEditor name={device.name} label={t('Device name')}
                    placeholder={deviceName({ key: device.key, name: '' })}
                    save={name => sync.labelDevice(device, { name })}
                    close={() => edit(active => active === device.key ? undefined : active)} />}
                {manage && (destinations > 0 || kind === 'headless') && <small class="muted">
                    {destinations > 0 ? t('Open vaults using this device for storage · {}', String(destinations)) :
                        t('Pairing alone does not send files. Choose vaults under Shared vaults or, if available, Storage destinations.')}
                </small>}
                {receive && enabled && <SharedVaults model={model} device={device} connected={connected}
                    offline={offline} canShare={canShare}
                    initialOpen={kind === 'headless' ? !offline : device.key === paired?.key || list.length === 1}
                    receive={receive} />}
            </div>;
        })}
        {manage && <small class="muted">{t('Device types are labels you choose in this browser.')}</small>}
    </section>;
}
