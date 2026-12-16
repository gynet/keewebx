import { EntryActions } from './entry-actions';
import { EntryAppearance, EntryFlag, EntryColorFilter } from './entry-appearance';
import { EntryListing } from './entry-listing';
import { VaultFormatNotice } from './vault-format-notice';
import { EntryListControls } from './entry-list-controls';
import { ProtectedValue } from 'kdbxweb';
import { EntryExportActions, dragField } from './entry-export-actions';
import { EntryDiscard } from './entry-discard';
import { AppSettingsModel } from 'models/app-settings-model';
import { PasswordAudit } from './password-audit';
import { PreferenceTile } from './preference-tile';
/** A vault is open: groups and tags, the entry list, and the selected entry. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { EntryModel } from 'models/entry-model';
import type { FileModel } from 'models/file-model';
import type { GroupModel } from 'models/group-model';
import type { AttachmentModel } from 'models/attachment-model';
import { Events } from 'framework/events';
import { FileCollection } from 'collections/file-collection';
import { entryFieldText, summarizeEntry } from 'comp/app/entry-list';
import { VaultApi } from 'comp/app/vault-api';
import { fileSyncState } from 'comp/app/sync-scheduler';
import { saveVault } from 'comp/app/vault-files';
import { getSessionAccess } from 'comp/app/session-access';
import { beginPendingOperation } from './pending-operations';
import { IdleTracker } from 'comp/browser/idle-tracker';
import { DateFormat } from 'comp/i18n/date-format';
import { Icon, Mark } from 'ui-kit/mark';
import { tagColor } from 'ui-kit/tag-color';
import { storageKey } from 'comp/settings/storage-namespace';
import { PanelResizer } from 'ui-kit/panel-resizer';
import { usePanelLayout } from './panel-layout';
import { SidebarToggle, SidebarPanelIcon, useSidebarCollapse } from './sidebar-collapse';
import { t } from './i18n';
import { confirmDiscardDrafts, hasPendingDrafts, savePendingDrafts } from './pending-drafts';
import { useDeviceSyncEnabled } from './extensions/core/device-sync/runtime';
import { VaultDeviceStatus } from './extensions/core/device-sync/vault-status';
import { webDavSyncFailed } from './extensions/core/webdav/webdav-sync-alert';
import { Notes } from './notes';
import { safeWebsiteUrl } from './website-url';
import { prepareOtpDraft } from 'comp/app/entry-otp';
import { EntryEditor, applyEntryDraft } from './entry-editor';
import { EntryTemplates } from './entry-templates';
import type { EntryDraft } from './entry-editor';
import { PhoneGroups } from './phone-groups';
import { GroupIcon } from './group-appearance';
import { TrashGroups } from './group-lifecycle';
import { TagActions } from './tag-actions';
import type { GroupActionResult } from './group-actions';
import { EntryMove } from './entry-move';
import { EntryTransfer, type EntryTransferRequest } from './entry-transfer';
import { prepareEntryTransfer } from 'comp/app/entry-transfer';
import { EntryHistory } from './entry-history';
import { EntryClone } from './entry-clone';
import { EntryDelete } from './entry-delete';
import { EntrySort, sortEntries } from './entry-sort';
import { SearchControls, searchDefaults, type SearchOptions, type SearchScope } from './search-options';
import { commandKey, editingText, keyboardAvailable } from './keyboard';
import { AttachmentPreview, attachmentBytes } from './attachment-preview';
import './vault-switcher.css';
import './mobile-toolbar.css';
import { writableCreationGroup } from './creation-target';
import { localVaultLocation, vaultLocationIcon } from './vault-location';
import { LocalFileLink } from './extensions/core/linked-local-file/local-file-link';


const SYNC_LABELS: Record<string, string> = {
    saved: 'Up to date',
    pending: 'Saving…',
    syncing: 'Saving…',
    offline: 'Offline, saved on this device',
    error: 'Sync failed'
};

const kdbxName = (name: string) => (/\.kdbx$/i.test(name) ? name : `${name}.kdbx`);

interface GroupLike {
    iconId?: number | null;
    customIcon?: string | null;
    id: string;
    title: string;
    items?: GroupLike[] | null;
    visible?: boolean;
    entries?: { length: number };
}

function readExpandedGroups(): Set<string> {
    try {
        const saved: unknown = JSON.parse(localStorage.getItem(storageKey('expandedGroups')) || '[]');
        return new Set(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []);
    } catch { return new Set(); }
}

function groupPath(group: GroupModel): string {
    const names: string[] = [];
    for (let current: GroupModel | null = group; current; current = current.parentGroup) {
        names.unshift(current.title);
    }
    return names.join(' / ');
}

function isWithinGroup(group: GroupModel | null | undefined, id: string): boolean {
    for (let current = group; current; current = current.parentGroup) {
        if (current.id === id) return true;
    }
    return false;
}

function toolbarPreference(key: string): unknown {
    try { return JSON.parse(localStorage.getItem(storageKey(key)) || 'null'); }
    catch { return null; }
}

function saveToolbarPreference(key: string, value: unknown) {
    try { localStorage.setItem(storageKey(key), JSON.stringify(value)); }
    catch { /* Layout preferences are optional. */ }
}

type ToolbarPoint = { x: number; y: number };
function savedToolbarPoint(): ToolbarPoint | null {
    const point = toolbarPreference('mobileToolbarPosition') as ToolbarPoint | null;
    return point && Number.isFinite(point.x) && Number.isFinite(point.y) ? point : null;
}
function toolbarBounds() {
    const view = window.visualViewport;
    return { x: view?.offsetLeft ?? 0, y: view?.offsetTop ?? 0, width: view?.width ?? innerWidth, height: view?.height ?? innerHeight };
}
function clampToolbar(point: ToolbarPoint, width: number, height: number): ToolbarPoint {
    const view = toolbarBounds();
    return { x: Math.max(view.x + 6, Math.min(point.x, view.x + view.width - width - 6)),
        y: Math.max(view.y + 6, Math.min(point.y, view.y + view.height - height - 6)) };
}

export function Vault(props: {
    model: AppModel; version: number; onSettings(): void; onExtensions(trigger: HTMLButtonElement): void;
    onLock(): void; onOpenAnother?(): void; onSave(): void; onGenerator(): void; onCloseVault?(file: FileModel): void;
}) {
    const { model } = props;
    const layout = usePanelLayout();
    const sidebar = useSidebarCollapse('vault');
    const [mobile, setMobile] = useState(() => matchMedia('(max-width: 760px)').matches);
    const [toolbarDock, setToolbarDock] = useState<'top' | 'bottom' | 'floating'>(() => {
        const dock = toolbarPreference('mobileToolbarDock');
        return dock === 'top' ? 'top' : dock === 'floating' && savedToolbarPoint() ? 'floating' : 'bottom';
    });
    const [toolbarPosition, setToolbarPosition] = useState<ToolbarPoint | null>(savedToolbarPoint);
    const [toolbarHidden, setToolbarHidden] = useState(() => toolbarPreference('mobileToolbarHidden') === true);
    const toolbar = useRef<HTMLDivElement>(null), revealToolbar = useRef<HTMLButtonElement>(null);
    const toolbarDrag = useRef<{ x: number; y: number; left: number; top: number; width: number; height: number; moved: boolean } | null>(null);
    const suppressToolbarClick = useRef(false);
    const [toolbarPreview, setToolbarPreview] = useState<ToolbarPoint | null>(null);
    const moveToolbar = (dock: 'top' | 'bottom' | 'floating', point?: ToolbarPoint) => {
        setToolbarDock(dock); saveToolbarPreference('mobileToolbarDock', dock);
        if (point) { setToolbarPosition(point); saveToolbarPreference('mobileToolbarPosition', point); }
    };
    const endToolbarDrag = () => { toolbarDrag.current = null; setToolbarPreview(null); };
    const dragHandlers = {
        onPointerDown: (event: PointerEvent) => {
            if (!event.isPrimary || event.button !== 0) return;
            const button = event.currentTarget as HTMLButtonElement;
            const element = button.closest<HTMLElement>('.mobile-toolbar') ?? button;
            const rect = element.getBoundingClientRect();
            const controls = [...element.querySelectorAll<HTMLButtonElement>(':scope > button, :scope > .entry-more > button')];
            const index = controls.indexOf(button), hit = button.getBoundingClientRect();
            const width = index >= 0 ? controls.length * 36 + 10 : rect.width;
            const height = index >= 0 ? 46 : rect.height;
            const left = index >= 0 ? event.clientX - (5 + index * 36 + (event.clientX - hit.left) * 36 / hit.width) : rect.left;
            const top = index >= 0 ? event.clientY - (5 + (event.clientY - hit.top) * 36 / hit.height) : rect.top;
            toolbarDrag.current = { x: event.clientX, y: event.clientY, left, top, width, height, moved: false };
            suppressToolbarClick.current = false; button.setPointerCapture(event.pointerId);
        },
        onPointerMove: (event: PointerEvent) => {
            const drag = toolbarDrag.current; if (!drag) return;
            const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
            if (Math.hypot(dx, dy) > 8) drag.moved = true;
            if (drag.moved) setToolbarPreview(clampToolbar({ x: drag.left + dx, y: drag.top + dy }, drag.width, drag.height));
        },
        onPointerUp: (event: PointerEvent) => {
            const drag = toolbarDrag.current;
            if (drag?.moved) {
                const point = clampToolbar({ x: drag.left + event.clientX - drag.x, y: drag.top + event.clientY - drag.y }, drag.width, drag.height);
                const view = toolbarBounds();
                moveToolbar(point.y <= view.y + 24 ? 'top' : point.y + drag.height >= view.y + view.height - 24 ? 'bottom' : 'floating', point);
            }
            suppressToolbarClick.current = !!drag?.moved; endToolbarDrag();
        },
        onPointerCancel: endToolbarDrag,
        onLostPointerCapture: endToolbarDrag
    };
    const toolbarPoint = toolbarPreview ?? (toolbarDock === 'floating' ? toolbarPosition : null);
    const toolbarStyle = toolbarPoint ? { left: `${toolbarPoint.x}px`, right: 'auto', top: `${toolbarPoint.y}px`, bottom: 'auto', margin: '0' } : undefined;
    const hideToolbar = () => {
        setToolbarHidden(true); saveToolbarPreference('mobileToolbarHidden', true); setNavigationOpen(false);
        requestAnimationFrame(() => revealToolbar.current?.focus());
    };
    const showToolbar = () => {
        setToolbarHidden(false); saveToolbarPreference('mobileToolbarHidden', false);
        requestAnimationFrame(() => browse.current?.focus());
    };
    const [navigationOpen, setNavigationOpen] = useState(false);
    const [phoneGroups, setPhoneGroups] = useState<{ initial?: string; actions: boolean; fromNavigation: boolean; trigger: HTMLElement | null } | null>(null);
    const navigation = useRef<HTMLElement>(null);
    const groupReturnFocus = useRef<HTMLElement | null>(null);
    const browse = useRef<HTMLButtonElement>(null);
    const wasNavigationOpen = useRef(false);
    const closeNavigation = () => { setNavigationOpen(false); };
    useLayoutEffect(() => {
        if (!mobile || toolbarDock !== 'floating') return;
        const constrain = () => {
            const element = toolbar.current?.querySelector<HTMLElement>('.mobile-toolbar, .mobile-toolbar__reveal');
            if (!element) return;
            const rect = element.getBoundingClientRect();
            setToolbarPosition(point => {
                if (!point) return point;
                const next = clampToolbar(point, rect.width, rect.height);
                if (next.x === point.x && next.y === point.y) return point;
                saveToolbarPreference('mobileToolbarPosition', next); return next;
            });
        };
        constrain(); window.addEventListener('resize', constrain);
        window.visualViewport?.addEventListener('resize', constrain);
        window.visualViewport?.addEventListener('scroll', constrain);
        return () => {
            window.removeEventListener('resize', constrain);
            window.visualViewport?.removeEventListener('resize', constrain);
            window.visualViewport?.removeEventListener('scroll', constrain);
        };
    }, [mobile, toolbarDock, toolbarHidden]);
    useLayoutEffect(() => {
        if (!navigationOpen) {
            if (wasNavigationOpen.current) browse.current?.focus();
            wasNavigationOpen.current = false;
            return;
        }
        wasNavigationOpen.current = true;
        const background = [...(navigation.current?.parentElement?.children ?? [])]
            .filter((element) => element !== navigation.current && element !== toolbar.current && !element.classList.contains('navigation-backdrop') && !element.hasAttribute('inert'));
        background.forEach((element) => element.setAttribute('inert', ''));
        (groupReturnFocus.current ?? browse.current)?.focus();
        groupReturnFocus.current = null;
        return () => background.forEach((element) => element.removeAttribute('inert'));
    }, [navigationOpen]);
    useEffect(() => {
        const media = matchMedia('(max-width: 760px)');
        const resized = () => { setMobile(media.matches); if (!media.matches) setNavigationOpen(false); };
        media.addEventListener('change', resized);
        return () => media.removeEventListener('change', resized);
    }, []);
    const [filter, setFilter] = useState<SearchScope>({});
    const [options, setOptions] = useState<SearchOptions>(() => ({ ...searchDefaults, ...model.advancedSearch }));
    const vaultSurface = useRef<HTMLDivElement>(null);
    const search = useRef<HTMLInputElement>(null);
    const results = useRef<HTMLDivElement>(null);
    const [vaultId, setVaultId] = useState('');
    const [navigationError, setNavigationError] = useState('');
    const [saving, setSaving] = useState<string[]>([]);
    const [query, setQuery] = useState('');
    const [sort, setSort] = useState('title');
    const viewEpoch = getSessionAccess(model).epoch;
    const [selected, setSelected] = useState<string>();
    const [storedEditing, setEditing] = useState<({ entry: EntryModel } | { group: GroupModel; tag?: string }) & { key?: string } | null>(null);
    const editing = storedEditing && ('entry' in storedEditing ? storedEditing.entry.file as FileModel : storedEditing.group.file as FileModel).active ? storedEditing : null;
    const wasEditing = useRef(false);
    useLayoutEffect(() => {
        if (editing) { wasEditing.current = true; return; }
        if (!wasEditing.current) return;
        wasEditing.current = false;
        requestAnimationFrame(() => {
            if (getSessionAccess(model).state !== 'open' || navigationOpen
                || vaultSurface.current?.closest('[hidden], [inert]') || document.querySelector('dialog[open]')) return;
            const target = vaultSurface.current?.querySelector<HTMLButtonElement>('.entry-detail__actions button') ?? search.current;
            if (target?.getClientRects().length) target.focus({ preventScroll: true });
        });
    }, [editing]);
    const [expandedGroups, setExpandedGroups] = useState(readExpandedGroups);
    const [rootChoice, setRootChoice] = useState('');
    const [transfer, setTransfer] = useState<EntryTransferRequest | null>(null);
    const [transferMessage, setTransferMessage] = useState('');
    const beginTransfer = (entry: EntryModel) => {
        try { setTransfer(prepareEntryTransfer(model, entry)); setTransferMessage(''); }
        catch (error) { setTransferMessage(error instanceof Error ? error.message : t('Cannot move this entry.')); }
    };
    const changeExpandedGroups = (update: (ids: Set<string>) => void) => {
        setExpandedGroups((current) => {
            const next = new Set(current);
            update(next);
            try { localStorage.setItem(storageKey('expandedGroups'), JSON.stringify([...next])); }
            catch { /* Navigation remains available without persistent storage. */ }
            return next;
        });
    };
    const toggleGroup = (id: string) => changeExpandedGroups((ids) => {
        if (ids.has(id)) ids.delete(id); else ids.add(id);
    });

    const allFiles = model.files.filter(file => file.active);
    const scopeId = vaultId && !allFiles.some(file => file.id === vaultId) ? allFiles[0]?.id ?? '' : vaultId;
    const files = scopeId ? allFiles.filter(file => file.id === scopeId) : allFiles;
    const location = allFiles.length === 1 && !allFiles[0].demo ? localVaultLocation(allFiles[0].storage) : undefined;
    const shortLabel = (file: FileModel) => allFiles.some(other => other !== file && kdbxName(other.name) === kdbxName(file.name))
        ? vaultLabel(file) : kdbxName(file.name);
    const vaultLabel = (file: FileModel) => t('{} (vault {})', kdbxName(file.name), String(allFiles.indexOf(file) + 1));
    useEffect(() => {
        if (scopeId !== vaultId) {
            setVaultId(scopeId); setFilter({}); setQuery(''); setRootChoice('');
        }
        if (selected && !allFiles.some(file => file.getEntry(selected))) {
            const retained = retainedEntry.current;
            const draftFile = retained?.file as FileModel | undefined;
            if (!retained || retained.id !== selected || !draftFile?.active || !hasPendingDrafts(draftFile.id)) setSelected(undefined);
        }
        if (storedEditing && !('entry' in storedEditing ? storedEditing.entry.file as FileModel : storedEditing.group.file as FileModel).active) setEditing(null);
    }, [scopeId, props.version]);
    let searchError = '';
    if (options.regex && query) {
        try { new RegExp(query, options.cs ? '' : 'i'); }
        catch { searchError = t('Invalid regular expression. Correct it or turn off Regular expression.'); }
    }
    const prepared = model.prepareFilter({ text: query, ...filter, subGroups: AppSettingsModel.expandGroups, advanced: { ...options, excludeProtected: true } });
    const entries = useMemo(() => {
        if (searchError) return [];
        const result = model.getEntriesByFilter(prepared, new FileCollection(files));
        sortEntries(result, sort, prepared);
        return [...(result as unknown as EntryModel[])].filter(entry => (entry.file as FileModel).active && (!filter.file || (entry.file as FileModel).id === filter.file));
    }, [query, filter, options, sort, scopeId, props.version]);
    // Start a new result set at the top, but retain the scroll position on return from an entry.
    useLayoutEffect(() => {
        if (mobile && results.current) results.current.scrollTop = 0;
    }, [mobile, query, filter, options, sort, scopeId]);
    const historyFilter = options.history && query && !searchError ? { ...prepared, advanced: { ...prepared.advanced, history: false } } : undefined;

    const liveEntry = entries.find((e) => e.id === selected) ?? null;
    const retainedEntry = useRef<EntryModel | null>(null);
    if (liveEntry) retainedEntry.current = liveEntry;
    // Keep an inline draft mounted if a remote deletion/filter change removes its row.
    // Save checks membership and rejects the conflict; the user can copy or discard it.
    const entry = liveEntry ?? (retainedEntry.current && retainedEntry.current.id === selected && (retainedEntry.current.file as FileModel).active && hasPendingDrafts((retainedEntry.current.file as FileModel).id) ? retainedEntry.current : null);
    const syncEnabled = useDeviceSyncEnabled(model);
    const deviceStatus = (file: FileModel) => syncEnabled && <VaultDeviceStatus model={model} file={file} />;
    const sync = files.length === 1 ? fileSyncState(files[0]) : model.syncScheduler.summary().state;
    const browserCopy = (file: FileModel) => syncEnabled && !file.storage && !file.demo;
    const browserSaved = sync === 'saved' && files.every(browserCopy);
    const unsavedDraft = sync === 'saved' && files.some(file => hasPendingDrafts(file.id));
    const grouped = files.map(file => ({ file, groups: Array.from(file.groups).flatMap(root =>
        ((root as unknown as GroupLike).items ?? []).filter(group => group.visible !== false))
    })).filter(({ groups }) => groups.length);
    const roots = files.filter((file) => file.active).flatMap((file) =>
        Array.from(file.groups).map((group, index) => ({ file, group, index })));
    const selectedGroup = filter.group ? files.filter((file) => file.active)
        .map((file) => ({ file, group: file.getGroup(filter.group!) }))
        .find((target): target is { file: FileModel; group: GroupModel } => !!target.group) : undefined;
    const groupTarget = filter.group ? selectedGroup : roots.find(({ group }) => group.id === rootChoice);
    const tags = [...new Set(files.flatMap(file => {
        const values: string[] = [];
        file.forEachEntry({}, entry => values.push(...entry.tags));
        return values;
    }))].sort();
    const switchVault = (id: string) => {
        if (getSessionAccess(model).state !== 'open' || (id && !model.files.get(id)?.active)) return false;
        try { savePendingDrafts(); }
        catch { setNavigationError(t('Resolve the current draft before switching vaults.')); return false; }
        setNavigationError(''); setEditing(null); setSelected(undefined);
        setVaultId(id); setFilter({}); setQuery(''); setRootChoice('');
        closeNavigation();
        return true;
    };
    const saveFile = async (file: FileModel) => {
        if (saving.includes(file.id) || getSessionAccess(model).state !== 'open') return;
        const finish = beginPendingOperation(model, file.id);
        setSaving(current => [...current, file.id]); setNavigationError('');
        let startedSave = false;
        try {
            savePendingDrafts(file.id, true);
            startedSave = true;
            await saveVault(model, file);
            if (file.active && (file.dirty || file.modified)) throw new Error(t('Changes are still pending. Keep this vault open and retry saving.'));
        } catch (error) {
            if (!startedSave || !webDavSyncFailed(file)) setNavigationError(error instanceof Error ? error.message : t('Could not save this vault.'));
        }
        finally { finish(); setSaving(current => current.filter(id => id !== file.id)); }
    };
    const changeFilter = (next: SearchScope) => {
        if (!confirmDiscardDrafts()) return;
        setEditing(null);
        setFilter(next);
        setRootChoice('');
        if (navigationOpen) closeNavigation();
    };
    const openGroupManager = (id?: string) => {
        IdleTracker.regUserAction();
        if (!confirmDiscardDrafts()) return;
        setEditing(null);
        setSelected(undefined);
        setPhoneGroups({ actions: !!id, initial: id ?? groupTarget?.group.id ?? (roots.length === 1 ? roots[0].group.id : undefined), fromNavigation: navigationOpen, trigger: document.activeElement as HTMLElement | null });
        closeNavigation();
    };
    const groupChanged = (result: GroupActionResult) => {
        const file = model.files.get(result.fileId);
        setEditing(null);
        if (result.action === 'create') {
            const created = file?.getGroup(result.groupId);
            if (created) {
                changeExpandedGroups((ids) => {
                    for (let parent = created.parentGroup; parent; parent = parent.parentGroup) ids.add(parent.id);
                });
                setFilter({ group: created.id });
                setQuery('');
                setSelected(undefined);
                setRootChoice('');
            }
        } else if (result.action === 'delete') {
            const filtered = filter.group ? file?.getGroup(filter.group) : undefined;
            if (filter.group === result.groupId || isWithinGroup(filtered, result.groupId)) {
                const parent = file?.getGroup(result.parentId);
                setFilter(parent && !parent.top && parent.visible !== false ? { group: parent.id } : {});
                setRootChoice('');
            }
            if (selected) {
                const selectedEntry = file?.getEntry(selected);
                if (isWithinGroup(selectedEntry?.group as GroupModel | undefined, result.groupId)
                    || (!selectedEntry && retainedEntry.current?.file === file)) setSelected(undefined);
            }
        }
    };
    const lifecycleChanged = (group?: GroupModel) => {
        setEditing(null); setSelected(undefined); setQuery('');
        if (group) {
            setFilter({ group: group.id });
            changeExpandedGroups(ids => {
                for (let parent = group.parentGroup; parent; parent = parent.parentGroup) ids.add(parent.id);
            });
        }
    };
    const creationGroup = filter.group ? files.map(file => file.getGroup(filter.group!)).find(Boolean)
        : filter.file ? files.find(file => file.id === filter.file)?.groups[0]
        : groupTarget?.group ?? (files.length === 1 ? files[0].groups[0] : undefined);
    const canCreate = !filter.trash && writableCreationGroup(model, creationGroup);
    const newEntry = () => {
        if (!confirmDiscardDrafts()) return;
        if (!creationGroup || !canCreate) return;
        setEditing({ group: creationGroup, tag: filter.tag });
    };
    const saveEntry = (draft: EntryDraft, retain = false): EntryModel => {
        if (!editing) throw new Error('No entry is being edited.');
        if (!('entry' in editing) && !writableCreationGroup(model, editing.group)) throw new Error('The creation group is no longer available.');
        prepareOtpDraft(draft.otp);
        const saved = 'entry' in editing ? editing.entry : model.createNewEntryWithFields(editing.group, {});
        applyEntryDraft(saved, draft);
        if (!('entry' in editing) && typeof filter.color === 'string') saved.setColor(filter.color as Parameters<EntryModel['setColor']>[0]);
        model.updateTags();
        Events.emit('entry-updated', { entry: saved });
        if (retain) {
            setEditing({ entry: saved, key: editing.key ?? ('entry' in editing ? editing.entry.id : 'new') });
            return saved;
        }
        setEditing(null);
        // Keep the saved entry visible if its title, tags or search terms changed.
        setFilter({});
        setQuery('');
        setSelected(saved.id);
        return saved;
    };

    const changeSearch = (nextOptions: SearchOptions, nextScope: SearchScope) => {
        if (!confirmDiscardDrafts()) return false;
        setEditing(null); setOptions(nextOptions); setFilter(nextScope); return true;
    };
    const focusSearch = (select = true) => {
        if (!confirmDiscardDrafts()) return;
        setEditing(null); setSelected(undefined); setNavigationOpen(false);
        requestAnimationFrame(() => {
            if (getSessionAccess(model).state !== 'open' || vaultSurface.current?.closest('[hidden], [inert]')) return;
            search.current?.focus();
            if (select) search.current?.select();
            else if (search.current) search.current.setSelectionRange(search.current.value.length, search.current.value.length);
        });
    };
    const chooseEntry = (id: string, keyboard = false) => {
        if (!confirmDiscardDrafts()) return;
        setEditing(null); setSelected(id);
        if (keyboard) requestAnimationFrame(() => {
            if (getSessionAccess(model).state !== 'open' || vaultSurface.current?.closest('[hidden], [inert]')) return;
            const row = vaultSurface.current?.querySelector<HTMLButtonElement>(`[data-entry-id="${id}"]`);
            if (row?.getClientRects().length) { row.focus(); row.scrollIntoView({ block: 'nearest' }); }
            else vaultSurface.current?.querySelector<HTMLElement>('.detail')?.focus();
        });
    };
    useLayoutEffect(() => {
        const keydown = (event: KeyboardEvent) => {
            if (!keyboardAvailable(model, vaultSurface.current, event) || navigationOpen) return;
            const key = event.key.toLowerCase();
            if (commandKey(event) && !event.altKey && !event.shiftKey && key === 'f') {
                event.preventDefault(); focusSearch(); return;
            }
            if (key === 'escape' && event.target === search.current) {
                event.preventDefault();
                if (confirmDiscardDrafts()) { setEditing(null); setQuery(''); }
                return;
            }
            if (key === 'escape' && editing) {
                event.preventDefault();
                if (confirmDiscardDrafts()) setEditing(null);
                return;
            }
            if (editingText(event.target) && !(event.target === search.current && ['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key))) return;
            if (editing) return;
            if (!event.ctrlKey && !event.metaKey && !event.altKey && ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter'].includes(event.key)) {
                if (event.key === 'Enter' && event.target !== search.current) return;
                event.preventDefault();
                const current = entries.findIndex(item => item.id === selected);
                const index = event.key === 'Home' ? 0 : event.key === 'End' ? entries.length - 1
                    : event.key === 'ArrowUp' ? (current < 0 ? entries.length - 1 : Math.max(0, current - 1))
                        : Math.min(entries.length - 1, current + 1);
                if (entries[index]) chooseEntry(entries[index].id, true);
            } else if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && ['n', 'a', 'c', 'd'].includes(key)) {
                event.preventDefault();
                if (key === 'n') newEntry();
                else changeFilter(key === 'a' ? {} : key === 'd' ? { trash: true } : { color: true });
            } else if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.length === 1 && event.key !== ' '
                && !window.getSelection()?.toString()) {
                event.preventDefault();
                if (!confirmDiscardDrafts()) return;
                setQuery(current => current + event.key); focusSearch(false);
            }
        };
        window.addEventListener('keydown', keydown);
        return () => window.removeEventListener('keydown', keydown);
    });

    const sortControl = <EntrySort value={sort} onChange={next => {
        const access = getSessionAccess(model);
        if (access.state !== 'open' || !access.isCurrent(viewEpoch)) return false;
        // Sorting changes presentation only: retain selection and the mounted draft.
        setSort(next); return true;
    }} />;
    const colorControl = <EntryColorFilter value={filter.color === true ? 'any' : filter.color || undefined} onChange={color => changeFilter({ ...filter, color: color === 'any' ? true : color || undefined })} />;

    return (
        <div ref={vaultSurface}
            onKeyDownCapture={(event) => {
                if ((event.isComposing || event.keyCode === 229) && event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); }
            }}
            class={`${entry || editing ? 'vault vault--detail' : 'vault'}${navigationOpen ? ' vault--navigation' : ''}${sidebar.collapsed ? ' sidebar-folded' : ''}`}
            data-toolbar-dock={toolbarDock}
            data-toolbar-hidden={toolbarHidden}
            data-toolbar-dragging={!!toolbarPreview}
            style={{ '--sidebar-width': `${layout.sidebar}px`, '--list-width': `${layout.list}px` }}
            onKeyDown={(event) => {
                IdleTracker.regUserAction();
                if (!navigationOpen) return;
                if (event.key === 'Escape') { event.preventDefault(); closeNavigation(); }
                if (event.key === 'Tab') {
                    const controls = [navigation.current, toolbar.current].flatMap(root => [...(root?.querySelectorAll<HTMLInputElement>('button, summary, select, input, a[href], [tabindex="0"]') ?? [])])
                        .filter((button) => !button.disabled && button.getClientRects().length);
                    const first = controls[0]; const last = controls[controls.length - 1];
                    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
                    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
                }
            }}
            onClick={() => IdleTracker.regUserAction()}
        >
            {navigationOpen && <div class="navigation-backdrop" aria-hidden="true" onClick={closeNavigation} />}
            <nav ref={navigation} id="vault-navigation" class="side" aria-label={t('Vault')}>
                <div class="side__vault">
                    <Mark size={30} />
                    <span class="side__vault-text">
                        <span class="side__vault-name">{allFiles.length > 1 ? <>
                            {t('Open vaults')} <span class="open-vaults__count">{allFiles.length}</span>
                        </> : files.map(f => kdbxName(f.name)).join(', ')}</span>
                        {location && !browserSaved && <span class="side__vault-location">{location}</span>}
                        <span class={allFiles.length > 1 && sync === 'saved' && !unsavedDraft ? 'sr-only' : `sync sync--${unsavedDraft ? 'pending' : sync}`} id="sync-state">
                            <span class="sync__dot" />
                            {unsavedDraft ? t('Unsaved draft') : browserSaved ? t('Saved in browser') : t(SYNC_LABELS[sync] ?? sync)}
                        </span>
                        {allFiles.length === 1 && <LocalFileLink key={files[0].id} model={model} file={files[0]} showDeviceStatus={syncEnabled} />}
                    </span>
                    {!mobile && <SidebarToggle collapsed={sidebar.collapsed} toggle={sidebar.toggle} controls="vault-sidebar-content" label={t('folders panel')} />}
                </div>
                <div id="vault-sidebar-content" class="side__content">
                {allFiles.length === 1 && deviceStatus(allFiles[0])}
                {allFiles.length > 1 && <section class="open-vaults" aria-label={t('Open vaults')}>
                    {allFiles.map(file => {
                        const state = fileSyncState(file);
                        const location = !file.demo && localVaultLocation(file.storage);
                        const draft = hasPendingDrafts(file.id);
                        const savedLocation = state === 'saved' && !draft && location && !browserCopy(file);
                        return <div class="open-vaults__item" key={file.id} data-vault-id={file.id}>
                            <button type="button" class="open-vaults__select" aria-pressed={scopeId === file.id} onClick={() => switchVault(file.id)}>
                                <Icon name={vaultLocationIcon(file.storage)} size={18} />
                                <span class="open-vaults__label">{shortLabel(file)}</span>
                                {location && !(browserCopy(file) && state === 'saved') && <span class="side__vault-location">{location}</span>}
                                <span role="status" class={savedLocation ? 'sr-only' : 'sync--' + state}>{draft ? t('Unsaved draft') : state === 'pending' ? t('Unsaved changes') :
                                    state === 'saved' && browserCopy(file) ? t('Saved in browser') : t(SYNC_LABELS[state])}</span>
                            </button>
                            <EntryActions compact label={t('Database actions for {}', vaultLabel(file))} title={t('Database actions for {}', vaultLabel(file))}>
                                <button type="button" aria-disabled={saving.includes(file.id)} onClick={() => void saveFile(file)} aria-label={t('Save {}', vaultLabel(file))}>{t('Save database')}</button>
                                <button type="button" onClick={() => { closeNavigation(); props.onCloseVault?.(file); }} aria-label={t('Close {}', vaultLabel(file))}>{t('Close database')}</button>
                            </EntryActions>
                            {deviceStatus(file)}
                            {scopeId === file.id && <LocalFileLink model={model} file={file} showDeviceStatus={syncEnabled} />}
                        </div>;
                    })}
                </section>}
                <NavRow icon="grid" label={t('All items')} on={!Object.values(filter).some(Boolean)} onClick={() => changeFilter({})} />
                <NavRow icon="trash" label={t('Trash')} on={!!filter.trash} onClick={() => changeFilter({ trash: true })} />
                <button type="button" class="nav-row" onClick={() => openGroupManager()}>
                    <Icon name="folder" size={17} />
                    <span class="nav-row__label">{t('Manage groups')}</span>
                </button>
                {grouped.length > 0 && <h2 class="side__heading">{t('Groups')}</h2>}
                {grouped.map(({ file, groups }) => <section key={file.id} aria-label={t('Groups in {}', vaultLabel(file))}>
                    {files.length > 1 && <h3 class="side__heading">{shortLabel(file)}</h3>}
                    {groups.map(g => <GroupBranch key={g.id} group={g} selected={filter.group} onSelect={id => changeFilter({ group: id })}
                            expandedGroups={expandedGroups} onToggle={toggleGroup} onManage={openGroupManager} />)}
                </section>)}
                {tags.length > 0 && <h2 class="side__heading">{t('Tags')}</h2>}
                <div class={AppSettingsModel.tagStyle === 'dot' ? 'tags tags--dots' : 'tags'}>
                    {tags.map((tag) => (
                        <button
                            class={filter.tag === tag ? 'tag tag--on' : 'tag'}
                            style={tagColor(tag)}
                            aria-pressed={filter.tag === tag}
                            onClick={() => changeFilter(filter.tag === tag ? {} : { tag })}
                        >
                            <span class="tag__text">{tag}</span>
                        </button>
                    ))}
                </div>
                </div>
                {!mobile && <div class="sidebar-rail">
                    <button type="button" class="round" aria-label={t('All items')} title={t('All items')} onClick={() => changeFilter({})}><Icon name="grid" size={18} /></button>
                    <button type="button" class="round" aria-label={t('Browse groups')} title={t('Browse groups')} onClick={sidebar.toggle}><Icon name="folder" size={18} /></button>
                    <button type="button" class="round" aria-label={t('Trash')} title={t('Trash')} onClick={() => changeFilter({ trash: true })}><Icon name="trash" size={18} /></button>
                </div>}
                {model.settings.canOpenSettings && <button type="button" id="open-extensions" class="nav-row side__extensions"
                    aria-label={t('Extensions')} title={t('Extensions')} onClick={event => {
                        closeNavigation();
                        props.onExtensions(event.currentTarget);
                    }}>
                    <Icon name="puzzle-piece" size={18} />
                    <span class="nav-row__label">{t('Extensions')}</span>
                </button>}
                {!mobile && <div class="side__foot">
                    <EntryActions compact label={t('Database actions')} title={t('Database actions')}>
                        {allFiles.length === 1 ? <>
                            <button type="button" aria-disabled={saving.includes(allFiles[0].id)}
                                onClick={() => void saveFile(allFiles[0])} aria-label={t('Save {}', vaultLabel(allFiles[0]))}>{t('Save database')}</button>
                            <button type="button" onClick={() => { closeNavigation(); props.onCloseVault?.(allFiles[0]); }}
                                aria-label={t('Close {}', vaultLabel(allFiles[0]))}>{t('Close database')}</button>
                        </> : <button type="button" onClick={props.onSave}>{t('Save vaults')}</button>}
                    </EntryActions>
                    <span style={{ flexGrow: 1 }} />
                    {props.onOpenAnother && <button class="round" aria-label={t('Open another vault')} title={t('Open another vault')}
                        onClick={() => { setNavigationOpen(false); props.onOpenAnother?.(); }}><Icon name="plus" size={17} /></button>}
                    {model.settings.canOpenGenerator && <button type="button" class="round sidebar-generator"
                        aria-label={t('Password generator')} title={t('Password generator')}
                        onClick={() => { closeNavigation(); props.onGenerator(); }}><Icon name="key" size={17} /></button>}
                    <button hidden={!model.settings.canOpenSettings} class="round" aria-label={t('Settings')} title={t('Settings')} id="open-settings" onClick={() => { setNavigationOpen(false); props.onSettings(); }}>
                        <Icon name="gear" size={17} />
                    </button>
                    <button class="round" aria-label={t('Lock')} title={t(model.settings.autoSave ? 'Save all vaults and lock' : 'Lock vaults')} id="lock" onClick={props.onLock}>
                        <Icon name="lock" size={17} />
                    </button>
                </div>}
            </nav>

            <PanelResizer label={t('Resize folders panel')} value={layout.sidebar} min={180} max={layout.sidebarMax}
                onChange={(width) => layout.set('sidebar', width)} onReset={() => layout.reset('sidebar')} />

            <section class="list" aria-label={t('Entries')}>
                <EntryListControls
                    scope={<>
                        {allFiles.length > 1 && <label class="vault-filter">{t('Vault filter')}
                            <select class="input" aria-label={t('Vault filter')} value={scopeId} onChange={event => { if (!switchVault(event.currentTarget.value)) event.currentTarget.value = scopeId; }}>
                                <option value="">{t('All open vaults')}</option>
                                {allFiles.map(file => <option key={file.id} value={file.id}>{vaultLabel(file)}</option>)}
                            </select>
                        </label>}
                        {navigationError && <p class="error vault-filter" role="alert">{navigationError}</p>}
                        {files.length > 1 && !selectedGroup && <label class="vault-filter">{t('New entry vault')}
                            <select class="input" aria-label={t('New entry vault')} value={rootChoice} onChange={event => setRootChoice(event.currentTarget.value)}>
                                <option value="">{t('Select a vault and root…')}</option>
                                {roots.map(({ file, group }) => <option key={group.id} value={group.id}>{vaultLabel(file)} · {group.title}</option>)}
                            </select>
                        </label>}
                    </>}
                    search={<label class="search">
                        <Icon name="search" size={15} />
                        <input
                            ref={search}
                            id="search"
                            aria-invalid={!!searchError}
                            aria-describedby={searchError ? 'search-error' : undefined}
                            type="search"
                            aria-label={t('Search')}
                            placeholder={t('Search')}
                            value={query}
                            onInput={(e) => {
                                if (!confirmDiscardDrafts()) { e.currentTarget.value = query; return; }
                                setEditing(null); setQuery(e.currentTarget.value);
                            }}
                        />
                    </label>}
                    create={<button class="pill entry-list__create" disabled={!!editing || !canCreate} onClick={newEntry}>
                        {t('New entry')}
                    </button>}
                    error={searchError && <p id="search-error" class="error" role="alert" style={{ margin: '0 14px 6px' }}>{searchError}</p>}
                    sort={!mobile && sortControl}
                    color={!mobile && colorControl}
                    options={<SearchControls mobileFilters={mobile && <div class="search-options__filters">{sortControl}{colorControl}</div>}
                        model={model} files={files} options={options} scope={filter} change={changeSearch}
                        reset={() => { if (changeSearch({ ...searchDefaults, ...model.advancedSearch }, {})) setQuery(''); }} />}
                    templates={<EntryTemplates model={model} groupId={filter.group || creationGroup?.id} fileId={scopeId || filter.file} onCloseVault={props.onCloseVault} onCreated={entry => {
                        setEditing(null); setFilter({ group: (entry.group as GroupModel).id }); setQuery(''); setSelected(entry.id);
                    }} />}
                />
                <div class="list__results" ref={results}>
                    {files.map(file => <VaultFormatNotice key={file.id} file={file}
                        name={allFiles.length > 1 ? vaultLabel(file) : kdbxName(file.name)}
                        busy={saving.includes(file.id)} save={() => void saveFile(file)} />)}
                    {filter.trash && <TrashGroups model={model} onChanged={lifecycleChanged} />}
                    {filter.tag && <TagActions key={filter.tag} model={model} tag={filter.tag} onChanged={tag => {
                        setEditing(null); setSelected(undefined); setFilter(tag ? { tag } : {}); setQuery('');
                    }} />}
                    <p class="list__meta">{t('{} items', String(entries.length))}</p>
                    <EntryListing entries={entries} selected={selected} choose={chooseEntry} historyMatch={entry => !!historyFilter && !entry.matches(historyFilter)}>
                        {entries.map((e) => {
                            const s = summarizeEntry(e);
                            const subtitle = historyFilter && !e.matches(historyFilter) ? t('Match in history — open History') : s.user || s.url;
                            return (
                                <button
                                    key={e.id}
                                    class={e.id === selected ? 'entry-row entry-row--on' : 'entry-row'}
                                    data-entry={s.title}
                                    data-entry-id={e.id}
                                    aria-current={e.id === selected ? 'true' : undefined}
                                    onClick={() => chooseEntry(e.id)}
                                >
                                    <EntryFlag color={e.color} />
                                    <PreferenceTile title={s.title} icon={s.icon} customIcon={e.customIcon} url={s.url}
                                        list large={(e.file as FileModel).demo} />
                                    <span class="entry-row__text">
                                        <span class="entry-row__title" title={s.title || t('(no title)')}>{s.title || t('(no title)')}</span>
                                        <span class="entry-row__sub">{files.length > 1 ? [vaultLabel(e.file as FileModel), subtitle].filter(Boolean).join(' · ') : subtitle}</span>
                                    </span>
                                </button>
                            );
                        })}
                    </EntryListing>
                </div>
            </section>

            <PanelResizer label={t('Resize entries panel')} value={layout.list} min={240} max={layout.listMax}
                onChange={(width) => layout.set('list', width)} onReset={() => layout.reset('list')} />

            {editing ? (
                <EntryEditor model={model} key={editing.key ?? ('entry' in editing ? editing.entry.id : 'new')}
                    group={'group' in editing ? editing.group : undefined}
                    entry={'entry' in editing ? editing.entry : null}
                    tags={'tag' in editing && editing.tag ? [editing.tag] : []}
                    onSave={saveEntry} onCancel={() => setEditing(null)} />
            ) : entry ? (
                <EntryDetail key={entry.id} model={model} entry={entry} historyFilter={historyFilter} onBack={() => {
                    if (confirmDiscardDrafts()) setSelected(undefined);
                }}
                    onEdit={() => { if (confirmDiscardDrafts()) setEditing({ entry }); }}
                    onCloned={(id, groupId) => {
                        setFilter({ group: groupId }); setQuery(''); setSelected(id);
                    }}
                    onMoved={(entryId, groupId) => {
                        setFilter({ group: groupId });
                        setQuery('');
                        setSelected(entryId);
                        const group = files.map(file => file.getGroup(groupId)).find(Boolean);
                        changeExpandedGroups((ids) => {
                            for (let parent = group?.parentGroup; parent; parent = parent.parentGroup) ids.add(parent.id);
                        });
                    }}
                    transferMessage={transferMessage}
                    onTransfer={() => beginTransfer(entry)}
                    onDeleted={() => setSelected(undefined)}
                    inTrash={!!filter.trash} />
            ) : (
                <main class="detail">
                    <p class="empty">{t('Select an entry')}</p>
                    {transferMessage && <p role="status" style={{ overflowWrap: 'anywhere' }}>{t(transferMessage)}</p>}
                </main>
            )}
            {mobile && <div ref={toolbar} class="mobile-toolbar-region">
                {toolbarHidden ? <button ref={revealToolbar} type="button" class="round mobile-toolbar__reveal"
                    style={toolbarStyle} {...dragHandlers} aria-label={t('Show toolbar')} title={t('Show toolbar')}
                    onClick={() => { if (suppressToolbarClick.current) { suppressToolbarClick.current = false; return; } showToolbar(); }}><Icon name="grid" size={17} /></button>
                    : <div class="mobile-toolbar" role="group" aria-label={t('Vault tools')} style={toolbarStyle}>
                        <button ref={browse} type="button" class="round mobile-toolbar__browse mobile-vault-header__toggle"
                            aria-label={t('Browse vault')} title={navigationOpen ? t('Close navigation') : t('Browse vault')}
                            aria-expanded={navigationOpen} aria-controls="vault-navigation" onClick={() => setNavigationOpen(open => !open)}>
                            <SidebarPanelIcon open={navigationOpen} />
                        </button>
                        {props.onOpenAnother && <button type="button" class="round" aria-label={t('Open another vault')} title={t('Open another vault')}
                            onClick={() => { closeNavigation(); props.onOpenAnother?.(); }}><Icon name="plus" size={17} /></button>}
                        {model.settings.canOpenGenerator && <button type="button" class="round sidebar-generator" aria-label={t('Password generator')} title={t('Password generator')}
                            onClick={() => { closeNavigation(); props.onGenerator(); }}><Icon name="key" size={17} /></button>}
                        {model.settings.canOpenSettings && <button type="button" class="round" id="open-settings" aria-label={t('Settings')} title={t('Settings')}
                            onClick={() => { closeNavigation(); props.onSettings(); }}><Icon name="gear" size={17} /></button>}
                        <button type="button" class="round" id="lock" aria-label={t('Lock')} title={t(model.settings.autoSave ? 'Save all vaults and lock' : 'Lock vaults')}
                            onClick={() => { closeNavigation(); props.onLock(); }}><Icon name="lock" size={17} /></button>
                        <button type="button" class="round mobile-toolbar__handle" aria-label={t('Move toolbar')}
                            title={t('Drag or click to move the toolbar. Arrow keys also work.')} {...dragHandlers}
                            onClick={() => {
                                if (suppressToolbarClick.current) { suppressToolbarClick.current = false; return; }
                                moveToolbar(toolbarDock === 'top' ? 'bottom' : 'top');
                            }}
                            onKeyDown={event => {
                                if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
                                event.preventDefault();
                                const rect = event.currentTarget.parentElement!.getBoundingClientRect();
                                const point = clampToolbar({ x: rect.left + (event.key === 'ArrowLeft' ? -24 : event.key === 'ArrowRight' ? 24 : 0),
                                    y: rect.top + (event.key === 'ArrowUp' ? -24 : event.key === 'ArrowDown' ? 24 : 0) }, rect.width, rect.height);
                                moveToolbar('floating', point);
                            }}>
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                <path d="M7 21V3m-4 4 4-4 4 4M17 3v18m-4-4 4 4 4-4" />
                            </svg>
                        </button>
                        <EntryActions compact label={t('Database actions')} title={t('Database actions')}>
                            {allFiles.length === 1 ? <>
                                <button type="button" aria-disabled={saving.includes(allFiles[0].id)} aria-label={t('Save {}', vaultLabel(allFiles[0]))}
                                    onClick={() => void saveFile(allFiles[0])}>{t('Save database')}</button>
                                <button type="button" aria-label={t('Close {}', vaultLabel(allFiles[0]))}
                                    onClick={() => { closeNavigation(); props.onCloseVault?.(allFiles[0]); }}>{t('Close database')}</button>
                            </> : <button type="button" onClick={props.onSave}>{t('Save vaults')}</button>}
                            <button type="button" onClick={hideToolbar}>{t('Hide toolbar')}</button>
                        </EntryActions>
                    </div>}
            </div>}
            {phoneGroups && <PhoneGroups model={model} files={files} onChanged={groupChanged} onLifecycleChanged={lifecycleChanged} initial={phoneGroups.initial} initialActions={phoneGroups.actions}
                onClose={() => {
                    const returnTo = phoneGroups; setPhoneGroups(null);
                    if (returnTo.fromNavigation) {
                        groupReturnFocus.current = returnTo.trigger?.isConnected ? returnTo.trigger : null;
                        setNavigationOpen(true);
                    }
                    requestAnimationFrame(() => {
                        if (!returnTo.fromNavigation) {
                            if (returnTo.trigger?.isConnected) returnTo.trigger.focus();
                            else navigation.current?.querySelector<HTMLButtonElement>('.nav-row')?.focus();
                        }
                    });
                }} onSelect={group => {
                    setPhoneGroups(null); changeFilter({ group: group.id }); setQuery(''); setSelected(undefined);
                    requestAnimationFrame(() => (window.innerWidth <= 760 ? browse.current : search.current)?.focus());
                }} />}
            {transfer && <EntryTransfer model={model} request={transfer} onClose={() => setTransfer(null)} onResult={result => {
                setTransferMessage(result.message);
                if (getSessionAccess(model).state !== 'open') return;
                if (result.entryId && result.groupId) {
                    setFilter({ group: result.groupId }); setQuery(''); setSelected(result.entryId);
                    const group = allFiles.map(file => file.getGroup(result.groupId!)).find(Boolean);
                    if (group && scopeId) setVaultId((group.file as FileModel).id);
                    changeExpandedGroups(ids => {
                        for (let parent = group?.parentGroup; parent; parent = parent.parentGroup) ids.add(parent.id);
                    });
                }
            }} />}
        </div>
    );
}

function GroupBranch({ group, selected, onSelect, expandedGroups, onToggle, onManage }: {
    group: GroupLike; selected?: string; onSelect: (id: string) => void;
    expandedGroups: ReadonlySet<string>; onToggle: (id: string) => void; onManage: (id: string) => void;
}) {
    const expanded = expandedGroups.has(group.id);
    const children = Array.from(group.items ?? []).filter((child) => child.visible !== false);
    return <div class="group-branch">
        <div class="group-branch__row" onContextMenu={event => {
            event.preventDefault();
            event.currentTarget.querySelector<HTMLButtonElement>('.nav-row')?.focus();
            onManage(group.id);
        }} onKeyDown={event => {
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault(); event.stopPropagation(); onManage(group.id);
            }
        }}>
            {children.length > 0 ? <button class="group-branch__toggle" type="button"
                aria-label={t(expanded ? 'Collapse {}' : 'Expand {}', group.title)} aria-expanded={expanded}
                onClick={() => onToggle(group.id)}>
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"
                    style={{ transform: expanded ? 'rotate(90deg)' : undefined }}>
                    <path d="m4 2 4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.5" />
                </svg>
            </button> : <span class="group-branch__spacer" />}
            <button class={selected === group.id ? 'nav-row nav-row--on' : 'nav-row'} onClick={() => onSelect(group.id)}><GroupIcon group={group} /><span class="nav-row__label">{group.title}</span></button>
            <button type="button" class="group-branch__manage" aria-label={t('Manage {}', group.title)} aria-haspopup="dialog" onClick={() => onManage(group.id)}>⋯</button>
        </div>
        {expanded && children.length > 0 && <div class="group-branch__children">
            {children.map((child) => <GroupBranch key={child.id} group={child} selected={selected} onSelect={onSelect}
                expandedGroups={expandedGroups} onToggle={onToggle} onManage={onManage} />)}
        </div>}
    </div>;
}

function NavRow(props: { icon: string; label: string; on: boolean; onClick: () => void }) {
    return (
        <button class={props.on ? 'nav-row nav-row--on' : 'nav-row'} onClick={props.onClick}>
            <Icon name={props.icon} size={17} />
            <span class="nav-row__label">{props.label}</span>
        </button>
    );
}

function useOtp(entry: EntryModel): { code: string; left: number; counterBased: boolean } | null {
    const [otp, setOtp] = useState<{ code: string; left: number; counterBased: boolean } | null>(null);
    useEffect(() => {
        entry.initOtpGenerator();
        const generator = entry.otpGenerator;
        if (!generator) {
            setOtp(null);
            return;
        }
        let stopped = false;
        const tick = () =>
            generator.next((err, pass, timeLeft) => {
                if (!stopped && !err && pass) {
                    setOtp({ code: pass, left: Math.ceil((timeLeft ?? 0) / 1000), counterBased: generator.type === 'hotp' });
                }
            });
        tick();
        const timer = generator.type === 'hotp' ? undefined : setInterval(tick, 1000);
        return () => {
            stopped = true;
            clearInterval(timer);
        };
    }, [entry.id, entry.entry.fields.get('otp'), entry.entry.fields.get('TOTP Seed'), entry.entry.fields.get('TOTP Settings')]);
    return otp;
}

function EntryDetail({ model, entry, onBack, onEdit, onMoved, onCloned, onDeleted, onTransfer, transferMessage, inTrash, historyFilter }: {
    model: AppModel;
    entry: EntryModel;
    onBack: () => void;
    onEdit: () => void;
    onMoved: (entryId: string, groupId: string) => void;
    onCloned: (entryId: string, groupId: string) => void;
    onDeleted: () => void;
    onTransfer: () => void;
    transferMessage: string;
    inTrash?: boolean;
    historyFilter?: Parameters<AppModel['prepareFilter']>[0];
}) {
    const detail = useRef<HTMLElement>(null);
    const s = summarizeEntry(entry);
    const otp = useOtp(entry);
    const [reveal, setReveal] = useState(false);
    const [revealedFields, setRevealedFields] = useState<Set<string>>(new Set());
    const [copied, setCopied] = useState('');
    const [notesVersion, setNotesVersion] = useState(0);
    const [showEmpty, setShowEmpty] = useState(!AppSettingsModel.hideEmptyFields);
    const password = entry.password?.getText?.() ?? '';
    const website = safeWebsiteUrl(entry.url);
    const urlSecret = entry.entry.fields.get('URL') instanceof ProtectedValue;
    const urlVisible = !urlSecret || revealedFields.has('url');

    const copy = async (key: string, read: () => Promise<string>) => {
        const access = getSessionAccess(model);
        const epoch = access.epoch;
        try {
            access.assertOpen(epoch);
            const text = await read();
            access.assertOpen(epoch);
            await navigator.clipboard.writeText(text);
            VaultApi.copied({ text, password: key === 'password', sessionEpoch: epoch });
            access.assertOpen(epoch);
            setCopied(key);
            setTimeout(() => setCopied(''), 1500);
        } catch { setCopied(''); }
    };

    useLayoutEffect(() => {
        const keydown = (event: KeyboardEvent) => {
            if (!keyboardAvailable(model, detail.current, event) || editingText(event.target) || window.getSelection()?.toString()) return;
            const key = event.key.toLowerCase();
            let field: string | undefined;
            if (commandKey(event) && !event.shiftKey && !event.altKey) field = ({ c: 'password', b: 'user', u: 'url' } as Record<string, string>)[key];
            else if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && key === '2') field = 'otp';
            if (field) {
                event.preventDefault();
                void copy(field, () => entryFieldText(entry, field!));
            } else if (commandKey(event) && !event.altKey && ['Delete', 'Backspace'].includes(event.key)) {
                const row = event.target instanceof Element ? event.target.closest('[data-attachment]') : null;
                const button = row?.querySelector<HTMLButtonElement>('button:last-child');
                if (!row || !detail.current?.contains(row) || !button || button.disabled) return;
                event.preventDefault();
                if (window.confirm(t('Remove attachment {}?', row.getAttribute('data-attachment') ?? ''))) button.click();
            }
        };
        window.addEventListener('keydown', keydown);
        return () => window.removeEventListener('keydown', keydown);
    });

    const custom = Object.entries(entry.fields ?? {}).filter(([k]) => k !== 'otp' && k !== 'TOTP Seed' && k !== 'TOTP Settings');
    const rows: { key: string; label: string; value: string; raw: string; text: () => Promise<string>; mono?: boolean; secret?: boolean; website?: string }[] = [];
    if (entry.user || showEmpty) {
        const secret = entry.entry.fields.get('UserName') instanceof ProtectedValue;
        rows.push({ key: 'user', label: t('Username'), raw: entry.user, secret,
            value: !entry.user ? t('(empty)') : secret && !revealedFields.has('user') ? '••••••••' : entry.user,
            text: () => entryFieldText(entry, 'user') });
    }
    if (password || showEmpty) {
        rows.push({
            key: 'password',
            label: t('Password'),
            value: !password ? t('(empty)') : reveal ? password : '••••••••••••', raw: password,
            text: () => entryFieldText(entry, 'password'),
            mono: true,
            secret: true
        });
    }
    if (otp) {
        rows.push({
            key: 'otp',
            label: t('One-time code'),
            value: `${otp.code.slice(0, 3)} ${otp.code.slice(3)}`,
            raw: otp.code,
            text: () => Promise.resolve(otp.code),
            mono: true
        });
    }
    for (const [name, value] of custom) {
        const protectedValue = value as { getText?: () => string };
        const text = typeof protectedValue?.getText === 'function' ? protectedValue.getText() : String(value ?? '');
        const secret = typeof protectedValue?.getText === 'function';
        if (!text && !showEmpty) continue;
        const visible = !secret || revealedFields.has(`field:${name}`);
        rows.push({ key: `field:${name}`, label: name, raw: text,
            value: !text ? t('(empty)') : !visible ? '••••••••' : text,
            website: name.startsWith('KP2A_URL') && visible ? safeWebsiteUrl(text) : undefined,
            secret, text: () => Promise.resolve(text) });
    }

    return (
        <main ref={detail} class="detail" tabIndex={-1} aria-label={s.title}>
            {transferMessage && <p role="status" style={{ overflowWrap: 'anywhere' }}>{t(transferMessage)}</p>}
            <div class="detail__head entry-detail__head">
                <button class="round phone-only" aria-label={t('Back')} onClick={onBack} style={{ display: 'none' }}>
                    <Icon name="back" size={17} />
                </button>
                <EntryAppearance model={model} entry={entry}>
                    <PreferenceTile title={s.title} icon={s.icon} customIcon={entry.customIcon} url={s.url} large />
                </EntryAppearance>
                <div style={{ flexGrow: 1, minWidth: 0 }}>
                    <h1 class="detail__title" id="entry-title">
                        {s.title || t('(no title)')}
                    </h1>
                    <EntryFlag color={entry.color} />
                    <span class="detail__where" style={{ overflowWrap: 'anywhere' }}>{entry.groupName}</span>
                </div>
                <div class="entry-detail__actions">
                    <button class="pill pill--tinted" disabled={!!(entry.file as FileModel & { readOnly?: boolean }).readOnly} onClick={() => {
                        if (!(entry.file as FileModel & { readOnly?: boolean }).readOnly) onEdit();
                    }}><Icon name="edit" size={16} />{t('Edit')}</button>
                    <EntryActions>
                        <button type="button" class="pill" aria-haspopup="dialog"
                            onClick={() => detail.current?.querySelector<HTMLButtonElement>('.entry-icon-trigger')?.click()}>
                            {t('Change icon and color')}
                        </button>
                        <EntryMove model={model} entry={entry} onMoved={onMoved} restore={inTrash} />
                        {!inTrash && <button type="button" class="pill pill--tinted" onClick={onTransfer}>{t('Move to another vault…')}</button>}
                        {!inTrash && <EntryClone model={model} entry={entry} onCloned={onCloned} />}
                        <EntryHistory entry={entry} searchFilter={historyFilter} onRestore={() => setNotesVersion(value => value + 1)} />
                        <EntryExportActions model={model} entry={entry} />
                        <EntryDelete model={model} entry={entry} onDeleted={onDeleted} />
                        <EntryDiscard model={model} entry={entry} onDeleted={onDeleted} onChanged={() => setNotesVersion(value => value + 1)} />
                        <button type="button" class="link" onClick={() => {
                            AppSettingsModel.hideEmptyFields = showEmpty; setShowEmpty(!showEmpty);
                        }}>{t(showEmpty ? 'Hide empty fields' : 'Show empty fields')}</button>
                    </EntryActions>
                </div>
            </div>

            <PasswordAudit model={model} entry={entry} />
            {(rows.length > 0 || entry.url || showEmpty) && (
                <div class="fields">
                    {rows.map((r) => (
                        <div class="field" data-field={r.key}>
                            <span class="field__text">
                                <span class="field__label" draggable={!!r.raw} title={t('Drag to copy {} as plain text', r.label)}
                                    onDragStart={event => dragField(model, entry, r.raw, event)}>{r.label}</span>
                                <span class={r.mono ? 'field__value field__value--mono' : 'field__value'}>{r.value}</span>
                            </span>
                            {r.key === 'otp' && otp && <span class="muted" style={{ fontSize: '12px' }}>{otp.counterBased
                                ? t('Counter-based OTP; this app does not advance its counter.') : t('{} s', String(otp.left))}</span>}
                            {r.secret && (
                                <button class="icon-btn" aria-label={r.key === 'password' ? (reveal ? t('Hide password') : t('Show password'))
                                    : t(revealedFields.has(r.key) ? 'Hide {}' : 'Show {}', r.label)} onClick={() => {
                                    if (r.key === 'password') setReveal(!reveal);
                                    else setRevealedFields(current => {
                                        const next = new Set(current); if (next.has(r.key)) next.delete(r.key); else next.add(r.key); return next;
                                    });
                                }}>
                                    <Icon name="eye" size={17} />
                                </button>
                            )}
                            {r.website && <a class="field__action" href={r.website} target="_blank" rel="noopener noreferrer">{t('Open')}</a>}
                            <button class="field__action" disabled={!r.raw} onClick={() => void copy(r.key, r.text)}>
                                {copied === r.key ? t('Copied') : t('Copy')}
                            </button>
                        </div>
                    ))}
                    {(entry.url || showEmpty) && (
                        <div class="field" data-field="url">
                            <span class="field__text">
                                <span class="field__label" draggable={!!entry.url} title={t('Drag to copy {} as plain text', t('Website'))}
                                    onDragStart={event => dragField(model, entry, entry.url, event)}>{t('Website')}</span>
                                <span class="field__value">{!entry.url ? t('(empty)') : urlVisible ? entry.url : '••••••••'}</span>
                            </span>
                            {urlSecret && <button class="icon-btn" aria-label={t(urlVisible ? 'Hide Website' : 'Show Website')}
                                onClick={() => setRevealedFields(current => {
                                    const next = new Set(current); if (next.has('url')) next.delete('url'); else next.add('url'); return next;
                                })}><Icon name="eye" size={17} /></button>}
                            {website && urlVisible && <a class="field__action" href={website} target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'none' }}>
                                {t('Open')}
                            </a>}
                            <button class="field__action" disabled={!entry.url} onClick={() => void copy('url', () => entryFieldText(entry, 'url'))}>
                                {copied === 'url' ? t('Copied') : t('Copy')}
                            </button>
                        </div>
                    )}
                </div>
            )}

            {entry.tags.length > 0 && (
                <div>
                    <h2 class="section-title">{t('Tags')}</h2>
                    <div class="tags" style={{ padding: 0 }}>
                        {entry.tags.map((tag) => (
                            <span class="tag" style={tagColor(tag)}><span class="tag__text">{tag}</span></span>
                        ))}
                    </div>
                </div>
            )}

            <Notes key={`${entry.id}:${notesVersion}`} model={model} entry={entry} />

            <Attachments key={entry.id} model={model} entry={entry} />

            <dl class="detail__foot entry-metadata">
                <dt>{t('Database')}</dt><dd>{entry.fileName}</dd>
                <dt>{t('Group')}</dt><dd>{groupPath(entry.group as GroupModel)}</dd>
                <dt>{t('Created')}</dt><dd>{DateFormat.dtStr(entry.created)}</dd>
                <dt>{t('Updated')}</dt><dd>{DateFormat.dtStr(entry.updated)}</dd>
                <dt>{t('Expires')}</dt><dd>{entry.expires ? DateFormat.dtStr(entry.expires) : t('Never')}{entry.expired ? ` (${t('Expired')})` : ''}</dd>
            </dl>
        </main>
    );
}

function Attachments({ model, entry }: { model: AppModel; entry: EntryModel }) {
    const input = useRef<HTMLInputElement>(null);
    const mounted = useRef(true);
    const working = useRef(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [preview, setPreview] = useState<AttachmentModel | null>(null);
    const file = entry.file as FileModel;
    const writable = file.active && !(file as unknown as { readOnly?: boolean }).readOnly;
    useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);

    const updated = () => {
        // Binary creation is asynchronous: schedule the completed mutation too.
        file.setModified();
        Events.emit('entry-updated', { entry });
    };
    const upload = async (attachments: File[]) => {
        if (!attachments.length || working.current || !writable) {
            return;
        }
        setError('');
        const names = new Set(attachments.map((item) => item.name));
        if (names.size !== attachments.length || entry.attachments.some((item) => names.has(item.title || ''))) {
            setError(t('An attachment with this name already exists. Remove it before uploading a replacement.'));
            return;
        }
        working.current = true;
        const finished = beginPendingOperation(model, file.id);
        const access = getSessionAccess(model);
        const epoch = access.epoch;
        const canPublish = () => mounted.current && file.active &&
            !(file as unknown as { readOnly?: boolean }).readOnly &&
            ((access.state === 'open' && access.epoch === epoch) ||
                (access.state === 'securing' && access.epoch === epoch + 1));
        setBusy(true);
        let message = t('Could not read the attachment. Try selecting the file again.');
        try {
            access.assertOpen(epoch);
            const items = await Promise.all(attachments.map(async (attachment) => ({ name: attachment.name, data: await attachment.arrayBuffer() })));
            // Lock waits for this registered operation before saving/closing. Let an
            // already requested upload finish, but not after timeout or recovery.
            if (!canPublish()) {
                throw new Error('Attachment operation expired');
            }
            if (!mounted.current || !file.active) {
                return;
            }
            message = t('Could not save the attachment. Try again.');
            await entry.addAttachments(items, canPublish);
            if (file.active) {
                updated();
            }
        } catch {
            if (mounted.current) {
                setError(message);
            }
        } finally {
            finished();
            working.current = false;
            if (mounted.current) {
                setBusy(false);
            }
        }
    };
    const remove = (name: string) => {
        if (working.current || !writable) {
            return;
        }
        setError('');
        try {
            entry.removeAttachment(name);
            updated();
        } catch {
            setError(t('Could not remove the attachment. Try again.'));
        }
    };
    const download = (attachment: AttachmentModel) => {
        setError('');
        let url: string | undefined;
        const link = document.createElement('a');
        try {
            getSessionAccess(model).assertOpen();
            if (!file.active || file.getEntry(entry.id) !== entry || !entry.attachments.includes(attachment)) throw new Error('Attachment expired');
            const data = attachmentBytes(attachment);
            url = URL.createObjectURL(new Blob([new Uint8Array(data).buffer], {
                type: attachment.mimeType ?? 'application/octet-stream'
            }));
            link.href = url;
            link.download = attachment.title ?? t('Attachment');
            document.body.appendChild(link);
            link.click();
        } catch {
            setError(t('Could not download the attachment. Try again.'));
        } finally {
            link.remove();
            if (url) {
                const objectUrl = url;
                setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
            }
        }
    };

    return (
        <section class="entry-attachments" aria-label={t('Attachments')} aria-busy={busy}
            onDragOver={(event) => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); }}
            onDrop={(event) => { event.preventDefault(); event.stopPropagation(); void upload(Array.from(event.dataTransfer?.files || [])); }}>
            <div class="entry-attachments__head">
                <h2 class="section-title">{t('Attachments')}</h2>
                <button class="pill" type="button" disabled={busy || !writable} onClick={() => input.current?.click()}>
                    {busy ? t('Adding attachment…') : t('Add attachment')}
                </button>
                <input ref={input} type="file" multiple hidden aria-label={t('Attachment file')} disabled={busy || !writable}
                    onChange={(event) => {
                        const attachments = Array.from(event.currentTarget.files || []);
                        event.currentTarget.value = '';
                        void upload(attachments);
                    }} />
            </div>
            {entry.attachments.length === 0 && <p class="muted">{t('No attachments')}</p>}
            {entry.attachments.map((attachment) => (
                <div class="attachment entry-attachments__row" key={attachment.title} data-attachment={attachment.title}>
                    <Icon name="paperclip" size={16} />
                    <span class="entry-attachments__name">{attachment.title}</span>
                    <button class="link" type="button" disabled={busy} onClick={() => setPreview(attachment)}>{t('Preview')}</button>
                    <button class="link" type="button" disabled={busy} onClick={() => download(attachment)}>{t('Download')}</button>
                    <button class="link" type="button" disabled={busy || !writable}
                        onClick={() => remove(attachment.title ?? '')}>{t('Remove attachment')}</button>
                </div>
            ))}
            {error && <p class="error" role="alert">{error}</p>}
            {preview && <AttachmentPreview key={preview.title} model={model} entry={entry} attachment={preview}
                close={() => setPreview(null)} download={() => download(preview)} />}
        </section>
    );
}
