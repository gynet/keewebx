// ==UserScript==
// @name         KeeWebX No-GM Connect PoC (test fixture only)
// @namespace    keewebx-no-gm-local-poc
// @version      0.1.0
// @match        __MATCH_HOST__/*
// @noframes
// @run-at       document-idle
// @inject-into  content
// ==/UserScript==

(() => {
    'use strict';
    const app = '__APP_ORIGIN__';
    const siteIndex = JSON.parse('__SITE_ORIGINS__').indexOf(location.origin);
    if (siteIndex < 0 || location.pathname !== '/' || !document.querySelector('#no-gm-test-login')) return;

    const button = document.querySelector('#fill');
    const events = document.querySelector('#events');
    const log = text => { events.textContent += `${new Date().toISOString()} ${text}\n`; };
    button.hidden = false;
    document.querySelector('#install-hint').hidden = true;
    log('Userscript ready');

    button.addEventListener('click', event => {
        if (!event.isTrusted || button.disabled) return;
        const id = crypto.randomUUID();
        const helper = window.open(`${app}/relay.html#${id}/${siteIndex}`, '_blank');
        if (!helper) { log('Popup blocked. Allow popups and try again.'); return; }

        button.disabled = true;
        document.querySelector('#demo-user').value = '';
        document.querySelector('#demo-password').value = '';
        const channel = new MessageChannel();
        const deadline = Date.now() + 60000;
        let transferred = false, ready = false, requested = false, finished = false;
        let account;
        log('Temporary page opened');

        function finish(message) {
            if (finished) return;
            finished = true;
            log(message);
            clearTimeout(timer);
            removeEventListener('message', fromHelper);
            removeEventListener('pagehide', onPageHide);
            document.removeEventListener('visibilitychange', continueWhenVisible);
            channel.port1.close();
            if (!transferred) channel.port2.close();
            account = undefined;
            button.disabled = false;
        }

        function continueWhenVisible() {
            if (finished) return;
            if (Date.now() >= deadline) { finish('Timed out. Check the test App log.'); return; }
            if (document.hidden) return;
            if (account) {
                document.querySelector('#demo-user').value = account.user;
                document.querySelector('#demo-password').value = account.password;
                finish('Filled fixture credentials over MessagePort.');
                return;
            }
            if (!ready || requested) return;
            requested = true;
            log('Sending demo lookup');
            channel.port1.postMessage({ kind: 'lookup', id });
        }

        function fromHelper(message) {
            if (finished || message.source !== helper || message.origin !== app || message.data?.id !== id) return;
            if (message.data.kind === 'helper-error') { finish(message.data.message); return; }
            if (message.data.kind !== 'relay-ready' || transferred) return;
            helper.postMessage({ kind: 'handoff', id }, app, [channel.port2]);
            transferred = true;
            log('Port handed to helper');
        }

        function onPageHide() { finish('Login page left. Connection discarded.'); }

        channel.port1.onmessage = ({ data }) => {
            if (finished || data?.id !== id) return;
            if (Date.now() >= deadline) { finish('Late response discarded'); return; }
            if (data.kind === 'error') { finish(data.message); return; }
            if (data.kind === 'app-ready') {
                ready = true;
                log('App received the port. Return to this tab if Safari left the helper open.');
                continueWhenVisible();
            } else if (requested && data.kind === 'approval-required') {
                log('Open the test App tab, enable demo autofill, then return here.');
            } else if (requested && data.kind === 'no-match') {
                finish('No demo entry matches this origin. No credentials returned.');
            } else if (requested && data.kind === 'demo-account') {
                account = data;
                continueWhenVisible();
            }
        };

        const timer = setTimeout(() => finish('Timed out. Check the test App log.'), 60000);
        addEventListener('message', fromHelper);
        addEventListener('pagehide', onPageHide, { once: true });
        document.addEventListener('visibilitychange', continueWhenVisible);
    });
})();
