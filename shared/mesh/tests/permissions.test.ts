import { test, expect } from 'bun:test';
import { Permissions, type Action } from '../src/index';

test('permissions do not cross vaults, devices or epochs', () => {
    const permissions = new Permissions();
    const personal = permissions.grant('personal', 'phone', ['send']);
    const work = permissions.grant('work', 'phone', ['receive']);
    const tablet = permissions.grant('personal', 'tablet', ['send']);
    permissions.revoke('personal', 'phone');
    expect(() => personal('send')).toThrow();
    expect(() => work('send')).toThrow();
    work('receive');
    tablet('send');
    permissions.suspend();
    expect(() => work('receive')).toThrow();
    expect(() => tablet('send')).toThrow();
});

test('revocation is scoped and old capabilities cannot revive', () => {
    const permissions = new Permissions();
    const a = permissions.grant('v', 'a', ['send']);
    const b = permissions.grant('v', 'b', ['receive']);
    expect(() => a('apply')).toThrow();
    permissions.revoke('v', 'a');
    permissions.grant('v', 'a', ['send']);
    expect(() => a('send')).toThrow();
    b('receive');
    permissions.suspend();
    expect(() => b('receive')).toThrow();
});

test('a replacement invalidates in-flight work and a caller cannot mutate an issued grant', () => {
    const permissions = new Permissions();
    const actions: Action[] = ['announce'];
    const original = permissions.grant('team/a', 'b', actions);
    const other = permissions.grant('team', 'a/b', ['apply']);
    actions.push('apply');
    expect(() => original('apply')).toThrow('access denied');
    const replacement = permissions.grant('team/a', 'b', ['announce']);
    expect(() => original('announce')).toThrow('access denied');
    replacement('announce');
    permissions.revoke('team/a', 'b');
    expect(() => replacement('announce')).toThrow('access denied');
    other('apply');
});
