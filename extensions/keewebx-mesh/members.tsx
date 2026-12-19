import { useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';
import { browserKind, selfName, storedName } from './device-name';
import { memberAlias, memberKind, memberNameLimit, presence, type MemberKind } from './member-state';
import { runtime } from './runtime';
import type { Device } from './store';
import { deviceName, nodePresence, statusLabel } from './vault-status';
import { HistoryRepair } from './history-repair';

const icons = { desktop: 'desktop', mobile: 'mobile', headless: 'server' } as const;

function kindLabel(kind?: MemberKind) {
    switch (kind) {
        case 'desktop': return t('Desktop browser');
        case 'mobile': return t('Mobile browser');
        case 'headless': return t('Headless node');
        default: return t('Choose device type');
    }
}

interface NameEditorProps {
    name: string;
    label: string;
    placeholder: string;
    hint: string;
    save(value: string): void | Promise<void>;
    close(): void;
}

function NameEditor({ name, label, placeholder, hint, save, close }: NameEditorProps) {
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
        <small class="muted">{hint}</small>
        {error && <small role="alert">{t('Could not save the device name.')}</small>}
        <div class="device-sync__actions">
            <button type="submit" class="pill pill--tinted" disabled={saving}>{t('Save name')}</button>
            <button type="button" class="link" disabled={saving} onClick={close}>{t('Cancel')}</button>
        </div>
    </form>;
}

export function ThisDevice({ model }: { model: AppModel }) {
    const sync = runtime(model);
    const kind = browserKind();
    const [editing, edit] = useState(false);
    return <div class="device-sync__self">
        <Icon name={icons[kind]} size={19} />
        {editing ? <NameEditor name={storedName()} label={t('This device name')} placeholder={kindLabel(kind)}
            hint={t('Paired devices can see this name.')}
            save={value => { sync.renameSelf(value); }} close={() => edit(false)} /> : <>
            <span><strong>{selfName(kindLabel(kind))}</strong> <small class="muted">{t('This device')}</small></span>
            <button class="link" type="button" aria-label={t('Rename this device')} onClick={() => edit(true)}>{t('Rename')}</button>
        </>}
    </div>;
}

interface MembersProps {
    model: AppModel;
    list: Device[];
    files: FileModel[];
    catalogs: ReadonlySet<string>;
    manage: boolean;
    offline: boolean;
    selectedVaults(key: string): number;
    removed(device: Device): void;
    failed(): void;
}

export function Members({ model, list, files, catalogs, manage, offline, selectedVaults, removed, failed }: MembersProps) {
    const sync = runtime(model);
    const { enabled } = sync.config;
    const [editing, edit] = useState<string>();
    const members = list.map(device => ({
        device, status: device.kind === 'headless' ? nodePresence(model, device.key) :
            presence(enabled, offline, catalogs.has(device.key), files.map(file => sync.status(file, device)))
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
                {manage && editing === device.key && <NameEditor name={memberAlias(device)} label={t('Device name')}
                    placeholder={device.proposedName || deviceName({ key: device.key, name: '' })}
                    hint={t('This label stays in this browser.')}
                    save={name => sync.labelDevice(device, { name })}
                    close={() => edit(active => active === device.key ? undefined : active)} />}
                {destinations > 0 && <small class="muted">
                    {t('Open vaults using this device for storage · {}', String(destinations))}
                </small>}
                {manage && enabled && <HistoryRepair model={model} peer={device.key} offline={offline} />}
            </div>;
        })}
        {manage && <small class="muted">{t('Device types are labels you choose in this browser.')}</small>}
    </section>;
}
