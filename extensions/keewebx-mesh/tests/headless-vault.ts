import { afterEach } from 'bun:test';
import { Credentials, Kdbx, ProtectedValue } from 'kdbxweb';
import { hash, nonce } from '@keewebx/crypto';
import { exchange } from '@keewebx/sync/exchange';
import type { VaultState } from '../store';
import { installVaultFixtures, modelFixture } from './vault-fixture';

const volumes = new Map<string, Editor>();
afterEach(() => volumes.clear());
installVaultFixtures(id => {
    const volume = volumes.get(id);
    if (!volume) throw Error('missing local vault');
    return volume;
});
const { vaultHost, reviewPlan } = await import('../host');

const credentials = () => new Credentials(ProtectedValue.fromString('test'));
const current = () => {};

// Keep only what survives reopening. Never pass an open Kdbx or a mutable
// peer record from one editor to another, or from one round to the next.
class Editor {
    writes = 0;
    constructor(readonly id: string, public disk: ArrayBuffer, public record: VaultState) {}

    commit(record: VaultState, next?: ArrayBuffer) {
        this.record = record;
        if (next) {
            this.disk = next;
            this.writes++;
        }
    }

    open() {
        return Kdbx.load(this.disk.slice(0), credentials());
    }

    async edit(notes: string) {
        const db = await this.open();
        const entry = db.getDefaultGroup().entries[0];
        entry.pushHistory();
        entry.fields.set('Notes', notes);
        entry.times.lastModTime = new Date(entry.lastModTime + 1000);
        this.disk = await db.save();
    }

    peer(other: Editor) {
        const peer = this.record.peers.find(p => p.key === other.id);
        if (!peer) throw Error('missing peer');
        return peer;
    }

    async connect(other: Editor, resolving = false) {
        const { file, model } = modelFixture(this.id);
        file.db = await this.open();
        const peer = structuredClone(this.peer(other));
        const host = vaultHost(model, file, peer, current, resolving);
        return { file, model, peer, host };
    }

    async resolve(other: Editor, choices: ('local' | 'remote')[]) {
        const { file, model, peer, host } = await this.connect(other, true);
        const snapshot = await host.read();
        const plan = await reviewPlan(model, file, peer, snapshot, current, choices);
        const conflicts = plan.conflicts.map(c => [c.field, c.line]);
        await host.install(snapshot, await plan.apply());
        return conflicts;
    }
}

export async function editors(count: number, notes: string) {
    const db = Kdbx.create(credentials(), 'Shared');
    db.createEntry(db.getDefaultGroup()).fields.set('Notes', notes);
    const base = await db.save();
    const head = await hash(base);
    const group = Array.from({ length: count }, () => new Editor(nonce(), base.slice(0), { peers: [] }));
    for (const [i, editor] of group.entries()) {
        volumes.set(editor.id, editor);
        for (const other of group.slice(i + 1)) {
            const secret = nonce();
            editor.record.peers.push({ key: other.id, name: other.id, secret, head, base: base.slice(0) });
            other.record.peers.push({ key: editor.id, name: editor.id, secret, head, base: base.slice(0) });
        }
    }
    return group;
}

// Already paired peers. Queue the real exchange frames so a test can drop a
// receipt deterministically, without timers, discovery or a browser.
export async function sync(left: Editor, right: Editor, { dropReceipt = false } = {}) {
    const queue: { to: number; fields: string[]; bytes?: ArrayBuffer }[] = [];
    const results: ('confirmed' | 'review')[] = [];
    let payloads = 0;
    const endpoints = await Promise.all([left.connect(right), right.connect(left)]);
    const rounds = endpoints.map(({ host }, i) => exchange(i === 0, host, current,
        async (fields, bytes) => {
            if (bytes) payloads++;
            queue.push({ to: 1 - i, fields, bytes: bytes?.slice(0) });
        }, status => {
            if (results[i]) throw Error('duplicate completion');
            results[i] = status;
        }));
    await rounds[0].start();
    while (queue.length) {
        const { to, fields, bytes } = queue.shift()!;
        if (dropReceipt && fields[0] === 'receipt') return { status: 'interrupted', payloads };
        await rounds[to].receive(fields, bytes);
    }
    if (!results[0] || results[0] !== results[1]) throw Error('incomplete exchange');
    return { status: results[0], payloads };
}
