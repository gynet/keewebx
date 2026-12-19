import type { networkAdmission } from '../../extensions/keewebx-mesh/tests/revision-admission-fixture';
import type { Page } from '@playwright/test';
import { revisionFixture } from './revision-fixture';

declare global {
    interface Window { networkAdmission: typeof networkAdmission }
}

// A fresh synthetic profile has two paired devices with the same display type.
// Only Studio is a storage member. Neither device is selected for this file.
export async function configuredDevices(page: Page, root: string, provision?: (owner: string, vaultId: string) =>
    Promise<{ deviceId: string; proof: string; secret: string }>) {
    const other = await page.context().newPage();
    await revisionFixture('admission', new URL(page.url()).origin)(other);
    const local = await other.evaluate(async root => {
        const { open, vaultScope } = window.revisionTest;
        const { device, deviceKey, generateIdentity } = window.networkAdmission;
        const cache = await open('FilesCache');
        try {
            const ids = (await cache.keys()).filter((key): key is string => typeof key === 'string');
            if (ids.length !== 1) throw Error('Expected one synthetic file');
            const id = ids[0], vaultId = await vaultScope(root);
            if (!(await cache.keys(IDBKeyRange.only(deviceKey()))).length) {
                const keys = await generateIdentity();
                await cache.edit(store => store.add(keys, deviceKey()));
            }
            return { id, vaultId, owner: (await device(cache)).publicKey };
        } finally { cache.db.close(); }
    }, root);
    const remote = await provision?.(local.owner, local.vaultId);
    const { target, list } = await other.evaluate(async ({ local, remote }) => {
        const { open, nonce, signer, allow, vaultMembership, browserMembership } = window.revisionTest;
        const { id, vaultId, owner } = local;
        const cache = await open('FilesCache');
        try {
            const me = await window.networkAdmission.device(cache), tablet = await signer();
            const issuer = vaultMembership(vaultId, owner, null);
            const { deviceId: peer, proof } = remote ?? await issuer.prove(await signer());
            const membership = await issuer.issue(me, [
                { ...await issuer.prove(me), capabilities: ['submit'] },
                { deviceId: peer, proof, capabilities: ['storage-only'] }
            ]);
            const registry = browserMembership(cache.db, id, vaultId, owner, allow);
            await registry.commit(null, membership.list);
            await cache.edit(store => store.add([
                { name: 'Studio', key: peer, secret: remote?.secret ?? nonce(), kind: 'headless' },
                { name: 'Tablet', key: tablet.publicKey, secret: nonce(), kind: 'headless' }
            ], ['device-sync-devices', 1]));
            if (await registry.selected(owner, peer)) throw Error('Unexpected initial selection');
            return { target: { ...local, peer }, list: membership.list };
        } finally { cache.db.close(); }
    }, { local, remote });
    await page.bringToFront();
    const selection = () => other.evaluate(async ({ id, vaultId, owner, peer }) => {
        const { open, browserMembership, allow } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const registry = browserMembership(cache.db, id, vaultId, owner, allow);
            return (await registry.selected(owner, peer))?.grantId;
        } finally { cache.db.close(); }
    }, target);
    return { other, target, selection, list };
}
