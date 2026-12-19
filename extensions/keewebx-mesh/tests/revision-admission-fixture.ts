import { check, generateDiscoveryKeys, generateIdentity, type Identity } from '@keewebx/crypto';
import { shareKey } from '@keewebx/mesh';
import type { PairTransport } from '@keewebx/p2p';
import { defaultNetwork } from '../services';
import { deviceKey } from '../records';
import { networkContact } from '../network/contacts';
import { stagedHistory } from '../network/history';
import { networkSession } from '../network/host';
import { previewPublication, publishBranchHistory } from '../network/publication';
import { openRegistry } from '../network/registry';
import { browserAdmissions } from '../network/pending';
import { reconcileMembers } from '../network/roster-channel';
import { stagedKey } from '../network/storage';
import { bindProfile, profileKey, readProfile } from '../network/trust';
import { snapshotRecords } from '../revisions/snapshots';
import { sameBytes } from '../revisions/transaction';
import { revisionTest } from './revision-storage-fixture';
import { revisionTransfer } from './revision-transfer-fixture';

const { allow } = revisionTest;
let editorFiles = false;
const open = () => revisionTest.open(editorFiles ? 'FilesCache' : undefined);
const { initialize, device, trystero, dropReceipt } = revisionTransfer;
const state = { code: '', complete: false, error: '' };
let approval: (() => Promise<void>) | undefined;

type Discovery = string | { live: true };
type Cache = Awaited<ReturnType<typeof open>>;
type TrialBranch = { known: string; first: string; second: string; sibling: string; tip: string };
type TrialHistory = { vaultId: string; childId: string; parentId: string; branch?: TrialBranch };
const trialFile = 'catalog-admin-local-edit';
const trialBytes = new Uint8Array([0, 128, 255, 0, 42]).buffer;

async function offlineRegistry(cache: Cache) {
    if (!(await cache.keys(IDBKeyRange.only(deviceKey()))).length) {
        const local = await generateIdentity();
        await cache.edit(store => store.add(local, deviceKey()));
    }
    const author = await device(cache);
    const network = await openRegistry(cache.db, author, allow, true);
    check(network, 'missing local registry');
    return { network, author };
}

function manage(db: IDBDatabase, identity: Identity, stun: Discovery, interrupt = false, transport = trystero,
    history?: TrialHistory, timeout = 25_000) {
    check(typeof stun === 'string' || stun?.live === true, 'missing discovery settings');
    const cancel = new AbortController();
    const host = networkSession(db, {
        identity, allowed: () => true, transport: interrupt ? dropReceipt(cancel, 'installed') : transport,
        localHistories: history ? async () => [{ fileId: trialFile, vaultId: history.vaultId, current: allow }] : undefined,
        network: typeof stun === 'string' ? { relays: ['wss://relay.example.org'], stun: [stun] } : defaultNetwork()
    });
    cancel.signal.addEventListener('abort', host.close);
    const timer = setTimeout(host.close, timeout);
    host.signal.addEventListener('abort', () => clearTimeout(timer));
    return host;
}

async function start(stun: Discovery, invitation?: string) {
    const cache = await open();
    if (!(await cache.keys(IDBKeyRange.only(deviceKey()))).length) {
        check(!editorFiles, 'editor has not paired');
        await initialize({ empty: true });
    }
    const host = manage(cache.db, await device(cache), stun);
    function close() {
        host.close();
        cache.db.close();
    }
    let text = '';
    try {
        const task = await host.pair(invitation, {
            invite(value) { text = value; },
            compare(code) { state.code = code; },
            complete() { state.complete = true; close(); },
            failed(reason) { state.error = reason ?? 'interrupted'; close(); }
        });
        approval = task.accept;
        return text;
    } catch (error) { close(); throw error; }
}

async function finish(stun: Discovery, interrupt: boolean) {
    const cache = await open();
    const identity = await device(cache);
    const host = manage(cache.db, identity, stun, interrupt);
    try {
        const ids = await host.pending();
        check(ids.length === 1, 'ambiguous admission');
        const [id] = ids;
        const { pending } = await browserAdmissions(cache.db, identity.publicKey, allow).approved(id);
        const attempt = host.finish(id);
        if (interrupt) return await revisionTest.failure(attempt);
        const saved = await attempt;
        const { digest, list } = saved.roster;
        const contact = await networkContact(cache.db, saved, pending.peer.key);
        check(contact.secret !== pending.peer.secret, 'pairing key reused');
        return {
            generation: saved.generation, epoch: list.epoch, count: list.members.length, shares: saved.shares.length,
            digest, privateValues: [list.networkId, list.adminKey, identity.publicKey, pending.peer.secret, contact.secret, digest]
        };
    } finally { host.close(); cache.db.close(); }
}

async function reconnect(stun: string) {
    const cache = await open();
    const identity = await device(cache);
    const host = manage(cache.db, identity, stun);
    try {
        check(!(await host.pending()).length, 'unexpired pairing');
        const network = await host.open();
        check(network, 'missing network');
        const key = network.roster.list.members.find(m => m.deviceId !== identity.publicKey)?.deviceId;
        check(key, 'missing remote member');
        const offer = identity.publicKey === network.roster.list.adminKey;
        await host.reconcile(key, offer ? 'offer' : 'request');
        const generation = network.generation;
        if (offer) {
            await network.changeMembers(network.roster.list.members.filter(m => m.deviceId !== key));
            const remaining = await cache.keys();
            check(!remaining.some(k => Array.isArray(k) && k.includes('admission-contact')), 'retained revoked contact');
            await revisionTest.failure(networkContact(cache.db, network, key));
        }
        return generation;
    } finally { host.close(); cache.db.close(); }
}

// Remove even unexpired temporary pairings before testing direct discovery.
async function retire() {
    const cache = await open();
    const host = manage(cache.db, await device(cache), '');
    try {
        for (const id of await host.pending()) await host.discard(id);
    } finally { host.close(); cache.db.close(); }
}

async function advance(rounds: number) {
    const cache = await open();
    const host = manage(cache.db, await device(cache), '');
    try {
        const admin = await host.open();
        check(admin, 'missing network');
        const original = admin.roster.list.members;
        for (let i = 0; i < rounds; i++) {
            const proof = await revisionTest.proveNetworkMember(admin.roster.list, await revisionTest.signer(),
                admin.roster.list.epoch + 1);
            await admin.changeMembers([...original, proof]);
            await admin.changeMembers(original);
        }
        return admin.roster.digest;
    } finally { host.close(); cache.db.close(); }
}

async function reconcile(stun: string, joined: number, action: 'offer' | 'request' | 'remove' | 'recover',
    interrupt = false) {
    const cache = await open();
    const host = manage(cache.db, await device(cache), stun, interrupt);
    try {
        check(!(await host.pending()).length, 'unexpected temporary pairing');
        const network = await host.open();
        check(network, 'missing network');
        const peer = network.roster.list.members.find(member => member.joined === joined)?.deviceId;
        check(peer, 'unknown peer');
        const before = network.generation;
        if (action === 'remove') {
            await network.changeMembers(network.roster.list.members.filter(m => m.deviceId !== peer));
        } else {
            await host.reconcile(peer, action);
        }
        const { list, digest } = network.roster;
        return { epoch: list.epoch, count: list.members.length, writes: network.generation - before,
            generation: network.generation, digest };
    } finally { host.close(); cache.db.close(); }
}

// The catalog was committed before the interrupted confirmation, but the
// initial bytes were never transferred. Save a local edit that needs them.
async function seedLocalEdit(stun: Discovery): Promise<TrialHistory> {
    check(typeof stun !== 'string', 'expected live discovery');
    const cache = await open();
    const author = await device(cache);
    const host = manage(cache.db, author, stun);
    try {
        const network = await host.open();
        check(network && network.roster.list.adminKey === author.publicKey && network.shares.length === 2,
            'expected recovered admin catalog');
        const [share] = network.shares;
        check(!await host.readInitial(share), 'unexpected initial copy');
        const { vaultId, initialRevisionId: parentId } = share;
        const revision = await revisionTest.signRevision(author, { vaultId, parents: [parentId], timestamp: 3 }, trialBytes);
        const { revisionId: childId } = revision;
        const records = snapshotRecords(trialFile, vaultId);
        await cache.edit(store => {
            store.add(trialBytes, trialFile);
            records.setHead(store, childId);
        });
        const { snapshots } = cache.stores(trialFile, vaultId);
        await snapshots.putIfAbsent({ revision, bytes: trialBytes }, allow);
        const graph = await revisionTest.revisionGraph(vaultId, await snapshots.list(vaultId));
        check(graph.revisions.length === 1 && !graph.heads.length &&
            graph.pending.length === 1 && graph.pending[0] === childId &&
            graph.missing.length === 1 && graph.missing[0] === parentId, 'expected one incomplete local edit');
        return { vaultId, parentId, childId };
    } finally { host.close(); cache.db.close(); }
}

// The known predecessor and tip are already on the other device. Only the
// two versions between them should be fetched, never the unrelated sibling.
const branchBytes = (version: number) => new Uint8Array([0, version, 255]).buffer;

async function publishBranch(stun: Discovery) {
    check(typeof stun !== 'string', 'expected live discovery');
    const cache = await open();
    const author = await device(cache);
    const host = manage(cache.db, author, stun);
    try {
        const network = await host.open();
        const share = network?.shares[0];
        check(share && share.originalOwner === author.publicKey, 'expected owner publication');
        const { vaultId, initialRevisionId } = share;
        async function sign(parent: string, version: number) {
            const bytes = branchBytes(version);
            const revision = await revisionTest.signRevision(author,
                { vaultId, parents: [parent], timestamp: version + 3 }, bytes);
            return { bytes, revision };
        }
        const known = await sign(initialRevisionId, 0);
        const first = await sign(known.revision.revisionId, 1);
        const second = await sign(first.revision.revisionId, 2);
        const sibling = await sign(initialRevisionId, 3);
        for (const snapshot of [known, first, second, sibling]) await host.publishVersion(share, snapshot);
        const tip = await sign(second.revision.revisionId, 4);
        return { known: known.revision, first: first.revision.revisionId, second: second.revision.revisionId,
            sibling: sibling.revision.revisionId, tip: tip.revision };
    } finally { host.close(); cache.db.close(); }
}

async function seedBranch(history: TrialHistory, offer: Awaited<ReturnType<typeof publishBranch>>): Promise<TrialHistory> {
    const cache = await open();
    try {
        const { snapshots } = cache.stores(trialFile, history.vaultId);
        await snapshots.putIfAbsent({ revision: offer.known, bytes: branchBytes(0) }, allow);
        await snapshots.putIfAbsent({ revision: offer.tip, bytes: branchBytes(4) }, allow);
        const seeded = { ...history, branch: { ...offer, known: offer.known.revisionId, tip: offer.tip.revisionId } };
        await checkLocalEdit(cache, seeded, true);
        return seeded;
    } finally { cache.db.close(); }
}

async function checkLocalEdit(cache: Cache, { vaultId, childId, parentId, branch }: TrialHistory, waiting = false) {
    const { snapshots } = cache.stores(trialFile, vaultId);
    const graph = await revisionTest.revisionGraph(vaultId, await snapshots.list(vaultId));
    check(graph.heads.includes(childId), 'local edit no longer a head');
    if (waiting) {
        check(branch && graph.revisions.length === 4 && graph.pending.length === 1 && graph.pending[0] === branch.tip &&
            graph.missing.length === 1 && graph.missing[0] === branch.second, 'expected incomplete remote branch');
    } else {
        check(!graph.pending.length && !graph.missing.length && graph.revisions.length === (branch ? 6 : 2),
            'incomplete local history');
        if (branch) {
            check(graph.heads.length === 2 && graph.heads.includes(branch.tip), 'missing remote head');
            const ids = [parentId, branch.known, branch.first, branch.second, branch.tip];
            for (const [i, version] of [0, 1, 2, 4].entries()) {
                const snapshot = await snapshots.read(vaultId, ids[i + 1]);
                check(snapshot && snapshot.revision.parents[0] === ids[i] && sameBytes(snapshot.bytes, branchBytes(version)),
                    'incorrect recovered branch');
            }
            check(!await snapshots.read(vaultId, branch.sibling), 'unrelated branch imported');
        } else {
            check(graph.heads.length === 1, 'unexpected local branch');
        }
    }
    const parent = await snapshots.read(vaultId, parentId);
    const child = await snapshots.read(vaultId, childId);
    check(parent && new TextDecoder().decode(parent.bytes) === vaultId, 'missing initial history bytes');
    check(child && child.revision.parents[0] === parentId && sameBytes(child.bytes, trialBytes), 'local edit changed');
    const [current] = await cache.values(IDBKeyRange.only(trialFile));
    const [head] = await cache.values(IDBKeyRange.only(snapshotRecords(trialFile, vaultId).headKey));
    check(head === childId && sameBytes(current, trialBytes), 'current file changed during history repair');
}

// Only the live trial stages synthetic bytes. Keep payloads inside the profile.
type CatalogAction = 'publish' | 'replace' | 'exchange' | 'interrupt' | 'remove' | 'interrupt-history' | 'resume' | 'history';
async function catalog(stun: Discovery, joined: number, action: CatalogAction,
    history?: TrialHistory) {
    const cache = await open();
    const live = typeof stun !== 'string';
    const frames: string[] = [];
    const connections: string[] = [];
    let sent = 0;
    let repaired = 0;
    let historySent = 0;
    let historyReceived = 0;
    let fetches = 0;
    const cancel = new AbortController();
    const transport: PairTransport = {
        open(route, events, mode) {
            check(!frames.length, 'cannot restart a catalog after sending data');
            connections.push(mode ?? 'initial');
            const channel = trystero.open(route, events, mode);
            return {
                close: () => channel.close(),
                async send(frame, bytes, beforeDispatch) {
                    if (frame[0] === 'data') {
                        frames.push(frame[3]);
                        if (frame[3] === 'events') sent += JSON.parse(new TextDecoder().decode(bytes)).length;
                        if (action === 'interrupt' && frame[3] === 'confirmed') return cancel.abort();
                        if (action === 'interrupt-history' && frame[3] === 'fetch' && ++fetches === 2) return cancel.abort();
                    }
                    return channel.send(frame, bytes, beforeDispatch);
                }
            };
        }
    };
    const author = await device(cache);
    // A live catalog may open one fresh connection before its first frame.
    // Allow each connection the same budget as the single-attempt cases.
    const host = manage(cache.db, author, stun, false, transport, live ? history : undefined, live ? 50_000 : 25_000);
    cancel.signal.addEventListener('abort', host.close);
    try {
        const network = await host.open();
        check(network, 'missing network');
        const before = network.generation;
        if (action === 'publish') {
            for (let i = 0; i < 2; i++) {
                const vaultId = revisionTest.nonce();
                if (!live) {
                    await network.publish(vaultId, revisionTest.nonce());
                    continue;
                }
                const bytes = new TextEncoder().encode(vaultId).buffer;
                const revision = await revisionTest.signRevision(author, { vaultId, timestamp: i + 1, parents: [] }, bytes);
                await host.publishInitial({ revision, bytes });
            }
        } else if (action === 'replace') {
            const share = network.shares.find(item => item.originalOwner === network.deviceId);
            check(share, 'missing share');
            const initial = live ? await host.readInitial(share) : undefined;
            check(!live || initial, 'missing original snapshot');
            await network.stop(share);
            if (initial) await host.publishInitial(initial);
            else await network.publish(share.vaultId, share.initialRevisionId);
        } else if (action === 'remove') {
            const [share] = network.shares;
            check(live && share && share.originalOwner !== network.deviceId, 'expected a received share');
            const key = stagedKey(share.networkId, shareKey(share));
            check((await cache.keys(IDBKeyRange.only(key))).length === 1, 'missing local copy');
            await network.setRemoved(share, true);
            check(!(await cache.keys(IDBKeyRange.only(key))).length, 'local copy retained');
        } else {
            const peer = network.roster.list.members.find(member => member.joined === joined);
            check(peer, 'missing peer');
            if (live) {
                const ancestors = action === 'history' || action === 'interrupt-history' || action === 'resume';
                const staged = action === 'resume' && stagedHistory(cache.db, network, network.shares[0]);
                if (staged) {
                    check(history?.branch, 'missing local trial branch');
                    await checkLocalEdit(cache, history, true);
                    const saved = await staged.read(history.branch.first);
                    const prior = await staged.read(history.branch.known);
                    check((await staged.list()).length === 2 && prior && sameBytes(prior.bytes, branchBytes(0)) &&
                        saved && sameBytes(saved.bytes, branchBytes(1)), 'expected one reused and one received ancestor');
                }
                const result = await host.catalog(peer.deviceId, ancestors ? 'with-history' : 'with-initial').catch(error => {
                    const step = frames.at(-1) ?? 'connecting';
                    const attempts = connections.length;
                    const expired = host.signal.aborted && !cancel.signal.aborted;
                    const report = 'catalog phase=' + step + ' attempts=' + attempts + ' expired=' + expired;
                    throw Error(report + ' ' + (error instanceof Error ? error.name : 'failed'));
                });
                check(result && result.missing === 0, 'incomplete initial exchange');
                check(result.unresolved === 0, 'unresolved local history');
                repaired = result.repaired;
                if (ancestors) {
                    historySent = result.historySent;
                    historyReceived = result.historyReceived;
                }
                if (staged) check((await staged.list()).length === 3, 'unexpected additional ancestor');
                check(result.sent === frames.filter(frame => frame === 'snapshot').length, 'wrong initial send count');
                check(result.received === frames.filter(frame => frame === 'stored').length, 'wrong initial receive count');
            } else {
                await host.catalog(peer.deviceId);
            }
        }
        let copies = 0;
        if (live) {
            if (history) await checkLocalEdit(cache, history);
            for (const share of network.shares) {
                const saved = await host.readInitial(share);
                check(saved && saved.revision.revisionId === share.initialRevisionId &&
                    saved.revision.deviceId === share.originalOwner && saved.revision.vaultId === share.vaultId &&
                    new TextDecoder().decode(saved.bytes) === share.vaultId, 'incorrect initial copy');
                copies++;
            }
        }
        return { frames, sent, connections, copies, repaired, historySent, historyReceived,
            writes: network.generation - before,
            ids: network.shares.map(item => item.shareId), owners: network.shares.map(item => item.originalOwner) };
    } finally { host.close(); cache.db.close(); }
}

// A real browser database with no relay traffic. Count discovery listeners
// to distinguish opening an existing profile from issuing an invitation.
async function localProfile(existing = false) {
    if (!existing) await initialize({ empty: true });
    const cache = await open();
    const identity = await device(cache);
    const activity = { opened: 0, closed: 0 };
    const session = () => networkSession(cache.db, {
        identity, allowed: () => true,
        network: { relays: ['wss://relay.example.org'], stun: [] },
        transport: {
            open() {
                activity.opened++;
                return { async send() {}, async close() { activity.closed++; } };
            }
        }
    });
    const events = { invite: allow, compare: allow, complete: allow, failed: allow };
    async function create() {
        const host = session();
        try { await host.pair(undefined, events); }
        finally { host.close(); }
    }
    return { cache, identity, activity, session, events, create };
}

// Leave the catalog untouched. Only the owner's settings panel may make
// a saved branch available for repair by the other editor.
async function seedOwnerHistory(root: string, earlier: number[][]) {
    check(editorFiles, 'missing editor');
    const cache = await open();
    try {
        const files = (await cache.keys()).filter((key): key is string => typeof key === 'string');
        check(files.length === 1, 'expected a single open KDBX');
        const [file] = files;
        const [current] = await cache.values(IDBKeyRange.only(file));
        check(current instanceof ArrayBuffer, 'no saved KDBX');
        const author = await device(cache);
        const vaultId = await revisionTest.vaultScope(root);
        const { snapshots } = cache.stores(file, vaultId);
        const versions = [...earlier.map(input => Uint8Array.from(input).buffer), current];
        let parent = '';
        for (const [index, bytes] of versions.entries()) {
            const revision = await revisionTest.signRevision(author, {
                vaultId, parents: parent ? [parent] : [], timestamp: index + 1
            }, bytes);
            await snapshots.putIfAbsent({ revision, bytes }, allow);
            parent = revision.revisionId;
        }
        await cache.edit(store => snapshotRecords(file, vaultId).setHead(store, parent));
        return parent;
    } finally { cache.db.close(); }
}

async function seedEditor(root: string, parent: string) {
    check(editorFiles, 'missing editor');
    const cache = await open();
    try {
        const files = (await cache.keys()).filter((key): key is string => typeof key === 'string');
        check(files.length === 1, 'expected a single open KDBX');
        const [file] = files;
        const [bytes] = await cache.values(IDBKeyRange.only(file));
        check(bytes instanceof ArrayBuffer, 'no saved KDBX');
        const vaultId = await revisionTest.vaultScope(root);
        const revision = await revisionTest.signRevision(await device(cache),
            { vaultId, parents: [parent], timestamp: 4 }, bytes);
        await cache.stores(file, vaultId).snapshots.putIfAbsent({ revision, bytes }, allow);
    } finally { cache.db.close(); }
}

export const networkAdmission = {
    useEditorFiles() { editorFiles = true; }, seedOwnerHistory, seedEditor, previewPublication, publishBranchHistory,
    catalog, seedLocalEdit, publishBranch, seedBranch, localProfile, offlineRegistry,
    bindProfile, readProfile, generateIdentity,
    retire, reconcile, advance, generateDiscoveryKeys, networkContact, reconcileMembers,
    start, state, finish, reconnect, browserAdmissions, initialize, device, networkSession, profileKey, deviceKey,
    accept() {
        if (!approval) throw Error('Not the inviter');
        return approval();
    }
};
Object.assign(window, { networkAdmission });
