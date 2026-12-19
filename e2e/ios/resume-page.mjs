import { activateControl, fillInput, importSample } from './controls.mjs';

// Run inside an ordinary Safari tab. A WebDriver tab is discarded when
// Safari loses the foreground on iOS 26.
async function wait(read) {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
        const value = read();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error('Timed out');
}

function visible(selector) {
    return wait(() => {
        const element = document.querySelector(selector);
        return element?.getClientRects().length && !element.disabled && element;
    });
}

function savedWithMesh() {
    return !document.hidden && document.querySelector('#sync-state.sync--saved')?.textContent.trim() === 'Saved in browser' &&
        !document.querySelector('.device-sync, .vault-headless, .vault-p2p');
}

async function checkpoint(name) {
    const response = await fetch('/ios/' + name, { method: 'POST' });
    if (!response.ok) throw Error('Checkpoint failed');
}

let stage = 'enable';
try {
    if (!/iPhone/.test(navigator.userAgent) || innerWidth >= 760) throw Error('Expected an iPhone');
    activateControl(await wait(() => [...document.querySelectorAll('.add-row')].find(el =>
        !el.disabled && el.getClientRects().length && el.textContent.trim() === 'Pair a device')));
    const toggle = await visible('.device-sync__toggle input');
    if (!toggle.checked) activateControl(toggle);
    await visible('.device-sync__choices button');
    activateControl(await visible('.extensions-page [aria-label="Back to vault"]'));

    stage = 'import';
    await visible('#open-file');
    importSample(await (await fetch('/ios/sample')).text());
    fillInput(await visible('#password'), 'test');
    activateControl(await visible('#unlock'));
    await visible('.entry-row[data-entry="Sample Entry"]');
    await visible('.entry-row[data-entry="DisabledQ"]');
    await wait(savedWithMesh);

    stage = 'switch';
    let hidden = false, resumed = false;
    document.addEventListener('visibilitychange', function observe(event) {
        if (!event.isTrusted) return;
        if (document.hidden) hidden = true;
        else if (hidden) {
            resumed = true;
            document.removeEventListener('visibilitychange', observe);
        }
    });
    await checkpoint('switch');
    await wait(() => resumed && savedWithMesh());
    stage = 'entry';
    activateControl(await visible('.entry-row[data-entry="Sample Entry"]'));
    if ((await visible('#entry-title')).innerText !== 'Sample Entry') throw Error('Unexpected entry');
    await checkpoint('resumed');
    stage = 'lock';
    activateControl(await visible('.mobile-toolbar #lock'));
    await visible('.vault-row[data-vault="KDBX4.1"]');
    if (document.querySelector('.entry-row, #entry-title')) throw Error('Vault still visible');
    await checkpoint('locked');
} catch {
    await checkpoint('failed-' + stage);
}
