import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { approveEnrollment, beginEnrollment, offerMembership, requestMembership, vaultMembership } from '../src';

const signer = async () => identity(await generateIdentity());
const allow = () => {};

function endpoint() {
    const frames: { fields: string[]; bytes?: ArrayBuffer }[] = [];
    return {
        frames,
        async send(fields: string[], bytes?: ArrayBuffer) { frames.push({ fields, bytes }); },
        async end() { frames.push({ fields: ['end'] }); },
        finish() { frames.push({ fields: ['closed'] }); }
    };
}

async function setup() {
    const [owner, peer] = await Promise.all([signer(), signer()]);
    const vault = nonce();
    const roster = vaultMembership(vault, owner.publicKey, null);
    const { deviceId, proof } = await roster.prove(peer);
    const challenge = beginEnrollment(vault, owner.publicKey, deviceId, allow);
    const sender = endpoint(), receiver = endpoint();
    const offer = offerMembership(sender, async (request, keyProof) => {
        const signed = await roster.issue(owner, [{ deviceId, proof: keyProof, capabilities: ['read'] }]);
        return approveEnrollment(owner, signed, deviceId, request, allow);
    });
    const join = requestMembership(receiver, challenge.request, proof,
        async reply => (await challenge.accept(reply)).checkpoint);
    await join.ready();
    const request = receiver.frames.shift()!;
    await offer.message(request.fields);
    const list = sender.frames.shift()!;
    return { offer, join, sender, receiver, request, list, proof, challenge };
}

test('only a durable receipt for the signed list completes the exchange', async () => {
    const { offer, join, sender, receiver, request, list } = await setup();
    expect(request.fields.length).toBe(3);
    expect(request.bytes).toBeUndefined();
    await join.message(list.fields, list.bytes);
    const receipt = receiver.frames.shift()!;
    expect(receipt.fields).toEqual(['installed', list.fields[1]]);
    expect(receipt.bytes).toBeUndefined();
    await offer.message(receipt.fields);
    expect(sender.frames).toEqual([{ fields: ['end'] }]);
    await join.message(['end']);
    expect(receiver.frames).toEqual([{ fields: ['closed'] }]);
    await expect(join.message(['end'])).rejects.toThrow('enrollment end');
    await expect(offer.message(receipt.fields)).rejects.toThrow('enrollment receipt');
});

test('a repeated request, extra fields or a receipt for another list cannot finish the owner side', async () => {
    const { offer, sender, request, list } = await setup();
    for (const fields of [request.fields, ['installed', nonce()], ['installed', list.fields[1], 'other']]) {
        await expect(offer.message(fields)).rejects.toThrow('enrollment receipt');
    }
    await expect(offer.message(['installed', list.fields[1]], new ArrayBuffer(8))).rejects.toThrow('enrollment frame');
    expect(sender.frames).toEqual([]);
});

test('a member cannot supply roles or an identity to the owner', async () => {
    const { request } = await setup();
    const sender = endpoint();
    let called = false;
    const offer = offerMembership(sender, async () => {
        called = true;
        throw Error('unreachable');
    });
    for (const fields of [[...request.fields, 'submit'], ['enroll', 'bad', request.fields[2]], ['enroll', nonce(), 'bad']]) {
        await expect(offer.message(fields)).rejects.toThrow('enrollment request');
    }
    expect(called).toBe(false);
    expect(sender.frames).toEqual([]);
});

test('failed writes and wrong checkpoint readback cannot produce a receipt', async () => {
    const { list, proof, challenge } = await setup();
    for (const fail of [true, false]) {
        const receiver = endpoint();
        const join = requestMembership(receiver, challenge.request, proof, async reply => {
            if (fail) throw Error('disk full');
            return { ...(await challenge.accept(reply)).checkpoint, digest: nonce() };
        });
        await join.ready();
        await expect(join.message(list.fields, list.bytes)).rejects.toThrow(fail ? 'disk full' : 'enrollment checkpoint');
        await expect(join.message(['end'])).rejects.toThrow('enrollment end');
        expect(receiver.frames.length).toBe(1);
    }
});

test('malformed, oversized and truncated frames fail before installation', async () => {
    const { list, proof, challenge } = await setup();
    const invalid = [new ArrayBuffer(0), new ArrayBuffer(24 * 1024 + 1), Uint8Array.of(255).buffer,
        list.bytes!.slice(0, -1), new TextEncoder().encode('[1,2]').buffer];
    for (const bytes of invalid) {
        const receiver = endpoint();
        let called = false;
        const join = requestMembership(receiver, challenge.request, proof, async () => {
            called = true;
            throw Error('unreachable');
        });
        await join.ready();
        await expect(join.message(list.fields, bytes)).rejects.toThrow();
        expect(called).toBe(false);
        expect(receiver.frames.length).toBe(1);
    }
});
