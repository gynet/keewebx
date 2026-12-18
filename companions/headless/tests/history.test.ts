import { expect, test } from 'bun:test';
import { planRepair } from '../src/history';

function record(revisionId: string, ...parents: string[]) {
    return { revisionId, parents };
}

test('an existing pending revision links two separate gaps in either traversal order', () => {
    const revisions = [record('middle', 'root'), record('tip', 'child')];
    const backup = [record('child', 'middle'), record('root')];
    for (const missing of [['root', 'child'], ['child', 'root']]) {
        const target = { revisions, missing, pending: ['middle', 'tip'] };
        expect(planRepair(target, backup)).toEqual({ required: ['root', 'child'], unavailable: [] });
    }
});

test('long shared ancestry is visited once without recursive calls', () => {
    const depth = 20000;
    const backup = [record('0')];
    for (let i = 1; i < depth; i++) backup.push(record(String(i), String(i - 1)));
    const missing = [String(depth - 1), String(depth - 2)];
    const target = { revisions: [record('tip', ...missing)], missing, pending: ['tip'] };
    const plan = planRepair(target, backup);
    expect(plan.required).toHaveLength(depth);
    expect(plan.required.every((id, i) => id === String(i))).toBe(true);
    expect(plan.unavailable).toEqual([]);
});
