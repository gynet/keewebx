import { expect, test } from 'bun:test';
import { authChallenge, authDenied, authFailure, authUnreachable, browserAuth, browserSession, sessionPolicy } from '../src/extensions/core/authentication';

const resource = new URL('https://dav.example.com:8443/dav/private.kdbx?discard=token');
const profile = { type: 'browser-session', version: 1, loginUrl: 'https://dav.example.com:8443/login' };

test('the built-in browser session is opt-in, versioned and origin-bound', () => {
    expect(sessionPolicy(resource, undefined)).toBeUndefined();
    expect(browserSession.loginUrl(resource)).toBe(resource.origin + '/');
    expect(sessionPolicy(resource, profile)?.credentials).toBe('include');
    expect(browserAuth(resource, { ...profile, token: 'discard' })).toEqual(profile);
    expect(() => sessionPolicy(new URL('https://other.example.com/vault'), profile)).toThrow();
    for (const invalid of [null, false, {}, { ...profile, type: 'other' }, { ...profile, version: 2 }]) {
        expect(() => sessionPolicy(resource, invalid)).toThrow();
    }
});

test('previously saved gateway settings keep their version and origin checks', () => {
    const legacy = { ...profile, type: 'cloudflare-access' };
    expect(browserAuth(resource, legacy)).toEqual(profile);
    expect(sessionPolicy(resource, legacy)).toBe(browserSession);
    expect(() => browserAuth(resource, { ...legacy, version: 2 })).toThrow();
    expect(() => browserAuth(new URL('https://other.example.com/vault'), legacy)).toThrow();
});

test('sign-in links never include vault params or accept credentials, redirects to other origins or insecure schemes', () => {
    for (const loginUrl of ['http://dav.example.com:8443/', 'https://dav.example.com/login',
        'https://dav.example.com.evil.test:8443/', 'https://secret@dav.example.com:8443/',
        'https://dav.example.com:8443/?token=test', 'https://dav.example.com:8443/#secret',
        'data:text/html,sign-in', 'javascript:0', '//dav.example.com:8443/', '']) {
        expect(() => browserAuth(resource, { ...profile, loginUrl })).toThrow();
    }
    expect(() => browserSession.loginUrl(new URL('http://localhost/vault.kdbx'))).toThrow();
});

test('a login challenge, a denial and an opaque network failure pause writes without assuming an expired session', () => {
    expect(browserSession.classify(200, 'text/html; charset=utf-8')).toBe(authChallenge);
    expect(browserSession.classify(403, 'text/html')).toBe(authDenied);
    for (const failure of [authChallenge, authDenied, authUnreachable]) expect(authFailure(String(new Error(failure)))).toBe(true);
    for (const status of [401, 404, 412, 500]) expect(browserSession.classify(status, 'text/html')).toBeUndefined();
    expect(browserSession.classify(200, 'application/octet-stream')).toBeUndefined();
    expect(authFailure('offline')).toBe(false);
});
