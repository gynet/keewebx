import { mock } from 'bun:test';
import EventEmitter from 'node:events';
import { CryptoEngine } from 'kdbxweb';
import { argon2 } from '../../../core/db/test/test-support/argon2';
import { hash } from '@keewebx/crypto';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { VaultState } from '../store';

interface Volume {
    disk: ArrayBuffer;
    record: VaultState;
    commit(record: VaultState, replacement?: ArrayBuffer): void;
}

// Substitute only the editor shell and browser storage. The database, file
// checks, peer state transitions and sync protocol use their normal code.
export function installVaultFixtures(lookup: (id: string) => Volume,
    blocked = (_id: string) => false, beforeCommit: () => void = () => {}) {
    CryptoEngine.setArgon2Impl(argon2);
    const browser = { isSecureContext: true, RTCPeerConnection: class {}, top: {} };
    browser.top = browser;
    const preferences = new Map<string, string>();
    Object.assign(globalThis, {
        window: browser,
        localStorage: { getItem: (key: string) => preferences.get(key) ?? null,
            setItem: (key: string, value: string) => { preferences.set(key, value); } }
    });
    const session = new EventEmitter();
    const access = {
        state: 'open', epoch: 1,
        isCurrent(epoch: number) { return this.epoch === epoch; },
        subscribeInvalidation(listener: () => void) {
            session.on('invalidate', listener);
            return () => session.off('invalidate', listener);
        }
    };
    const cache = { enabled: true };
    mock.module('storage', () => ({ Storage: { cache } }));
    mock.module('comp/app/session-access', () => ({ getSessionAccess: () => access }));
    mock.module('app/pending-drafts', () => ({ blocksVaultReplacement: blocked }));
    mock.module('../store', () => ({
        devices: mock(), grantSecret: mock(), removalId: mock(), deviceIdentity: mock(),
        state: async (id: string) => structuredClone(lookup(id).record),
        saved: async (id: string) => lookup(id).disk.slice(0),
        async openConflictCopies(id: string, _vaultId: string, guard: () => void) {
            type Copies = Awaited<ReturnType<typeof import('../store').openConflictCopies>>;
            const stage: Copies['stage'] = async (local, incoming, edit) => {
                guard();
                const volume = lookup(id);
                if (await hash(volume.disk) !== local.head) throw Error('stale disk');
                const staged = structuredClone(volume.record);
                edit(staged, structuredClone(incoming));
                beforeCommit();
                guard();
                volume.commit(staged);
            };
            return { stage };
        },
        async update(id: string, edit: (value: VaultState) => void, expected: ArrayBuffer,
            next?: ArrayBuffer, guard?: () => void) {
            const volume = lookup(id);
            if (await hash(volume.disk) !== await hash(expected)) throw Error('stale disk');
            const staged = structuredClone(volume.record);
            edit(staged);
            beforeCommit();
            guard?.();
            if (next) staged.previous = expected.slice(0);
            volume.commit(staged, next?.slice(0));
        }
    }));
    return { browser, cache, access, session, preferences };
}

export function modelFixture(id = 'personal') {
    const file = { id, active: true, editSeq: 7, set(update: object) { Object.assign(this, update); },
        reload: mock(() => {}), setOpenFile() {}, getLocalEditState() {} } as unknown as FileModel;
    const info = { id: file.id, cacheInvalid: false, set() {} };
    const settings = { canSaveTo: true, canOpen: true, canOpenSettings: true, canOpenStorage: true, disableOfflineStorage: false };
    const files = [file];
    Object.assign(files, {
        get: (id: string) => files.find(f => f.id === id),
        hasOpenFiles: () => files.some(f => f.active)
    });
    const fileInfos = Object.assign([info], {
        get(id: string) { return fileInfos.find(item => item.id === id); }, save() {}
    });
    const model = { files, fileInfos, settings } as unknown as AppModel;
    return { model, file, files, info, fileInfos, settings };
}
