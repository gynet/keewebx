import { Collection } from 'framework/collection';
import { SettingsStore } from 'comp/settings/settings-store';
import { FileInfoModel, type FileInfoProperties } from 'models/file-info-model';

type StoredFile = Partial<FileInfoProperties> & { id: string; name: string };

function readRecentFiles(): StoredFile[] {
    const rows = SettingsStore.readStored('file-info');
    const ids = new Set<string>();
    if (!Array.isArray(rows)) throw new Error('Recent vaults are unavailable');
    for (const row of rows) {
        if (!row || typeof row.id !== 'string' || !row.id || ids.has(row.id) || typeof row.name !== 'string') {
            throw new Error('Invalid recent vault list');
        }
        ids.add(row.id);
    }
    return rows;
}

function matchesFile(file: FileInfoModel, row: StoredFile): boolean {
    // A fresh save can omit optional fields. Reopening hydrates defaults
    // for these fields, so either representation can describe the same row.
    const current = JSON.stringify(file);
    return current === JSON.stringify(row) || current === JSON.stringify(new FileInfoModel(row));
}

class FileInfoCollection extends Collection<FileInfoModel> {
    static override model = FileInfoModel;

    load(): Promise<void> {
        return SettingsStore.load('file-info').then((data: unknown) => {
            if (Array.isArray(data)) {
                for (const item of data as Array<Partial<FileInfoProperties>>) {
                    this.push(new FileInfoModel(item));
                }
            }
        });
    }

    save(): void {
        SettingsStore.save('file-info', this);
    }

    matchesPersisted(file: FileInfoModel): boolean {
        const stored = readRecentFiles().find(row => row.id === file.id);
        return !!stored && matchesFile(file, stored);
    }

    /** Remove only the selected row from the latest list, even on retry. */
    tryRemovePersisted(id: string, mode: 'remove' | 'refresh' = 'remove'): 'removed' | 'changed' | 'retry' {
        let remaining: FileInfoModel[];
        try {
            const rows = readRecentFiles();
            const target = rows.find(row => row.id === id);
            const file = this.get(id);
            if (!file || (target && (mode === 'refresh' || !matchesFile(file, target)))) return 'changed';
            const kept = rows.filter(row => row.id !== id);
            const known = new Map(this.map(item => [item.id, item]));
            remaining = kept.map(row => {
                const prior = known.get(row.id);
                return prior && matchesFile(prior, row) ? prior : new FileInfoModel(row);
            });
            // Preserve unknown fields in other rows, and keep model identities
            // for unchanged vaults that may have their own pending cleanup.
            if (target) SettingsStore.saveRequired('file-info', kept);
        } catch {
            return 'retry';
        }
        this.splice(0, this.length, ...remaining);
        return 'removed';
    }

    getMatch(
        storage: string | null | undefined,
        name: string | null | undefined,
        path: string | null | undefined
    ): FileInfoModel | undefined {
        return this.find((fi: FileInfoModel) => {
            return (
                (fi.storage || '') === (storage || '') &&
                (fi.name || '') === (name || '') &&
                (fi.path || '') === (path || '')
            );
        });
    }

    getByName(name: string): FileInfoModel | undefined {
        return this.find((file: FileInfoModel) => file.name.toLowerCase() === name.toLowerCase());
    }
}

const instance = new FileInfoCollection();

export { instance as FileInfoCollection };
