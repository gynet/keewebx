import { expect, mock, test } from 'bun:test';

const unmount: (() => void)[] = [];
mock.module('preact/hooks', () => ({
    useEffect(effect: () => void) { effect(); },
    useLayoutEffect(effect: () => (() => void) | undefined) {
        const cleanup = effect();
        if (cleanup) unmount.push(cleanup);
    },
    useRef: (current: unknown) => ({ current })
}));
mock.module('framework/events', () => ({ Events: { emit() {} } }));
mock.module('../src/i18n', () => ({ t: (value: string) => value }));
const { blocksVaultReplacement, hasPendingDrafts, usePendingDraft } = await import('../src/pending-drafts');

test('an untouched editor holds only its own incoming changes and does not trigger a save prompt', () => {
    usePendingDraft(false, () => {}, () => {}, undefined, 'personal', true);
    expect(blocksVaultReplacement('personal')).toBe(true);
    expect(blocksVaultReplacement('work')).toBe(false);
    expect(hasPendingDrafts('personal')).toBe(false);
    unmount.pop()!();
    expect(blocksVaultReplacement('personal')).toBe(false);
});

test('viewing notes does not block sync while unscoped drafts block every vault', () => {
    usePendingDraft(false, () => {}, () => {}, undefined, 'work', false);
    expect(blocksVaultReplacement('work')).toBe(false);
    usePendingDraft(true, () => {}, () => {});
    expect(blocksVaultReplacement('personal')).toBe(true);
    expect(blocksVaultReplacement('work')).toBe(true);
    unmount.pop()!();
    unmount.pop()!();
});
