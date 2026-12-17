import { expect, test } from 'bun:test';
import { generateDiscoveryKeys, nonce } from '@keewebx/crypto';
import {
    admissionCommitment, admitDevice, offerAdmission, openNetwork, prepareAdmission, proveNetworkMember,
    maxRosterBytes, receiveAdmission, requestAdmission, type NetworkMember, type NetworkStore
} from '../src';
import { allow, memory, signer } from './network-fixture';

async function invite(role: NetworkMember['role'] = 'member') {
    const [owner, device] = await Promise.all([signer(), signer()]);
    const pin = { networkId: nonce(), adminKey: owner.publicKey };
    const authority = memory(), replica = memory();
    const admin = await openNetwork(pin, owner, authority, allow, 'create');
    const offer = prepareAdmission(admin, role);
    const commitment = await admissionCommitment(offer);
    const discoveryKey = (await generateDiscoveryKeys()).publicKey;
    const request = (store = replica) => requestAdmission(offer, commitment, device, store, allow, discoveryKey);
    const issue = (proof: string) => admitDevice(admin, offer, device.publicKey, { proof, discoveryKey }, allow);
    return { pin, owner, device, authority, replica, admin, offer, commitment, request, issue, discoveryKey };
}

test('new network invitations conceal the selected roster and commit to exactly one role and epoch', async () => {
    const { admin, device, offer, commitment, replica, discoveryKey } = await invite();
    expect(await admissionCommitment(prepareAdmission(admin, 'member'))).not.toBe(commitment);
    for (const changed of [
        { ...offer, networkId: nonce() }, { ...offer, adminKey: (await signer()).publicKey },
        { ...offer, role: 'storage-only' as const }, { ...offer, joined: 3 },
        { ...offer, previousDigest: nonce() }, { ...offer, salt: nonce() }
    ]) {
        await expect(requestAdmission(changed, commitment, device, replica, allow, discoveryKey)).rejects.toThrow('commitment');
    }
    expect(await replica.read()).toBeUndefined();
    expect(admin.roster.list.members).toHaveLength(1);
});

test('only the selected authenticated device can accept the approved role, including on retry', async () => {
    const { pin, admin, device, replica, issue, request, discoveryKey } = await invite('storage-only');
    const other = await signer();
    await expect(issue((await proveNetworkMember(pin, other, 2, 'storage-only', discoveryKey)).proof)).rejects.toThrow('signature');
    await expect(issue((await proveNetworkMember(pin, device, 2, 'member', discoveryKey)).proof)).rejects.toThrow('signature');
    expect(admin.roster.list.epoch).toBe(1);
    const enrollment = await request();
    const head = await issue(enrollment.proof);
    await expect(issue(nonce() + nonce())).rejects.toThrow('signature');
    await enrollment.install(head.list, head.digest);
    const receiver = await openNetwork(pin, device, replica, allow);
    expect(receiver.roster.member(device.publicKey)?.role).toBe('storage-only');
    expect(() => prepareAdmission(receiver, 'member')).toThrow('administrator');
    await expect(receiver.publish(nonce(), nonce())).rejects.toThrow('share owner');
});

test('a lost receipt can be acknowledged after restart without rewriting the catalog or the roster', async () => {
    const { pin, owner, device, admin, authority, replica, request, issue, offer } = await invite();
    const first = await request();
    const head = await issue(first.proof);
    await first.install(head.list, head.digest);
    const receiver = await openNetwork(pin, device, replica, allow);
    const published = await receiver.publish(nonce(), nonce());
    await receiver.setRemoved(published, true);
    const saved = await replica.read();
    expect(saved?.state.removed).toHaveLength(1);
    receiver.close();
    admin.close();
    const resumed = await openNetwork(pin, owner, authority, allow);
    const second = await request();
    const retry = await admitDevice(resumed, offer, device.publicKey, second, allow);
    await second.install(retry.list, retry.digest);
    expect(resumed.generation).toBe(2);
    expect(await replica.read()).toEqual(saved);
});

test('an admission retry must prove the originally approved discovery key on both devices', async () => {
    const { admin, offer, device, replica, request, issue, commitment } = await invite();
    const original = await request();
    const changed = await requestAdmission(offer, commitment, device, replica, allow,
        (await generateDiscoveryKeys()).publicKey);
    const head = await issue(original.proof);
    await expect(admitDevice(admin, offer, device.publicKey, changed, allow)).rejects.toThrow('changed admission key');
    await expect(changed.install(head.list, head.digest)).rejects.toThrow('admission mismatch');
    expect(await replica.read()).toBeUndefined();
    await original.install(head.list, head.digest);
    await expect(requestAdmission(offer, commitment, device, replica, allow, changed.discoveryKey))
        .rejects.toThrow('different local admission');
    expect(admin.generation).toBe(2);
    expect((await replica.read())?.generation).toBe(1);
});

test('concurrent invitations, removal and re-admission do not resurrect old approvals', async () => {
    const { pin, admin, request, issue, offer, device, replica } = await invite();
    const original = admin.roster.list.members;
    const { proof, discoveryKey } = await request();
    const old = await issue(proof);
    const other = await signer();
    await expect(admitDevice(admin, offer, other.publicKey,
        { proof: (await proveNetworkMember(pin, other, 2, 'member', discoveryKey)).proof, discoveryKey }, allow))
        .rejects.toThrow('superseded');
    await admin.changeMembers(original);
    await expect(issue(proof)).rejects.toThrow('superseded');
    const fresh = await admin.changeMembers([...original, await proveNetworkMember(pin, device, 4)]);
    await expect(issue(proof)).rejects.toThrow('superseded');
    await openNetwork(pin, device, replica, allow, { roster: fresh.list, digest: fresh.digest });
    await expect(request()).rejects.toThrow('different local admission');
    expect((await replica.read())?.state.roster).toEqual(fresh.list);
    expect(old.list.epoch).toBe(2);
});

test('a stale administrator tab cannot authorize a device after another tab changed membership', async () => {
    const { owner, authority, pin, request, issue } = await invite();
    const stale = await request();
    const current = await openNetwork(pin, owner, authority, allow);
    await current.changeMembers([...current.roster.list.members, await proveNetworkMember(pin, await signer(), 2)]);
    await expect(issue(stale.proof)).rejects.toThrow('network changed');
    expect((await authority.read())?.state.roster).toEqual(current.roster.list);
});

test('the receiver verifies the exact head before saving, then verifies the committed data again', async () => {
    const { request, issue, replica } = await invite();
    const enrollment = await request();
    const { list, digest } = await issue(enrollment.proof);
    await expect(enrollment.install(list, nonce())).rejects.toThrow('mismatch');
    await expect(enrollment.install({ ...list, signature: nonce() + nonce() }, digest)).rejects.toThrow('signature');
    expect(await replica.read()).toBeUndefined();
    const broken: NetworkStore = {
        ...replica,
        async read() {
            const row = await replica.read();
            if (!row) return;
            return { ...row, state: { ...row.state, roster: { ...row.state.roster, signature: nonce() + nonce() } } };
        }
    };
    const interrupted = await request(broken);
    await expect(interrupted.install(list, digest)).rejects.toThrow('signature');
    expect((await replica.read())?.generation).toBe(1);
});

test('aborting while the administrator signs prevents a late roster write', async () => {
    const { owner, pin, authority, device, request, offer } = await invite();
    let locked = false;
    const delayed = await openNetwork(pin, {
        ...owner, async sign(data) { locked = true; return owner.sign(data); }
    }, authority, allow);
    const enrollment = await request();
    await expect(admitDevice(delayed, offer, device.publicKey, enrollment, () => {
        if (locked) throw Error('locked');
    })).rejects.toThrow('locked');
    expect((await authority.read())?.generation).toBe(1);
});

test('admission rejects out-of-order, oversized and extra fields before saving or acknowledging', async () => {
    const { admin, offer, device, commitment, replica, discoveryKey } = await invite();
    const sent: string[] = [];
    const endpoint = {
        check: allow, async send(fields: string[]) { sent.push(fields[0]); }, async end() {}, finish: allow
    };
    const source = offerAdmission(endpoint, admin, offer, device.publicKey);
    const guest = receiveAdmission(endpoint, device, offer.adminKey, offer.role, commitment, () => replica, discoveryKey);
    await expect(source.message(['installed', nonce()])).rejects.toThrow('receipt');
    await expect(guest.message(['roster', nonce()])).rejects.toThrow('phase');
    await source.ready();
    await expect(source.message(['proof', nonce(), discoveryKey, 'member'])).rejects.toThrow('frame');
    await expect(source.message(['proof', nonce()])).rejects.toThrow('frame');
    const fields = ['offer', offer.networkId, '2', offer.previousDigest, offer.salt];
    await guest.message(fields);
    await expect(guest.message(fields)).rejects.toThrow('phase');
    await expect(guest.message(['roster', nonce()], new ArrayBuffer(maxRosterBytes + 1))).rejects.toThrow('roster');
    expect(await replica.read()).toBeUndefined();
    expect(sent).toEqual(['offer', 'proof']);
});

test('a concurrent removal after readback cancels receipt dispatch', async () => {
    const { admin, pin, offer, commitment, device, replica, issue, discoveryKey } = await invite();
    const original = admin.roster.list.members;
    let proof = '', confirmed = false;
    const guest = receiveAdmission({
        check: allow, finish: allow, async end() {},
        async send(fields, _, beforeDispatch) {
            if (fields[0] === 'proof') { proof = fields[1]; return; }
            expect(fields[0]).toBe('installed');
            expect(beforeDispatch).toBeFunction();
            const otherTab = await openNetwork(pin, device, replica, allow);
            const removal = await admin.changeMembers(original);
            await otherTab.acceptRoster(removal.list);
            await beforeDispatch?.();
            confirmed = true;
        }
    }, device, offer.adminKey, offer.role, commitment, () => replica, discoveryKey);
    await guest.message(['offer', offer.networkId, '2', offer.previousDigest, offer.salt]);
    const { list, digest } = await issue(proof);
    await expect(guest.message(['roster', digest], new TextEncoder().encode(JSON.stringify(list)).buffer))
        .rejects.toThrow('network changed');
    expect(confirmed).toBe(false);
    expect((await replica.read())?.state.roster.epoch).toBe(3);
});
