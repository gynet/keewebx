import { expect, test } from 'bun:test';
import { planPublication } from '../revisions/publication-plan';

function version(revisionId: string, parents: string[] = [], deviceId = 'local') {
    return { revisionId, parents, deviceId };
}

test('a single version is both the selected head and the initial copy', () => {
    const plan = planPublication('root', 'local', [version('root')]);
    expect(plan?.root).toBe('root');
    expect(plan?.count).toBe(1);
    expect(plan?.pending(new Set())).toEqual({ needsInitial: true, versions: [], remaining: 1 });
    expect(plan?.pending(new Set(['root']))).toEqual({ needsInitial: false, versions: [], remaining: 0 });
});

test('only the selected tip and its ancestors participate, regardless of index order', () => {
    const plan = planPublication('tip', 'local', [
        version('tip', ['parent']), version('other', ['root']), version('parent', ['root']),
        version('foreign', ['unavailable'], 'guest'), version('root'), version('another-root')
    ]);
    expect(plan?.root).toBe('root');
    expect(plan?.count).toBe(3);
    expect(plan?.pending(new Set(['other']))).toEqual({
        needsInitial: true, versions: ['parent', 'tip'], remaining: 3
    });
});

test('a merge publishes the common ancestor once and both parents before their child', () => {
    const plan = planPublication('merge', 'local', [
        version('left', ['base']), version('merge', ['left', 'right']), version('root'),
        version('base', ['root']), version('right', ['base'])
    ]);
    if (!plan) throw Error('expected a merge plan');
    expect(plan.count).toBe(5);
    const { versions, remaining } = plan.pending(new Set());
    expect(remaining).toBe(5);
    expect(versions[0]).toBe('base');
    expect(versions.slice(1, 3).sort()).toEqual(['left', 'right']);
    expect(versions[3]).toBe('merge');
    const stored = new Set(['root', 'base', 'left']);
    expect(plan.pending(stored)).toEqual({ needsInitial: false, versions: ['right', 'merge'], remaining: 2 });
    stored.add('right').add('merge');
    expect(plan.pending(stored)).toEqual({ needsInitial: false, versions: [], remaining: 0 });
});

test('a missing head or missing parent on either path blocks publication', () => {
    expect(planPublication('absent', 'local', [version('root')])).toBeUndefined();
    expect(planPublication('merge', 'local', [
        version('root'), version('merge', ['root', 'child']), version('child', ['missing'])
    ])).toBeUndefined();
});

test('the selected head and every ancestor must belong to the local author', () => {
    for (const foreign of ['root', 'parent', 'tip']) {
        const revisions = [version('root'), version('parent', ['root']), version('tip', ['parent'])];
        for (const row of revisions) if (row.revisionId === foreign) row.deviceId = 'guest';
        expect(planPublication('tip', 'local', revisions)).toBeUndefined();
    }
});

test('a merge of independent roots cannot be published as a single history', () => {
    expect(planPublication('merge', 'local', [
        version('one'), version('two'), version('merge', ['one', 'two'])
    ])).toBeUndefined();
});

test('a cycle cannot masquerade as a second path to the same root', () => {
    expect(planPublication('merge', 'local', [
        version('a', ['b']), version('b', ['a']), version('root'), version('merge', ['a', 'root'])
    ])).toBeUndefined();
});
