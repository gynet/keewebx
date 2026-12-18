import * as kdbxweb from 'kdbxweb';
import { isLocalHtml } from 'comp/browser/local-html';
import { Events } from 'framework/events';
import { Storage } from 'storage';
import { linkedFileConflict, linkedFileStorage } from '@keewebx/linked-local-file/contract';
import { SearchResultCollection } from 'collections/search-result-collection';
import { FileCollection } from 'collections/file-collection';
import { FileInfoCollection } from 'collections/file-info-collection';
import { RuntimeInfo } from 'const/runtime-info';
import { Timeouts } from 'const/timeouts';
import { AppSettingsModel } from 'models/app-settings-model';
import { EntryModel, type EntryFilter } from 'models/entry-model';
import { FileInfoModel } from 'models/file-info-model';
import { FileModel, type RemoteKey } from 'models/file-model';
import { pendingFormatFixes } from 'util/kdbxweb/compatibility';
import { SaveVerificationError } from 'util/kdbxweb/save-verification';
import { GroupModel } from 'models/group-model';
import { MenuModel } from 'models/menu/menu-model';
import { Features } from 'util/features';
import { backupFile, scheduleBackupFile, type BackupAttemptOptions } from 'comp/app/vault-backup';
import { IdGenerator } from 'util/generators/id-generator';
import { Locale } from 'util/locale';
import { Logger } from 'util/logger';
import { debounce, noop } from 'util/fn';
import { runBeforeOpen, runBeforeSync } from 'hooks/storage-guards';
import { prepareLinkCache, rememberLocalSave, saveLocalFile, type LinkCache } from 'hooks/local-save';
import { getRegisteredFileInfoFields } from 'hooks/data-registry';
import { SyncScheduler } from 'comp/app/sync-scheduler';
import { getSessionAccess } from 'comp/app/session-access';
import { canOpenProvider } from 'comp/app/vault-policy';
import { authFailure } from '@keewebx/browser-auth';
import { SettingsStore } from 'comp/settings/settings-store';
import 'util/kdbxweb/protected-value-ex';

interface StorageStat {
    rev?: string | null;
    path?: string;
    notFound?: boolean;
}

interface StorageError {
    name?: string;
    message?: string;
    code?: string;
    notFound?: boolean;
    revConflict?: boolean;
    ykError?: boolean;
    toString(): string;
}

type StorageErrorLike = StorageError | string | null | undefined;

type StorageLoadCallback = (
    err: StorageErrorLike,
    data?: ArrayBuffer,
    stat?: StorageStat | null
) => void;

type StorageStatCallback = (err: StorageErrorLike, stat?: StorageStat | null) => void;

type StorageSaveCallback = (err: StorageErrorLike, stat?: StorageStat | null) => void;

/**
 * Common provider-method shape used by app-model for dynamic `Storage[name]`
 * lookups. Individual provider classes (StorageCache, StorageWebDav) implement
 * a superset of this; the optional methods (stat/watch/getPathForName/mkdir)
 * originate from upstream KeeWeb file-system providers that are not shipped in
 * the web-only fork, but app-model still guards them with runtime checks.
 */
interface StorageProvider {
    name: string | null;
    enabled: boolean;
    load(
        path: string | null | undefined,
        opts: Record<string, unknown> | null | undefined,
        callback: StorageLoadCallback | null
    ): void;
    save(
        path: string | null | undefined,
        opts: Record<string, unknown> | null | undefined,
        data: ArrayBuffer,
        callback: StorageSaveCallback | null,
        rev?: string,
        canWrite?: () => boolean
    ): void;
    remove?(id: string, opts?: unknown, callback?: (err?: unknown) => void): void;
    stat?(
        path: string | null | undefined,
        opts: Record<string, unknown> | null | undefined,
        callback: StorageStatCallback | null
    ): void;
    watch?(path: string, callback: () => void): void;
    unwatch?(path: string): void;
    getPathForName?(name: string): string;
    mkdir?(path: string, callback: (err?: unknown) => void): void;
    prepareOpenOpts?(
        opts: Record<string, unknown>, password: kdbxweb.ProtectedValue | null,
        keyFile?: ArrayBuffer | Uint8Array | null
    ): Promise<Record<string, unknown>>;
    fileOptsToStoreOpts?(
        opts: Record<string, unknown>,
        file: FileModel,
        passwordHash?: Uint8Array
    ): Record<string, unknown> | Promise<Record<string, unknown>>;
    storeOptsToFileOpts?(
        opts: Record<string, unknown>,
        file: FileModel,
        passwordHash?: Uint8Array
    ): Record<string, unknown> | Promise<Record<string, unknown>>;
}

function getStorageProvider(name: string | null | undefined): StorageProvider | undefined {
    if (!name) {
        return undefined;
    }
    return (Storage as unknown as Record<string, StorageProvider | undefined>)[name];
}

/**
 * Upstream KeeWeb exposes a `readOnly` flag on FileModel that was only ever
 * set by desktop file-system storages (filesystem-level RO flag). The
 * web-only fork ships no such provider and never sets the flag, so it is
 * always falsy. We keep the call sites honest by reading it through this
 * helper instead of adding the property to FileModel, because adding it
 * there would imply the UI has a way to mutate it (it does not).
 */
function isReadOnly(file: FileModel): boolean {
    return (file as unknown as { readOnly?: boolean }).readOnly === true;
}

function toArrayBuffer(
    data: ArrayBuffer | Uint8Array | null | undefined
): ArrayBuffer | null {
    if (!data) {
        return null;
    }
    if (data instanceof ArrayBuffer) {
        return data;
    }
    return data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength
    ) as ArrayBuffer;
}

interface FileUnlockPromise {
    resolve: (file: FileModel) => void;
    reject: (err: Error) => void;
    unlockRes: unknown;
}

interface AdvancedSearch {
    exact?: boolean;
    protect?: boolean;
    user?: boolean;
}

interface OpenFileParams {
    shareSource?: FileInfoModel['shareSource'];
    sessionEpoch?: number;
    /** Optional UI admission guard; Classic callers keep the existing behavior. */
    canOpen?: () => boolean;
    id?: string;
    name: string;
    storage?: string;
    path?: string;
    opts?: Record<string, unknown>;
    password?: kdbxweb.ProtectedValue | null;
    keyFileData?: ArrayBuffer | Uint8Array | null;
    keyFileName?: string;
    keyFilePath?: string;
    fileData?: ArrayBuffer;
    rev?: string;
    chalResp?: Record<string, unknown>;
    encryptedPassword?: string;
    fileXml?: string;
    template?: { file: FileModel; entry: EntryModel };
}

interface SyncOptions {
    /** Only an explicit Save may rewrite an otherwise unchanged older file. */
    normalizeFormat?: boolean;
    /** Optional UI continuation guard. Omitted by Classic callers. */
    canContinue?: () => boolean;
    sessionEpoch?: number;
    storage?: string;
    path?: string;
    opts?: Record<string, unknown>;
    remoteKey?: RemoteKey | null;
    /** Explicit local-to-WebDAV migration; never use remote merge on a destination conflict. */
    saveAs?: { etag: string | null; signal: AbortSignal };
    mergeLinkedFile?: boolean;
    /** Check again before applying a disk revision, even after an explicit merge request. */
    canMergeLinkedFile?: () => boolean;
    resumeWebDav?: boolean;
    localFileChange?: { kind: 'link'; id: string; rev: string } | { kind: 'unlink' };
}

interface ConfigFileEntry {
    storage?: string;
    name?: string;
    path?: string;
    options?: Record<string, unknown>;
}

interface UserConfig {
    settings?: Record<string, unknown>;
    files?: ConfigFileEntry[];
    showOnlyFilesFromConfig?: boolean;
    advancedSearch?: AdvancedSearch;
}

type AppFilter = EntryFilter & {
    trash?: boolean;
    group?: string;
    subGroups?: boolean;
    tag?: string;
    tagLower?: string;
    text?: string;
    textLower?: string;
    textParts?: string[] | null;
    textLowerParts?: string[] | null;
    advanced?: AdvancedSearch;
};

// A linked-file conflict belongs to the open vault, not the recent-file
// record. Reopening must establish a new pair of revisions before review.
const linkedConflicts = new WeakMap<FileModel, { rev: string; editSeq: number }>();

class AppModel {
    static instance: AppModel;

    tags: string[] = [];
    files: FileCollection = new FileCollection();
    fileInfos: typeof FileInfoCollection = FileInfoCollection;
    menu: MenuModel = new MenuModel();
    filter: AppFilter = {};
    sort: string = 'title';
    settings: typeof AppSettingsModel = AppSettingsModel;
    activeEntryId: string | null = null;
    isBeta: boolean = (RuntimeInfo as { beta: boolean }).beta;
    advancedSearch: AdvancedSearch | null = null;
    memoryPasswordStorage: Record<string, { value: string; date: Date }> = {};
    fileUnlockPromise: FileUnlockPromise | null = null;
    hardwareDecryptInProgress: boolean = false;
    mainWindowBlurTimer: ReturnType<typeof setTimeout> | null = null;
    appLogger!: Logger;
    syncScheduler: SyncScheduler = new SyncScheduler(
        (file, callback) => this.syncFile(file, undefined, callback),
        () => this.settings.autoSaveInterval === -1 && getSessionAccess(this).state === 'open'
    );

    constructor() {
        Events.on('refresh', this.refresh.bind(this));
        Events.on('tags-style-changed', () => this._tagsChanged());
        Events.on('set-filter', this.setFilter.bind(this));
        Events.on('add-filter', this.addFilter.bind(this));
        Events.on('set-sort', this.setSort.bind(this));
        Events.on('empty-trash', this.emptyTrash.bind(this));
        Events.on('select-entry', this.selectEntry.bind(this));
        Events.on('unset-keyfile', this.unsetKeyFile.bind(this));
        Events.on('usb-devices-changed', this.usbDevicesChanged.bind(this));
        Events.on('main-window-blur', this.mainWindowBlur.bind(this));
        Events.on('main-window-focus', this.mainWindowFocus.bind(this));
        Events.on('main-window-will-close', this.mainWindowWillClose.bind(this));
        Events.on('hardware-decrypt-started', this.hardwareDecryptStarted.bind(this));
        Events.on('hardware-decrypt-finished', this.hardwareDecryptFinished.bind(this));

        this.appLogger = new Logger('app');
        AppModel.instance = this;
    }

    loadConfig(configLocation: string): Promise<void> {
        return new Promise<UserConfig>((resolve, reject) => {
            this.ensureCanLoadConfig(configLocation);
            this.appLogger.debug('Loading config from', configLocation);
            const ts = this.appLogger.ts();
            const xhr = new XMLHttpRequest();
            xhr.open('GET', configLocation);
            xhr.responseType = 'json';
            xhr.send();
            xhr.addEventListener('load', () => {
                let response: unknown = xhr.response;
                if (!response) {
                    const errorDesc = xhr.statusText === 'OK' ? 'Malformed JSON' : xhr.statusText;
                    this.appLogger.error('Error loading app config', errorDesc);
                    return reject('Error loading app config');
                }
                if (typeof response === 'string') {
                    try {
                        response = JSON.parse(response);
                    } catch (e) {
                        this.appLogger.error('Error parsing response', e, response);
                        return reject('Error parsing response');
                    }
                }
                const cfg = response as UserConfig;
                if (!cfg.settings) {
                    this.appLogger.error('Invalid app config, no settings section', cfg);
                    return reject('Invalid app config, no settings section');
                }
                this.appLogger.info(
                    'Loaded app config from',
                    configLocation,
                    this.appLogger.ts(ts)
                );
                resolve(cfg);
            });
            xhr.addEventListener('error', () => {
                this.appLogger.error('Error loading app config', xhr.statusText, xhr.status);
                reject('Error loading app config');
            });
        }).then((config) => {
            this.applyUserConfig(config);
        });
    }

    ensureCanLoadConfig(url: string): void {
        if (isLocalHtml()) throw new Error('Remote startup configuration is disabled in local HTML.');
        if (!Features.isSelfHosted) {
            throw 'Configs are supported only in self-hosted installations';
        }
        const link = document.createElement('a');
        link.href = url;
        const isExternal = link.host && link.host !== location.host;
        if (isExternal) {
            throw 'Loading config from this location is not allowed';
        }
    }

    applyUserConfig(config: UserConfig): void {
        if (config.settings) {
            this.settings.set(config.settings);
        }
        if (config.files) {
            if (config.showOnlyFilesFromConfig) {
                this.fileInfos.length = 0;
            }
            config.files
                .filter(
                    (file): file is Required<Pick<ConfigFileEntry, 'storage' | 'name' | 'path'>> & ConfigFileEntry =>
                        !!(
                            file &&
                            file.storage &&
                            file.name &&
                            file.path &&
                            !this.fileInfos.getMatch(file.storage, file.name, file.path)
                        )
                )
                .map(
                    (file) =>
                        new FileInfoModel({
                            id: IdGenerator.uuid(),
                            name: file.name,
                            storage: file.storage,
                            path: file.path,
                            opts: file.options
                        })
                )
                .reverse()
                .forEach((fi) => this.fileInfos.unshift(fi));
        }
        if (config.advancedSearch) {
            this.advancedSearch = config.advancedSearch;
            this.addFilter({ advanced: this.advancedSearch });
        }
    }

    addFile(file: FileModel): boolean {
        if (this.files.get(file.id)) {
            return false;
        }
        this.files.push(file);
        for (const group of file.groups) {
            this.menu.groupsSection.addItem(group);
        }
        this._addTags(file);
        this._tagsChanged();
        this.updateFileSettingsSection();

        this.refresh();

        file.on('reload', this.reloadFile.bind(this));
        file.on('change', () => {
            Events.emit('file-changed', file);
        });
        file.on('ejected', () => this.closeFile(file));
        this.syncScheduler.watch(file);

        Events.emit('file-opened');

        if (this.fileUnlockPromise) {
            this.appLogger.info('Running pending file unlock operation');
            this.fileUnlockPromise.resolve(file);
            this.fileUnlockPromise = null;
            Events.emit('unlock-message-changed', null);
        }

        return true;
    }

    reloadFile(file: FileModel): void {
        this.menu.groupsSection.replaceByFile(file, file.groups[0]);
        this.updateTags();
    }

    tagCounts: Record<string, number> = {};

    _addTags(file: FileModel): void {
        const tagsHash: Record<string, boolean> = {};
        this.tags.forEach((tag) => {
            tagsHash[tag.toLowerCase()] = true;
        });
        file.forEachEntry({}, (entry: EntryModel) => {
            for (const tag of entry.tags) {
                const key = tag.toLowerCase();
                if (!tagsHash[key]) {
                    tagsHash[key] = true;
                    this.tags.push(tag);
                }
                this.tagCounts[tag] = (this.tagCounts[tag] || 0) + 1;
            }
        });
        this.tags.sort();
    }

    _tagsChanged(): void {
        if (this.tags.length) {
            this.menu.tagsSection.scrollable = true;
            const isCloud = this.settings.tagStyle !== 'dot';
            this.menu.tagsSection.setItems(
                this.tags.map((tag) => {
                    // Deterministic hue per tag name (djb2 hash mod 360)
                    let h = 0;
                    for (let i = 0; i < tag.length; i++) {
                        h = tag.charCodeAt(i) + ((h << 5) - h);
                    }
                    const hue = Math.abs(h) % 360;
                    const count = this.tagCounts[tag] || 0;
                    const dot = `data:image/svg+xml,${encodeURIComponent(
                        `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'><circle cx='6' cy='6' r='5' fill='hsl(${hue},65%,55%)'/></svg>`
                    )}`;
                    return {
                        title: count > 0 ? `${tag} (${count})` : tag,
                        customIcon: dot,
                        cls: isCloud ? 'menu__item--tag menu__item--tag-cloud' : 'menu__item--tag menu__item--tag-dot',
                        itemStyle: isCloud ? `--tag-hue:${hue}` : undefined,
                        filterKey: 'tag',
                        filterValue: tag,
                        editable: true
                    };
                })
            );
        } else {
            this.menu.tagsSection.scrollable = false;
            this.menu.tagsSection.removeAllItems();
        }
    }

    updateTags(): void {
        const oldTags = this.tags.slice();
        this.tags.splice(0, this.tags.length);
        this.tagCounts = {};
        for (const file of this.files) {
            this._addTags(file);
        }
        if (oldTags.join(',') !== this.tags.join(',')) {
            this._tagsChanged();
        }
    }

    renameTag(from: string, to: string): void {
        this.files.forEach((file) => file.renameTag && file.renameTag(from, to));
        this.updateTags();
    }

    closeAllFiles(): void {
        if (!this.files.hasOpenFiles()) {
            return;
        }
        for (const file of this.files) {
            file.close();
            this.fileClosed(file);
        }
        this.files.length = 0;
        this.menu.groupsSection.removeAllItems();
        this.menu.tagsSection.scrollable = false;
        this.menu.tagsSection.removeAllItems();
        this.menu.filesSection.removeAllItems();
        this.updateFileSettingsSection();
        this.tags.splice(0, this.tags.length);
        this.filter = {};
        this.menu.select({ item: this.menu.allItemsItem });
        Events.emit('all-files-closed');
    }

    closeFile(file: FileModel): void {
        file.close();
        this.fileClosed(file);
        this.files.remove(file);
        this.updateTags();
        this.menu.groupsSection.removeByFile(file);
        this.updateFileSettingsSection();
        this.menu.select({ item: this.menu.allItemsSection.items[0] });
        Events.emit('one-file-closed');
    }

    /**
     * Bind the static "File" entry in the Settings sidebar to the first
     * open database and toggle its visibility. This is the #17-era UX
     * tweak: a fixed "File" tab next to General/Shortcuts/About so users
     * don't have to realise the filename-labelled item below IS the file
     * settings entry. Dynamic filename entries stay untouched.
     */
    private updateFileSettingsSection(): void {
        const section = this.menu.fileSettingsSection;
        const item = section.items[0];
        if (this.files.length > 0) {
            (item as unknown as { set(p: Record<string, unknown>): void }).set({
                file: this.files[0]
            });
            section.set({ visible: true });
        } else {
            (item as unknown as { set(p: Record<string, unknown>): void }).set({
                file: null
            });
            section.set({ visible: false });
        }
    }

    emptyTrash(): void {
        this.files.forEach((file) => file.emptyTrash && file.emptyTrash());
        this.refresh();
    }

    setFilter(filter: AppFilter): void {
        this.filter = this.prepareFilter(filter);
        this.filter.subGroups = this.settings.expandGroups;
        if (!this.filter.advanced && this.advancedSearch) {
            this.filter.advanced = this.advancedSearch;
        }
        const entries = this.getEntries();
        if (!this.activeEntryId || !entries.get(this.activeEntryId)) {
            const firstEntry = entries[0] as EntryModel | undefined;
            this.activeEntryId = firstEntry ? firstEntry.id : null;
        }
        Events.emit('filter', { filter: this.filter, sort: this.sort, entries });
        if (this.activeEntryId) {
            Events.emit('entry-selected', entries.get(this.activeEntryId));
        } else {
            Events.emit('entry-selected', undefined);
        }
    }

    refresh(): void {
        this.setFilter(this.filter);
    }

    selectEntry(entry: { id: string }): void {
        this.activeEntryId = entry.id;
        this.refresh();
    }

    addFilter(filter: AppFilter): void {
        this.setFilter(Object.assign(this.filter, filter));
    }

    setSort(sort: string): void {
        this.sort = sort;
        this.setFilter(this.filter);
    }

    getEntries(): SearchResultCollection {
        const entries = this.getEntriesByFilter(this.filter, this.files);
        entries.sortEntries(this.sort, this.filter);
        if (this.filter.trash) {
            this.addTrashGroups(entries);
        }
        return entries;
    }

    getEntriesByFilter(filter: AppFilter, files: FileCollection): SearchResultCollection {
        const preparedFilter = this.prepareFilter(filter);
        const entries = new SearchResultCollection();

        files.forEach((file) => {
            file.forEachEntry(preparedFilter, (entry) => {
                entries.push(entry);
            });
        });

        return entries;
    }

    addTrashGroups(collection: SearchResultCollection): void {
        this.files.forEach((file) => {
            const trashGroup = file.getTrashGroup && file.getTrashGroup();
            if (trashGroup) {
                trashGroup.getOwnSubGroups().forEach((group) => {
                    collection.unshift(GroupModel.fromGroup(group, file, trashGroup));
                });
            }
        });
    }

    prepareFilter(filter: AppFilter): AppFilter {
        const prepared: AppFilter = { ...filter };

        prepared.textLower = prepared.text ? prepared.text.toLowerCase() : '';
        prepared.textParts = null;
        prepared.textLowerParts = null;

        const exact = prepared.advanced && prepared.advanced.exact;
        if (!exact && prepared.text) {
            const textParts = prepared.text.split(/\s+/).filter((s: string) => s);
            if (textParts.length) {
                prepared.textParts = textParts;
                prepared.textLowerParts = (prepared.textLower ?? '').split(/\s+/).filter((s: string) => s);
            }
        }

        prepared.tagLower = prepared.tag ? prepared.tag.toLowerCase() : '';

        return prepared;
    }

    getFirstSelectedGroupForCreation(): { group: GroupModel; file: FileModel } {
        const selGroupId = this.filter.group;
        let file: FileModel | undefined;
        let group: GroupModel | undefined;
        if (selGroupId) {
            this.files.some((f) => {
                file = f;
                group = f.getGroup(selGroupId);
                return !!group;
            });
        }
        if (!group) {
            file = this.files.find((f) => f.active && !isReadOnly(f));
            if (!file) {
                throw new Error('No writable file available for creation');
            }
            group = file.groups[0];
        }
        if (!file || !group) {
            throw new Error('Unable to resolve target group for creation');
        }
        return { group, file };
    }

    completeUserNames(part: string): string[] {
        const userNames = new Map<string, number>();
        this.files.forEach((file) => {
            file.forEachEntry(
                { text: part, textLower: part.toLowerCase(), advanced: { user: true } },
                (entry) => {
                    const userName = entry.user;
                    if (userName) {
                        userNames.set(userName, (userNames.get(userName) || 0) + 1);
                    }
                }
            );
        });
        const matches = [...userNames];
        matches.sort((x, y) => y[1] - x[1]);
        const maxResults = 5;
        if (matches.length > maxResults) {
            matches.length = maxResults;
        }
        return matches.map((m) => m[0]);
    }

    getEntryTemplates(): Array<{ file: FileModel; entry: EntryModel }> {
        const entryTemplates: Array<{ file: FileModel; entry: EntryModel }> = [];
        this.files.forEach((file) => {
            file.forEachEntryTemplate?.((entry) => {
                entryTemplates.push({ file, entry });
            });
        });
        return entryTemplates;
    }

    canCreateEntries(): boolean {
        return this.files.some((f) => f.active && !isReadOnly(f));
    }

    createNewEntry(args?: { template?: { file: FileModel; entry: EntryModel } }): EntryModel {
        const sel = this.getFirstSelectedGroupForCreation();
        if (args?.template) {
            if (sel.file !== args.template.file) {
                sel.file = args.template.file;
                sel.group = args.template.file.groups[0];
            }
            const templateEntry = args.template.entry;
            const newEntry = EntryModel.newEntry(sel.group, sel.file);
            newEntry.copyFromTemplate(templateEntry);
            return newEntry;
        } else {
            return EntryModel.newEntry(sel.group, sel.file, {
                tag: this.filter.tag
            });
        }
    }

    createNewEntryWithFields(group: GroupModel, fields: Record<string, unknown>): EntryModel {
        return EntryModel.newEntryWithFields(group, fields);
    }

    createNewGroup(): GroupModel {
        const sel = this.getFirstSelectedGroupForCreation();
        return GroupModel.newGroup(sel.group, sel.file);
    }

    createNewGroupWithName(group: GroupModel, file: FileModel, name: string): GroupModel {
        const newGroup = GroupModel.newGroup(group, file);
        newGroup.setName(name);
        return newGroup;
    }

    createNewTemplateEntry(): EntryModel {
        const file = this.getFirstSelectedGroupForCreation().file;
        const group = file.getEntryTemplatesGroup() || file.createEntryTemplatesGroup();
        return EntryModel.newEntry(group, file);
    }

    createDemoFile(): boolean {
        const access = getSessionAccess(this);
        const epoch = access.epoch;
        access.assertOpen(epoch);
        if (!this.files.getByName('Demo')) {
            const demoFile = new FileModel({ id: IdGenerator.uuid() });
            demoFile.openDemo(() => {
                try { access.assertOpen(epoch); } catch { demoFile.close(); return; }
                this.addFile(demoFile);
            });
            return true;
        } else {
            return false;
        }
    }

    createNewFile(name: string | null, callback?: (file: FileModel) => void, onError?: (error: unknown) => void): void {
        const access = getSessionAccess(this);
        const epoch = access.epoch;
        access.assertOpen(epoch);
        if (!name) {
            for (let i = 0; ; i++) {
                name = Locale.openNewFile + (i || '');
                if (!this.files.getByName(name) && !this.fileInfos.getByName(name)) {
                    break;
                }
            }
        }
        const newFile = new FileModel({ id: IdGenerator.uuid() });
        newFile.create(name, () => {
            try { access.assertOpen(epoch); } catch (error) { newFile.close(); onError?.(error); return; }
            this.addFile(newFile);
            callback?.(newFile);
        });
    }

    openFile(params: OpenFileParams, callback: (err?: unknown, file?: FileModel) => void): void {
        const access = getSessionAccess(this);
        try { access.assertOpen(); } catch (error) { callback(error); return; }
        if (params.canOpen && !params.canOpen()) { callback(new Error('Open canceled')); return; }
        params.sessionEpoch = access.epoch;
        const logger = new Logger('open', params.name);
        logger.info('File open request');

        // Bytes supplied by a file picker have no relationship to a saved
        // slot, even if the filename and KDBX root match. Reusing its ID can
        // turn an older export into a newly authorized write on other devices.
        if (params.fileData && !params.storage && !params.shareSource) {
            this.openFileWithData(params, callback, null, params.fileData, true);
            return;
        }
        const fileInfo: FileInfoModel | undefined = params.id
            ? this.fileInfos.get(params.id)
            : this.fileInfos.getMatch(params.storage, params.name, params.path);

        // A received copy must have a fresh local slot, even if the name or
        // the catalog changed while its password form was open.
        if (params.shareSource && (fileInfo || this.fileInfos.some(info => info.shareSource?.id === params.shareSource?.id))) {
            callback(new Error('Duplicate file'));
            return;
        }
        if (!params.opts && fileInfo && fileInfo.opts) {
            params.opts = fileInfo.opts;
        }

        if (fileInfo && fileInfo.modified) {
            logger.info('Open file from cache because it is modified');
            this.openFileFromCache(
                params,
                (err, file) => {
                    if (!err && file) {
                        logger.info('Sync just opened modified file');
                        setTimeout(() => this.syncFile(file), 0);
                    }
                    callback(err, file);
                },
                fileInfo
            );
        } else if (params.fileData) {
            logger.info('Open file from supplied content');
            // params.storage === 'file' was a desktop/Electron code path;
            // in the web-only fork, Storage['file'] is never present, so the
            // branch is effectively a no-op. Keep it so that any future file
            // provider can be re-enabled without touching app-model.
            const fileStorage = getStorageProvider('file');
            if (params.storage === 'file' && fileStorage?.stat) {
                fileStorage.stat(params.path, null, (err, stat) => {
                    if (err) {
                        return callback(err);
                    }
                    params.rev = stat?.rev ?? undefined;
                    this.openFileWithData(params, callback, fileInfo ?? null, params.fileData!);
                });
            } else {
                this.openFileWithData(params, callback, fileInfo ?? null, params.fileData, true);
            }
        } else if (!params.storage) {
            logger.info('Open file from cache as main storage');
            if (fileInfo) {
                this.openFileFromCache(params, callback, fileInfo);
            } else {
                callback(Locale.openFileNoCacheError);
            }
        } else if (
            fileInfo &&
            fileInfo.openDate &&
            fileInfo.rev === params.rev &&
            params.storage !== linkedFileStorage &&
            fileInfo.storage !== 'file' &&
            !fileInfo.cacheInvalid && !this.settings.disableOfflineStorage
        ) {
            logger.info('Open file from cache because it is latest');
            this.openFileFromCache(
                params,
                (err, file) => {
                    const errObj = err as StorageError | undefined;
                    if (errObj) {
                        if (errObj.name === 'KdbxError' || errObj.ykError) {
                            return callback(err);
                        }
                        logger.info(
                            'Error loading file from cache, trying to open from storage',
                            err
                        );
                        this.openFileFromStorage(params, callback, fileInfo, logger, true);
                    } else {
                        callback(err, file);
                    }
                },
                fileInfo
            );
        } else if (
            !fileInfo ||
            !fileInfo.openDate ||
            params.storage === linkedFileStorage ||
            params.storage === 'file' ||
            fileInfo.cacheInvalid || this.settings.disableOfflineStorage
        ) {
            this.openFileFromStorage(params, callback, fileInfo ?? null, logger);
        } else {
            logger.info('Open file from cache, will sync after load', params.storage);
            this.openFileFromCache(
                params,
                (err, file) => {
                    if (!err && file) {
                        logger.info('Sync just opened file');
                        setTimeout(() => this.syncFile(file), 0);
                        callback(err, file);
                    } else {
                        const errObj = err as StorageError | undefined;
                        if (errObj?.name === 'KdbxError' || errObj?.ykError) {
                            return callback(err);
                        }
                        logger.info(
                            'Error loading file from cache, trying to open from storage',
                            err
                        );
                        this.openFileFromStorage(params, callback, fileInfo, logger, true);
                    }
                },
                fileInfo
            );
        }
    }

    openFileFromCache(
        params: OpenFileParams,
        callback: (err?: unknown, file?: FileModel) => void,
        fileInfo: FileInfoModel
    ): void {
        Storage.cache.load(fileInfo.id, null, (err, data) => {
            let loadErr: unknown = err;
            if (!data) {
                loadErr = Locale.openFileNoCacheError;
            }
            new Logger('open', params.name).info('Loaded file from cache', loadErr);
            if (loadErr) {
                callback(loadErr);
            } else {
                this.openFileWithData(params, callback, fileInfo, data as ArrayBuffer);
            }
        });
    }

    openFileFromStorage(
        params: OpenFileParams,
        callback: (err?: unknown, file?: FileModel) => void,
        fileInfo: FileInfoModel | null,
        logger: Logger,
        noCache?: boolean
    ): void {
        const storage = getStorageProvider(params.storage);
        if (!storage?.prepareOpenOpts || !params.opts) {
            this.openFileFromStorageWithOpts(params, callback, fileInfo, logger, noCache);
            return;
        }
        const access = getSessionAccess(this);
        const epoch = params.sessionEpoch ?? access.epoch;
        const opts = params.opts;
        const keyFile = params.keyFileData ?? (this.settings.rememberKeyFiles === 'data' && fileInfo?.keyFileHash
            ? FileModel.createKeyFileWithHash(fileInfo.keyFileHash) : undefined);
        Promise.resolve().then(() => storage.prepareOpenOpts!(opts, params.password ?? null, keyFile)).then(prepared => {
            access.assertOpen(epoch);
            if (params.canOpen && !params.canOpen()) throw new Error('Open canceled');
            // Plaintext connection credentials belong to this request, never the recent record.
            this.openFileFromStorageWithOpts({ ...params, opts: prepared }, callback, fileInfo, logger, noCache);
        }).catch(callback);
    }

    private openFileFromStorageWithOpts(
        params: OpenFileParams,
        callback: (err?: unknown, file?: FileModel) => void,
        fileInfo: FileInfoModel | null,
        logger: Logger,
        noCache?: boolean
    ): void {
        logger.info('Open file from storage', params.storage);
        const storage = getStorageProvider(params.storage);
        if (!storage) {
            callback('Storage not available: ' + params.storage);
            return;
        }
        const openErr = runBeforeOpen(params.storage, fileInfo ?? null);
        if (openErr) {
            callback(openErr);
            return;
        }
        const storageLoad = () => {
            logger.info('Load from storage');
            storage.load(params.path, params.opts, (err, data, stat) => {
                if (err) {
                    if (params.storage !== linkedFileStorage && fileInfo && fileInfo.openDate &&
                        !fileInfo.cacheInvalid && !this.settings.disableOfflineStorage) {
                        logger.info('Open file from cache because of storage load error', err);
                        this.openFileFromCache(params, callback, fileInfo);
                    } else {
                        logger.info('Storage load error', err);
                        callback(err);
                    }
                } else {
                    logger.info('Open file from content loaded from storage');
                    params.fileData = data;
                    params.rev = (stat && stat.rev) || undefined;
                    const needSaveToCache = storage.name !== 'file';
                    this.openFileWithData(
                        params,
                        callback,
                        fileInfo,
                        data as ArrayBuffer,
                        needSaveToCache
                    );
                }
            });
        };
        const cacheRev = (fileInfo && fileInfo.rev) || null;
        if (params.storage !== linkedFileStorage && cacheRev && storage.stat) {
            logger.info('Stat file');
            storage.stat(params.path, params.opts, (err, stat) => {
                if (
                    !noCache &&
                    fileInfo && !fileInfo.cacheInvalid &&
                    storage.name !== 'file' &&
                    (err || (stat && stat.rev === cacheRev)) &&
                    !this.settings.disableOfflineStorage
                ) {
                    logger.info(
                        'Open file from cache because ' + (err ? 'stat error' : 'it is latest'),
                        err
                    );
                    this.openFileFromCache(params, callback, fileInfo);
                } else if (stat) {
                    logger.info(
                        'Open file from storage (' + stat.rev + ', local ' + cacheRev + ')'
                    );
                    storageLoad();
                } else {
                    logger.info('Stat error', err);
                    callback(err);
                }
            });
        } else {
            storageLoad();
        }
    }

    openFileWithData(
        params: OpenFileParams,
        callback: (err?: unknown, file?: FileModel) => void,
        fileInfo: FileInfoModel | null,
        data: ArrayBuffer,
        updateCacheOnSuccess?: boolean
    ): void {
        const access = getSessionAccess(this);
        const epoch = params.sessionEpoch ?? access.epoch;
        try { access.assertOpen(epoch); } catch (error) { callback(error); return; }
        if (params.canOpen && !params.canOpen()) { callback(new Error('Open canceled')); return; }
        const logger = new Logger('open', params.name);
        let needLoadKeyFile = false;
        const fileStorage = getStorageProvider('file');
        if (!params.keyFileData && fileInfo && fileInfo.keyFileName) {
            params.keyFileName = fileInfo.keyFileName;
            if (this.settings.rememberKeyFiles === 'data' && fileInfo.keyFileHash) {
                params.keyFileData = FileModel.createKeyFileWithHash(fileInfo.keyFileHash);
            } else if (this.settings.rememberKeyFiles === 'path' && fileInfo.keyFilePath) {
                params.keyFilePath = fileInfo.keyFilePath;
                if (fileStorage?.enabled) {
                    needLoadKeyFile = true;
                }
            }
        } else if (params.keyFilePath && !params.keyFileData && !fileInfo) {
            needLoadKeyFile = true;
        }
        const importing = !fileInfo && params.fileData && !params.storage && !params.shareSource;
        let name = params.name;
        if (importing) {
            for (let i = 2; this.fileInfos.getMatch(null, name, null) || this.files.getByName(name); i++) {
                name = params.name + ' (' + i + ')';
            }
        }
        const file = new FileModel({
            id: fileInfo ? fileInfo.id : IdGenerator.uuid(),
            name,
            storage: params.storage,
            path: params.path,
            keyFileName: params.keyFileName,
            keyFilePath: params.keyFilePath,
            backup: fileInfo?.backup || null,
            chalResp: params.chalResp
        });
        if (params.encryptedPassword && fileInfo) {
            file.encryptedPassword = fileInfo.encryptedPassword;
            file.encryptedPasswordDate = fileInfo.encryptedPasswordDate || new Date();
        }
        const openComplete = (err?: unknown): void => {
            if (err) {
                return callback(err);
            }
            try { access.assertOpen(epoch); } catch (error) { file.close(); callback(error); return; }
            if (params.canOpen && !params.canOpen()) { file.close(); callback(new Error('Open canceled')); return; }
            // Compare the original name and decrypted root before adding a
            // second editor. Never reuse an open vault's ID or its grants.
            const duplicate = importing && this.files.some(other =>
                other.active && !other.storage && other.name === params.name && other.uuid === file.uuid);
            if (duplicate || this.files.get(file.id)) {
                file.close();
                return callback('Duplicate file id');
            }
            if (fileInfo && fileInfo.modified) {
                if (fileInfo.editState) {
                    logger.info('Loaded local edit state');
                    file.setLocalEditState(fileInfo.editState);
                }
                logger.info('Mark file as modified');
                file.modified = true;
            }
            if (fileInfo) {
                file.syncDate = fileInfo.syncDate;
            }
            const rev = params.rev || (fileInfo && fileInfo.rev) || null;
            const confirmStorage = this.setFileOpts(file, params.opts).then(() => {
                if (file.storage === linkedFileStorage && !fileInfo?.modified) {
                    return Storage[linkedFileStorage].confirmVault(file.path ?? '', file.db.getDefaultGroup().uuid.id,
                        () => access.state === 'open' && access.isCurrent(epoch) && params.canOpen?.() !== false);
                }
            });
            confirmStorage.then(() => {
                try { access.assertOpen(epoch); } catch (error) { file.close(); callback(error); return; }
                if (params.canOpen && !params.canOpen()) { file.close(); callback(new Error('Open canceled')); return; }
                const localData = updateCacheOnSuccess && !file.storage ? data : undefined;
                const db = file.db, editSeq = file.editSeq;
                // Imported local bytes are primary storage even when remote caching is off.
                if (localData) file.dirty = true;
                // addFile and the open callback may start a synchronous edit.
                const confirmImport = !file.storage || file.storage === linkedFileStorage ?
                    rememberLocalSave(this, file, data, !!localData) : undefined;
                this.addToLastOpenFiles(file, rev, !!file.storage && !!updateCacheOnSuccess, params.shareSource);
                if (updateCacheOnSuccess && file.storage && !this.settings.disableOfflineStorage) {
                    logger.info('Save loaded file to cache');
                    Storage.cache.save(file.id, null, data, (error) => {
                        const info = this.fileInfos.get(file.id);
                        if (error || this.settings.disableOfflineStorage || !info || info.rev !== rev || file.db !== db || file.editSeq !== editSeq || file.syncing) return;
                        info.cacheInvalid = false;
                        this.fileInfos.save();
                    }, () => !this.settings.disableOfflineStorage);
                }
                this.addFile(file);
                // Enqueue the import before calling consumers: they may edit and save
                // synchronously. Never capture their newer edit sequence for these old bytes.
                if (localData && file.dirty && !file.syncing && file.db === db && file.editSeq === editSeq) {
                    Storage.cache.save(file.id, null, localData, (error) => {
                        if (!error) confirmImport?.();
                        if (!file.active || this.files.get(file.id) !== file || file.db !== db ||
                            file.editSeq !== editSeq || file.syncing || !file.dirty) return;
                        file.set({ dirty: !!error, syncError: error
                            ? 'Browser storage could not save this vault. Keep it open and download an encrypted copy.' : null });
                    });
                }
                callback(null, file);
                this.fileOpened(file, data, params);
            }, (error) => { file.close(); callback(error); });
        };
        const open = (): void => {
            const keyFileBuf: ArrayBuffer | null = toArrayBuffer(params.keyFileData);
            file.open(
                params.password ?? null,
                data,
                keyFileBuf,
                openComplete
            );
        };
        if (needLoadKeyFile && fileStorage?.load && params.keyFilePath) {
            fileStorage.load(params.keyFilePath, {}, (err, loaded) => {
                if (err) {
                    logger.info('Storage load error', err);
                    callback(err);
                } else {
                    params.keyFileData = (loaded as ArrayBuffer | undefined) ?? null;
                    open();
                }
            });
        } else {
            open();
        }
    }

    importFileWithXml(params: OpenFileParams, callback: (err?: unknown) => void): void {
        const access = getSessionAccess(this);
        const epoch = access.epoch;
        try { access.assertOpen(epoch); } catch (error) { callback(error); return; }
        const logger = new Logger('import', params.name);
        logger.info('File import request with supplied xml');
        const file = new FileModel({
            id: IdGenerator.uuid(),
            name: params.name,
            storage: params.storage,
            path: params.path
        });
        if (!params.fileXml) {
            return callback('Missing fileXml in import params');
        }
        file.importWithXml(params.fileXml, (err) => {
            logger.info('Import xml complete ' + (err ? 'with error' : ''), err);
            if (err) {
                return callback(err);
            }
            try { access.assertOpen(epoch); } catch (error) { file.close(); callback(error); return; }
            this.addFile(file);
            this.fileOpened(file);
        });
    }

    addToLastOpenFiles(file: FileModel, rev: string | null, cacheInvalid = false, shareSource?: FileInfoModel['shareSource']): void {
        this.appLogger.debug(
            'Add last open file',
            file.id,
            file.name,
            file.storage,
            file.path,
            rev
        );
        const dt = new Date();
        // Grab the pre-existing FileInfoModel (if any) BEFORE the remove/unshift
        // below, so we can carry forward descriptor-only fields that live
        // exclusively on the FileInfoModel row and have no FileModel source
        // of truth. Without this, every re-open constructs a fresh
        // FileInfoModel with defaults, silently wiping the passkey
        // registration (#9) on any password-fallback re-open.
        const existingFileInfo = this.fileInfos.get(file.id);
        this.getStoreOpts(file).then((storeOpts) => {
            // Registered descriptors belong to this exact storage destination. They have
            // no FileModel counterpart and must survive replacing a recent-file row.
            const extra = existingFileInfo?.storage === file.storage && existingFileInfo.path === file.path
                ? Object.fromEntries([...getRegisteredFileInfoFields().keys()].map(key =>
                    [key, (existingFileInfo as unknown as Record<string, unknown>)[key]])) : {};
            const fileInfo = new FileInfoModel({
                ...JSON.parse(JSON.stringify(extra)),
                id: file.id,
                name: file.name,
                storage: file.storage,
                path: file.path,
                opts: storeOpts,
                modified: file.modified,
                cacheInvalid,
                shareSource: shareSource ?? existingFileInfo?.shareSource ?? null,
                editState: file.getLocalEditState(),
                rev,
                syncDate: file.syncDate || dt,
                openDate: dt,
                backup: file.backup,
                // chalResp on FileModel can now be a live challenge-response
                // function (Passkey PRF groundwork, #9). FileInfoModel persists
                // to JSON so only the legacy descriptor variant is round-trippable;
                // drop function-typed chalResp here — the re-open flow will
                // re-acquire the passkey callback via registration/UI.
                chalResp: typeof file.chalResp === 'function' ? null : file.chalResp
            });
            // Passkey quick unlock (#9) carry-forward: FileInfoModel is the sole
            // owner of these four fields (FileModel has no passkey state), so
            // if we don't copy them from the previous row they're gone after a
            // single password-fallback re-open. The registration ritual (button
            // click + WebAuthn prompt + HKDF unwrap) is expensive; silently
            // dropping it after one password unlock would be a nasty UX trap.
            if (existingFileInfo) {
                fileInfo.passkeyCredentialId = existingFileInfo.passkeyCredentialId;
                fileInfo.passkeyPrfSalt = existingFileInfo.passkeyPrfSalt;
                fileInfo.passkeyWrappedKey = existingFileInfo.passkeyWrappedKey;
                fileInfo.passkeyCreatedDate = existingFileInfo.passkeyCreatedDate;
            }
            switch (this.settings.rememberKeyFiles) {
                case 'data':
                    fileInfo.set({
                        keyFileName: file.keyFileName || null,
                        keyFileHash: file.getKeyFileHash()
                    });
                    break;
                case 'path':
                    fileInfo.set({
                        keyFileName: file.keyFileName || null,
                        keyFilePath: file.keyFilePath || null
                    });
            }
            if (
                this.settings.deviceOwnerAuth === 'file' &&
                file.encryptedPassword &&
                file.encryptedPasswordDate
            ) {
                const maxDate = new Date(file.encryptedPasswordDate);
                maxDate.setMinutes(
                    maxDate.getMinutes() + this.settings.deviceOwnerAuthTimeoutMinutes
                );
                if (maxDate > new Date()) {
                    fileInfo.encryptedPassword = file.encryptedPassword;
                    fileInfo.encryptedPasswordDate = file.encryptedPasswordDate;
                }
            }
            this.fileInfos.remove(file.id);
            this.fileInfos.unshift(fileInfo);
            this.fileInfos.save();
        });
    }

    getStoreOpts(file: FileModel): Promise<Record<string, unknown> | null> {
        const opts = file.opts;
        const storage = getStorageProvider(file.storage);
        if (storage?.fileOptsToStoreOpts && opts) {
            const passwordHash = this._getPasswordHash(file);
            return Promise.resolve(
                storage.fileOptsToStoreOpts(opts, file, passwordHash ?? undefined)
            );
        }
        return Promise.resolve(null);
    }

    setFileOpts(file: FileModel, opts: Record<string, unknown> | undefined): Promise<void> {
        const storage = getStorageProvider(file.storage);
        if (storage?.storeOptsToFileOpts && opts) {
            const passwordHash = this._getPasswordHash(file);
            return Promise.resolve(
                storage.storeOptsToFileOpts(opts, file, passwordHash ?? undefined)
            ).then((fileOpts) => {
                file.opts = fileOpts;
            });
        }
        return Promise.resolve();
    }

    /**
     * Extract the master password's SHA-256 hash from an open file's
     * credentials. Returns null if the file has no db or no passwordHash
     * (e.g. key-file-only databases).
     */
    private _getPasswordHash(file: FileModel): Uint8Array | null {
        try {
            const hash = file.db?.credentials?.passwordHash;
            if (hash && typeof hash.getBinary === 'function') {
                return hash.getBinary();
            }
        } catch {
            // File not open or credentials unavailable
        }
        return null;
    }

    fileOpened(file: FileModel, data?: ArrayBuffer, params?: OpenFileParams): void {
        if (data && (!file.storage || file.storage === linkedFileStorage) && !file.demo) {
            Storage[linkedFileStorage]?.rememberRevision(file.db, data, 'opened');
        }
        const fileStorage = getStorageProvider('file');
        if (file.storage === 'file' && fileStorage?.watch) {
            fileStorage.watch(
                file.path,
                debounce(() => {
                    this.syncFile(file);
                }, Timeouts.FileChangeSync)
            );
        }
        if (file.isKeyChangePending(true)) {
            Events.emit('key-change-pending', { file });
        }
        const backup = file.backup;
        if (data && backup && backup.enabled && backup.pending) {
            this.scheduleBackupFile(file, data);
        }
        if (this.settings.deviceOwnerAuth) {
            this.saveEncryptedPassword(file, params);
        }
    }

    fileClosed(file: FileModel): void {
        const fileStorage = getStorageProvider('file');
        if (file.storage === 'file' && fileStorage?.unwatch) {
            fileStorage.unwatch(file.path);
        }
    }

    removeFileInfo(id: string): void {
        Storage.cache.remove(id);
        this.fileInfos.remove(id);
        this.fileInfos.save();
    }

    getFileInfo(file: FileModel): FileInfoModel | undefined {
        return (
            this.fileInfos.get(file.id) ||
            this.fileInfos.getMatch(file.storage, file.name, file.path)
        );
    }

    syncFile(file: FileModel, options?: SyncOptions, callback?: (err?: unknown) => void): void {
        const access = getSessionAccess(this);
        if (access.state !== 'open' && !(access.state === 'securing' && options?.sessionEpoch === access.epoch)) {
            callback?.('Session access suspended');
            return;
        }
        if (file.demo) {
            if (callback) callback();
            return;
        }
        if (file.syncing) {
            if (callback) callback('Sync in progress');
            return;
        }
        if (!file.active) {
            if (callback) callback('File is closed');
            return;
        }
        const syncOptions: SyncOptions = options ?? {};
        const syncEpoch = access.epoch;
        const syncDb = file.db;
        const admitted = () => !syncOptions.canContinue || syncOptions.canContinue();
        const canStart = () => admitted() && access.isCurrent(syncEpoch) && file.active && !file.syncing &&
            this.files.get(file.id) === file && file.db === syncDb &&
            (access.state === 'open' || (access.state === 'securing' && syncOptions.sessionEpoch === syncEpoch));
        const logger = new Logger('sync', file.name);
        const storageName = syncOptions.storage || file.storage || null;
        const storageProvider = getStorageProvider(storageName);
        const linked = storageName === linkedFileStorage;
        runBeforeSync(storageName, this.getFileInfo(file));
        let path = syncOptions.path || file.path;
        const opts = (syncOptions.opts || file.opts) ?? undefined;
        if (
            storageProvider?.getPathForName &&
            (!path || storageName !== file.storage)
        ) {
            path = storageProvider.getPathForName(file.name);
        }
        const optionsForLogging: SyncOptions = { ...syncOptions };
        if (optionsForLogging.opts && optionsForLogging.opts.password) {
            optionsForLogging.opts = { ...optionsForLogging.opts };
            optionsForLogging.opts.password = '***';
        }
        if (storageName === 'webdav') logger.info('Sync started', storageName);
        else logger.info('Sync started', storageName, path, optionsForLogging);
        const existingFileInfo = file.created ? this.fileInfos.get(file.id) : this.getFileInfo(file);
        const localFileChange = syncOptions.localFileChange;
        if (localFileChange && (existingFileInfo?.id !== file.id || !this.settings.canSaveTo ||
            this.settings.disableOfflineStorage || !Storage.cache.enabled || (file as FileModel & { readOnly?: boolean }).readOnly ||
            (localFileChange.kind === 'link' ? file.storage || !Storage[linkedFileStorage].canCreateLink || !canOpenProvider(linkedFileStorage)
                : file.storage !== linkedFileStorage || !file.path))) {
            callback?.('This vault’s local file setting cannot be changed.');
            return;
        }
        if (syncOptions.saveAs && (file.storage || file.demo || !existingFileInfo ||
            !this.settings.canSaveTo || !this.settings.webdav || !Storage.webdav.enabled ||
            this.settings.disableOfflineStorage || !Storage.cache.enabled ||
            storageName !== 'webdav' || !path || (file as FileModel & { readOnly?: boolean }).readOnly)) {
            callback?.('This vault cannot be saved to WebDAV.');
            return;
        }
        const startSync = (resolvedFileInfo: FileInfoModel): void => {
            if (!canStart()) { callback?.('Sync request expired'); return; }
            if (syncOptions.normalizeFormat && pendingFormatFixes(syncDb) && !file.modified && !isReadOnly(file)) {
                file.setModified();
            }
            file.setSyncProgress();
            // A registered save may finish while immediate locking waits for it, but not
            // after timeout/recovery has advanced the session again.
            const canContinue = () => admitted() && file.active && this.files.get(file.id) === file &&
                ((access.isCurrent(syncEpoch) && (access.state === 'open' || access.state === 'securing')) ||
                    (access.state === 'securing' && access.epoch === syncEpoch + 1));
            let completed = false;
            let verified = false;
            let cached = !resolvedFileInfo.cacheInvalid && !file.dirty;
            const complete = (err?: unknown, remoteError = false): void => {
                if (completed) return;
                completed = true;
                if (!file.active) {
                    if (callback) callback('File is closed');
                    return;
                }
                logger.info('Sync finished', err || 'no error');
                const errStr = err
                    ? typeof err === 'string'
                        ? err
                        : (err as { toString?: () => string }).toString?.() ?? String(err)
                    : null;
                if (syncOptions.saveAs || localFileChange) {
                    file.setSyncComplete(file.path, file.storage, errStr || 'Save destination request expired');
                    callback?.(err instanceof Error ? err.message : err || 'Save destination request expired');
                    return;
                }
                if (file.setSyncComplete(path ?? null, storageName, errStr, remoteError) === false) {
                    callback?.('The database changed before saving completed.');
                    return;
                }
                if (!err && linked) linkedConflicts.delete(file);
                if (!err && verified && !file.dirty) Events.emit('save-verify-passed', { file });
                this.getStoreOpts(file).then((storeOpts) => {
                    resolvedFileInfo.set({
                        name: file.name,
                        storage: storageName,
                        path,
                        opts: storeOpts,
                        modified: file.dirty ? resolvedFileInfo.modified : file.modified,
                        editState: file.dirty
                            ? resolvedFileInfo.editState
                            : file.getLocalEditState(),
                        syncDate: file.syncDate,
                        chalResp: file.chalResp
                    });
                    if (this.settings.rememberKeyFiles === 'data') {
                        resolvedFileInfo.set({
                            keyFileName: file.keyFileName || null,
                            keyFileHash: file.getKeyFileHash()
                        });
                    }
                    if (!this.fileInfos.get(resolvedFileInfo.id)) {
                        this.fileInfos.unshift(resolvedFileInfo);
                    }
                    this.fileInfos.save();
                    if (callback) {
                        callback(err);
                    }
                });
            };
            const continueOrFail = (): boolean => {
                if (canContinue()) return true;
                complete('Sync request expired');
                return false;
            };
            const getVerifiedData = (done: (data?: ArrayBuffer, error?: unknown) => void): void => {
                if (!continueOrFail()) return;
                const verify = linked || !!localFileChange || !!syncOptions.saveAs || !!pendingFormatFixes(file.db) || this.settings.saveVerify;
                file.getDataForSync((data, error) => {
                    if (error instanceof SaveVerificationError) {
                        // No unverified bytes were written; retain the recoverable live model.
                        file.dirty = true;
                        Events.emit('save-verify-failed', { file, error: error.message });
                    }
                    if (!error && !continueOrFail()) return;
                    if (!error && data && verify) verified = true;
                    done(data, error);
                }, verify);
            };
            if (localFileChange) {
                const oldPath = file.path;
                const target = localFileChange.kind === 'link' ? localFileChange : undefined;
                const current = () => canContinue() && file.db === syncDb && this.settings.canSaveTo &&
                    !this.settings.disableOfflineStorage && (!target || canOpenProvider(linkedFileStorage));
                const forgetUnused = (id: string) => {
                    const unused = () => !this.fileInfos.some(info => info.storage === linkedFileStorage && info.path === id);
                    if (unused()) void Storage[linkedFileStorage].forget(id, unused).catch((err) => logger.error('Error releasing file access', err));
                };
                const canReuseCache = () => file.db === syncDb && !file.dirty && !file.modified && !file.passwordChanged &&
                    !file.keyFileChanged && !resolvedFileInfo.cacheInvalid && !resolvedFileInfo.modified &&
                    file.editSeq === file.syncStartEditSeq;
                const getFreshData = (done: Parameters<typeof getVerifiedData>[0]) => {
                    // An initial import can still be waiting for the browser cache.
                    // A pending format repair alone must not overwrite the original.
                    if (target && pendingFormatFixes(syncDb) && !file.modified && !resolvedFileInfo.modified &&
                        !file.passwordChanged && !file.keyFileChanged && file.editSeq === file.syncStartEditSeq) {
                        void Storage[linkedFileStorage].openedDestination(syncDb, target.id).then(original => {
                            if (!continueOrFail()) return;
                            if (original) done(original);
                            else getVerifiedData(done);
                        }, complete);
                        return;
                    }
                    getVerifiedData(done);
                };
                const getLinkData = (done: (data?: ArrayBuffer, error?: unknown, cache?: LinkCache) => void) => {
                    if (!canReuseCache()) return getFreshData(done);
                    void prepareLinkCache(this, file, resolvedFileInfo.id, localFileChange.kind).then(cache => {
                        if (!continueOrFail()) return;
                        if (!canReuseCache()) return complete('Save destination request expired');
                        if (cache.bytes) done(cache.bytes, undefined, cache);
                        else getFreshData((data, error) => done(data, error, cache));
                    }).catch(complete);
                };
                getLinkData((data, error, cache) => {
                    if (!data || error) return complete(error || 'No file data');
                    if (cache && !canReuseCache()) return complete('Save destination request expired');
                    const editState = file.getLocalEditState();
                    const savingChanges = file.dirty || file.modified || resolvedFileInfo.modified;
                    const afterCache = (cacheError?: unknown) => {
                        if (cacheError || !current()) return complete(cacheError || 'Save destination request expired');
                        if (!savingChanges && !cache?.bytes) rememberLocalSave(this, file, data);
                        if (verified) Storage[linkedFileStorage].rememberBrowserSave(syncDb, data, true);
                        void (async () => {
                            const rev = target ? await Storage[linkedFileStorage].saveDestination(target.id, data, target.rev,
                                syncDb, current) : null;
                            if (!current()) throw new Error('Save destination request expired');
                            const properties = {
                                name: file.name, chalResp: typeof file.chalResp === 'function' ? null : file.chalResp,
                                storage: target ? linkedFileStorage : null,
                                path: target?.id ?? null, opts: null, rev,
                                syncDate: target ? new Date() : null,
                                cacheInvalid: false, modified: file.editSeq !== file.syncStartEditSeq, editState,
                                ...(this.settings.rememberKeyFiles === 'data'
                                    ? { keyFileName: file.keyFileName || null, keyFileHash: file.getKeyFileHash() } : {})
                            };
                            // Keep the previous recent record until both the encrypted data
                            // and the new destination metadata have been written.
                            SettingsStore.saveRequired('file-info', this.fileInfos.map(info => info === resolvedFileInfo
                                ? { ...JSON.parse(JSON.stringify(info)), ...properties } : info));
                            completed = true;
                            resolvedFileInfo.set(properties);
                            file.set({ storage: properties.storage, path: properties.path, opts: null, syncDate: properties.syncDate });
                            file.setSyncComplete(properties.path, properties.storage, null);
                            if (!file.dirty) Events.emit('save-verify-passed', { file });
                            if (!target && oldPath) forgetUnused(oldPath);
                            callback?.();
                        })().catch(err => {
                            if (target) forgetUnused(target.id);
                            complete(err);
                        });
                    };
                    // A change of destination may also be the only save of
                    // a pending edit. A clean switch should never add history.
                    if (cache?.bytes) {
                        afterCache();
                    } else if (savingChanges) {
                        saveLocalFile(this, file, resolvedFileInfo.id, data, current, afterCache, target ? 'browser' : 'unlink');
                    } else {
                        Storage.cache.save(resolvedFileInfo.id, null, data, afterCache, current, cache?.beforeWrite);
                    }
                });
                return;
            }
            if (syncOptions.saveAs) {
                const destination = syncOptions.saveAs;
                // Keep the local recent record and recovery bytes until the remote write AND
                // checked metadata persistence succeed. No failure arms automatic remote retries.
                const fail = (error: unknown) => {
                    if (completed) return;
                    completed = true;
                    file.setSyncComplete(file.path, file.storage, String(error));
                    callback?.(error);
                };
                const current = () => canContinue() && file.db === syncDb && !destination.signal.aborted;
                const hash = this._getPasswordHash(file);
                Storage.webdav.fileOptsToStoreOpts(opts ?? {}, file, hash ?? undefined).then((storedOpts) => {
                    if (hash) kdbxweb.ByteUtils.zeroBuffer(hash);
                    if (!current()) { fail('Save destination request expired'); return; }
                    getVerifiedData((data, error) => {
                        if (error || !data) { fail(error || 'No file data'); return; }
                        if (!current()) { fail('Save destination request expired'); return; }
                        const savedEditState = file.getLocalEditState();
                        Storage.cache.save(resolvedFileInfo.id, null, data, (cacheError) => {
                            if (cacheError) { fail(cacheError); return; }
                            if (!current()) { fail('Save destination request expired'); return; }
                            Storage.webdav.saveAs(path!, opts ?? {}, data, destination.etag, destination.signal, (saveError, rev) => {
                                if (saveError) { fail(saveError); return; }
                                if (!current()) { fail('Save destination request expired; a remote copy may exist'); return; }
                                const syncDate = new Date();
                                const changed = file.editSeq !== file.syncStartEditSeq;
                                const properties = { storage: 'webdav', path, opts: storedOpts, rev: rev ?? null,
                                    syncDate, modified: changed, editState: savedEditState };
                                try {
                                    SettingsStore.saveRequired('file-info', this.fileInfos.map((info) => info === resolvedFileInfo
                                        ? { ...JSON.parse(JSON.stringify(info)), ...properties } : info));
                                } catch {
                                    fail('The remote copy was written, but its connection could not be saved. The local vault is retained.');
                                    return;
                                }
                                completed = true;
                                file.opts = opts ?? null;
                                file.syncDate = syncDate;
                                file.setSyncComplete(path!, 'webdav', null);
                                resolvedFileInfo.set(properties);
                                callback?.();
                            });
                        });
                    });
                }, (error) => { if (hash) kdbxweb.ByteUtils.zeroBuffer(hash); fail(error); });
                return;
            }
            if (!storageName || !storageProvider) {
                if (!file.modified && !file.dirty && resolvedFileInfo.id === file.id) {
                    logger.info('Local, not modified');
                    return complete();
                }
                logger.info('Local, save to cache');
                getVerifiedData((data, err) => {
                    if (err || !data) {
                        return complete(err || 'No file data');
                    }
                    const current = () => canContinue() && file.db === syncDb;
                    saveLocalFile(this, file, resolvedFileInfo.id, data, current, (saveErr) => {
                        logger.info('Saved to cache', saveErr || 'no error');
                        if (!saveErr) Storage[linkedFileStorage]?.rememberBrowserSave(syncDb, data, verified);
                        complete(saveErr);
                        if (!saveErr) {
                            this.scheduleBackupFile(file, data);
                        }
                    });
                });
            } else {
            const maxLoadLoops = 3;
            let loadLoops = 0;
            const finishStorageError = (err: unknown): void => {
                if (!file.dirty || this.settings.disableOfflineStorage) {
                    return complete(err, true);
                }
                getVerifiedData((data, verificationError) => {
                    if (verificationError || !data) return complete(verificationError || err, true);
                    const cacheDb = file.db;
                    Storage.cache.save(resolvedFileInfo.id, null, data, (cacheErr) => {
                        if (!continueOrFail()) return;
                        if (file.db !== cacheDb) return complete('The database changed before saving completed.');
                        if (!cacheErr) {
                            if (linked) rememberLocalSave(this, file, data);
                            resolvedFileInfo.cacheInvalid = false;
                            if (file.editSeq === file.syncStartEditSeq) file.dirty = false;
                        }
                        complete(err, true);
                    });
                });
            };
            const finishLinkedConflict = (rev?: string | null): void => {
                if (rev) linkedConflicts.set(file, { rev, editSeq: file.editSeq });
                else linkedConflicts.delete(file);
                finishStorageError(linkedFileConflict);
            };
            const loadFromStorageAndMerge = (observedRev?: string | null): void => {
                if (!continueOrFail()) return;
                if (linked && (!observedRev || (file.modified && !syncOptions.mergeLinkedFile))) {
                    return finishLinkedConflict(observedRev);
                }
                const allowsMerge = () => !linked || (
                    file.editSeq === file.syncStartEditSeq &&
                    (syncOptions.mergeLinkedFile === true || !file.modified) &&
                    (syncOptions.canMergeLinkedFile?.() ?? true)
                );
                if (++loadLoops === maxLoadLoops) {
                    return complete('Too many load attempts');
                }
                logger.info('Load from storage, attempt ' + loadLoops);
                storageProvider.load(path, opts, (err, data, stat) => {
                    if (!continueOrFail()) return;
                    logger.info('Load from storage', stat, err || 'no error');
                    if (!file.active) {
                        return complete('File is closed');
                    }
                    if (err) {
                        return complete(err, true);
                    }
                    if (!data) {
                        return complete('No file data');
                    }
                    // A native editor can save again between stat and load. A merge
                    // request only covers the revision observed by this sync.
                    if (linked && stat?.rev !== observedRev) return finishLinkedConflict(stat?.rev);
                    file.mergeOrUpdate(
                        data,
                        syncOptions.remoteKey ?? null,
                        (mergeErr) => {
                            logger.info('Merge complete', mergeErr || 'no error');
                            this.refresh();
                            if (mergeErr) {
                                if (canContinue() && !allowsMerge()) return finishLinkedConflict(observedRev);
                                if (
                                    (mergeErr as StorageError).code === 'InvalidKey'
                                ) {
                                    logger.info(
                                        'Remote key changed, request to enter new key'
                                    );
                                    Events.emit('remote-key-changed', { file });
                                }
                                return complete(mergeErr);
                            }
                            if (stat && stat.rev) {
                                logger.info('Update rev in file info');
                                resolvedFileInfo.rev = stat.rev;
                                if (linked) Storage[linkedFileStorage].rememberLinkedRevision(file.db, stat.rev);
                            }
                            file.syncDate = new Date();
                            if (file.modified) {
                                logger.info(
                                    'Updated sync date, saving modified file'
                                );
                                saveToCacheAndStorage();
                            } else if (file.dirty) {
                                resolvedFileInfo.cacheInvalid = true;
                                if (this.settings.disableOfflineStorage) {
                                    logger.info(
                                        'File is dirty and cache is disabled'
                                    );
                                    return complete(mergeErr);
                                }
                                logger.info(
                                    'Saving not modified dirty file to cache'
                                );
                                const cacheDb = file.db;
                                Storage.cache.save(
                                    resolvedFileInfo.id,
                                    null,
                                    data,
                                    (cacheErr) => {
                                        if (!continueOrFail()) return;
                                        if (file.db !== cacheDb) return complete('The database changed before saving completed.');
                                        if (cacheErr) {
                                            return complete(cacheErr);
                                        }
                                        if (linked) rememberLocalSave(this, file, data);
                                        resolvedFileInfo.cacheInvalid = false;
                                        if (file.editSeq === file.syncStartEditSeq) file.dirty = false;
                                        logger.info(
                                            'Complete, remove dirty flag'
                                        );
                                        complete();
                                    }
                                );
                            } else {
                                logger.info('Complete, no changes');
                                complete();
                            }
                        },
                        () => canContinue() && allowsMerge()
                    );
                });
            };
            const saveToStorage = (data: ArrayBuffer): void => {
                if (!continueOrFail()) return;
                logger.info('Save data to storage');
                const dataDb = file.db;
                if (linked && this.settings.canSaveTo === false) {
                    return complete('Saving linked local files is disabled by the host.');
                }
                const storageRev =
                    resolvedFileInfo.storage === storageName
                        ? resolvedFileInfo.rev ?? undefined
                        : undefined;
                storageProvider.save(
                    path,
                    opts,
                    data,
                    (err, stat) => {
                        if (!continueOrFail()) return;
                        if (file.db !== dataDb) return complete('The database changed before saving completed.');
                        if (err && (err as StorageError).revConflict) {
                            if (linked) return finishLinkedConflict();
                            logger.info('Save rev conflict, reloading from storage');
                            loadFromStorageAndMerge();
                        } else if (err) {
                            logger.info('Error saving data to storage');
                            complete(err, true);
                        } else {
                            if (stat && stat.rev) {
                                logger.info('Update rev in file info');
                                resolvedFileInfo.rev = stat.rev;
                                if (linked) Storage[linkedFileStorage].rememberLinkedRevision(dataDb, stat.rev);
                            }
                            if (stat && stat.path) {
                                logger.info('Update path in file info', stat.path);
                                file.path = stat.path;
                                resolvedFileInfo.path = stat.path;
                                path = stat.path;
                            }
                            resolvedFileInfo.cacheInvalid = !cached;
                            file.syncDate = new Date();
                            logger.info(
                                'Save to storage complete, update sync date'
                            );
                            this.scheduleBackupFile(file, data);
                            complete();
                        }
                    },
                    storageRev,
                    linked || storageName === 'webdav'
                        ? () => canContinue() && file.db === dataDb && this.settings.canSaveTo !== false : undefined
                );
            };
            const saveToCacheAndStorage = (): void => {
                logger.info('Getting file data for saving');
                getVerifiedData((data, err) => {
                    if (err || !data) {
                        return complete(err || 'No file data');
                    }
                    if (storageName === 'file') {
                        logger.info('Saving to file storage');
                        saveToStorage(data);
                    } else if (!file.dirty) {
                        logger.info(
                            'Saving to storage, skip cache because not dirty'
                        );
                        saveToStorage(data);
                    } else if (this.settings.disableOfflineStorage) {
                        cached = false;
                        logger.info(
                            'Saving to storage because cache is disabled'
                        );
                        saveToStorage(data);
                    } else {
                        logger.info('Saving to cache');
                        const cacheDb = file.db;
                        Storage.cache.save(
                            resolvedFileInfo.id,
                            null,
                            data,
                            (cacheErr) => {
                                if (!continueOrFail()) return;
                                if (file.db !== cacheDb) return complete('The database changed before saving completed.');
                                cached = !cacheErr;
                                if (!cacheErr) {
                                    if (linked) rememberLocalSave(this, file, data);
                                    resolvedFileInfo.cacheInvalid = false;
                                    if (file.editSeq === file.syncStartEditSeq) file.dirty = false;
                                }
                                logger.info(cacheErr ? 'Cache unavailable, trying storage' : 'Saved to cache, saving to storage');
                                saveToStorage(data);
                            }
                        );
                    }
                });
            };
            // New offline edits still go through the normal encrypted cache path.
            // Only an explicit, verified recovery may leave the paused session.
            if (storageName === 'webdav' && opts?.auth && file.syncRemoteError && authFailure(file.syncError)
                && !syncOptions.resumeWebDav) {
                finishStorageError(file.syncError);
                return;
            }
            logger.info('Stat file');
            if (!storageProvider.stat) {
                logger.info('Storage does not support stat, saving directly');
                saveToCacheAndStorage();
                return;
            }
            storageProvider.stat(path, opts, (err, stat) => {
                if (!continueOrFail()) return;
                if (!file.active) {
                    return complete('File is closed');
                }
                if (err) {
                    if ((err as StorageError).notFound) {
                        logger.info('File does not exist in storage, creating');
                        saveToCacheAndStorage();
                    } else {
                        finishStorageError(err);
                    }
                    return;
                }
                if (linked && syncOptions.mergeLinkedFile) {
                    // A later external save (including a revert to the original)
                    // needs a new decision before applying or writing anything.
                    const conflict = linkedConflicts.get(file);
                    if (!conflict || conflict.rev !== stat?.rev || conflict.editSeq !== file.editSeq) {
                        return finishLinkedConflict(stat?.rev);
                    }
                }
                if (stat && stat.rev === resolvedFileInfo.rev) {
                    if (file.modified) {
                        logger.info('Stat found same version, modified, saving');
                        saveToCacheAndStorage();
                    } else {
                        logger.info('Stat found same version, not modified');
                        complete();
                    }
                } else {
                    logger.info('Found new version, loading from storage');
                    loadFromStorageAndMerge(stat?.rev);
                }
            });
            }
        };
        if (existingFileInfo) {
            startSync(existingFileInfo);
        } else {
            logger.info('Create new file info');
            const dt = new Date();
            this.getStoreOpts(file).then((storeOpts) => {
                if (!canStart()) { callback?.('Sync request expired'); return; }
                const newFileInfo = new FileInfoModel({
                    id: file.id,
                    name: file.name,
                    storage: file.storage,
                    path: file.path,
                    opts: storeOpts,
                    modified: file.modified,
                    editState: null,
                    rev: null,
                    syncDate: dt,
                    openDate: dt,
                    backup: file.backup
                });
                startSync(newFileInfo);
            }, (error) => callback?.(error));
        }
    }

    deleteAllCachedFiles(callback?: (error?: unknown) => void): void {
        const eligible = (fileInfo: FileInfoModel) => {
            // A linked local file needs the exact browser copy to preserve
            // its history parent when the user switches back to local saves.
            if (!fileInfo.storage || fileInfo.storage === linkedFileStorage) return false;
            const file = this.files.get(fileInfo.id);
            return this.fileInfos.get(fileInfo.id) === fileInfo && !fileInfo.modified &&
                !(file && (file.dirty || file.modified || file.syncing));
        };
        const files = this.fileInfos.filter(eligible);
        let pending = files.length;
        let failure: unknown;
        if (!pending) { callback?.(); return; }
        for (const fileInfo of files) {
            let completed = false;
            const done = (error?: unknown) => {
                if (completed) return;
                completed = true;
                if (error) failure = error;
                if (--pending === 0) callback?.(failure);
            };
            if (!eligible(fileInfo)) { done(); continue; }
            try { Storage.cache.evict(fileInfo.id, done, () => eligible(fileInfo)); }
            catch (error) { done(error); }
        }
    }

    clearStoredKeyFiles(): void {
        for (const fileInfo of this.fileInfos) {
            fileInfo.set({
                keyFileName: null,
                keyFilePath: null,
                keyFileHash: null
            });
        }
        this.fileInfos.save();
    }

    unsetKeyFile(fileId: string): void {
        const fileInfo = this.fileInfos.get(fileId);
        if (!fileInfo) {
            return;
        }
        fileInfo.set({
            keyFileName: null,
            keyFilePath: null,
            keyFileHash: null
        });
        this.fileInfos.save();
    }

    setFileBackup(fileId: string, backup: Record<string, unknown>): void {
        const fileInfo = this.fileInfos.get(fileId);
        if (fileInfo) {
            fileInfo.backup = backup;
        }
        this.fileInfos.save();
    }

    backupFile(file: FileModel, data: ArrayBuffer, callback: (err?: unknown) => void, options?: BackupAttemptOptions): void {
        backupFile(this, file, data, callback, options);
    }

    scheduleBackupFile(file: FileModel, data: ArrayBuffer): void {
        scheduleBackupFile(this, file, data);
    }

    usbDevicesChanged(): void {
        // No-op: YubiKey/USB device support removed in web-only fork
    }

    saveEncryptedPassword(file: FileModel, params?: OpenFileParams): void {
        // Hardware encryption is not available in web-only mode
    }

    getMemoryPassword(fileId: string): { value: string; date: Date } | undefined {
        return this.memoryPasswordStorage[fileId];
    }

    checkEncryptedPasswordsStorage(): void {
        if (this.settings.deviceOwnerAuth === 'file') {
            let changed = false;
            for (const fileInfo of this.fileInfos) {
                if (this.memoryPasswordStorage[fileInfo.id]) {
                    fileInfo.encryptedPassword = this.memoryPasswordStorage[fileInfo.id].value;
                    fileInfo.encryptedPasswordDate = this.memoryPasswordStorage[fileInfo.id].date;
                    changed = true;
                }
            }
            if (changed) {
                this.fileInfos.save();
            }
            for (const file of this.files) {
                if (this.memoryPasswordStorage[file.id]) {
                    file.encryptedPassword = this.memoryPasswordStorage[file.id].value;
                    file.encryptedPasswordDate = this.memoryPasswordStorage[file.id].date;
                }
            }
        } else if (this.settings.deviceOwnerAuth === 'memory') {
            let changed = false;
            for (const fileInfo of this.fileInfos) {
                if (fileInfo.encryptedPassword) {
                    this.memoryPasswordStorage[fileInfo.id] = {
                        value: fileInfo.encryptedPassword,
                        date: fileInfo.encryptedPasswordDate ?? new Date()
                    };
                    fileInfo.encryptedPassword = null;
                    fileInfo.encryptedPasswordDate = null;
                    changed = true;
                }
            }
            if (changed) {
                this.fileInfos.save();
            }
        } else {
            let changed = false;
            for (const fileInfo of this.fileInfos) {
                if (fileInfo.encryptedPassword) {
                    fileInfo.encryptedPassword = null;
                    fileInfo.encryptedPasswordDate = null;
                    changed = true;
                }
            }
            if (changed) {
                this.fileInfos.save();
            }
            for (const file of this.files) {
                if (file.encryptedPassword) {
                    file.encryptedPassword = null;
                    file.encryptedPasswordDate = null;
                }
            }
            this.memoryPasswordStorage = {};
        }
    }

    unlockAnyFile(unlockRes: unknown, timeout?: number): Promise<FileModel> {
        this.rejectPendingFileUnlockPromise('Replaced with a new operation');
        Events.emit('show-open-view');
        return new Promise((resolve, reject) => {
            this.fileUnlockPromise = { resolve, reject, unlockRes };
            if (timeout) {
                const timer = setTimeout(
                    () => this.rejectPendingFileUnlockPromise('Timeout'),
                    timeout
                );
                this.fileUnlockPromise.resolve = (res) => {
                    clearTimeout(timer);
                    resolve(res);
                };
                this.fileUnlockPromise.reject = (err) => {
                    clearTimeout(timer);
                    reject(err);
                };
            }
            this.appLogger.info('Pending file unlock operation is set');
            Events.emit('unlock-message-changed', unlockRes);
        });
    }

    get unlockMessageRes() {
        return this.fileUnlockPromise?.unlockRes;
    }

    rejectPendingFileUnlockPromise(reason: string): void {
        if (this.fileUnlockPromise) {
            this.appLogger.info('Cancel pending file unlock operation', reason);
            this.fileUnlockPromise.reject(new Error(reason));
            this.fileUnlockPromise = null;
            Events.emit('unlock-message-changed', null);
        }
    }

    mainWindowBlur(): void {
        if (!this.hardwareDecryptInProgress) {
            this.mainWindowBlurTimer = setTimeout(() => {
                // macOS emits focus-blur-focus event in a row when triggering auto-type from minimized state
                this.mainWindowBlurTimer = null;
                this.rejectPendingFileUnlockPromise('Main window blur');
            }, Timeouts.AutoTypeWindowFocusAfterBlur);
        }
    }

    mainWindowFocus(): void {
        if (this.mainWindowBlurTimer) {
            clearTimeout(this.mainWindowBlurTimer);
            this.mainWindowBlurTimer = null;
        }
    }

    mainWindowWillClose(): void {
        this.rejectPendingFileUnlockPromise('Main window will close');
    }

    hardwareDecryptStarted(): void {
        this.hardwareDecryptInProgress = true;
    }

    hardwareDecryptFinished(): void {
        this.hardwareDecryptInProgress = false;
    }
}

export { AppModel };
