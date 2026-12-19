import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Use the same public file as the desktop editor tests. Safari Simulator
// cannot pick a host file, so supply a File to the normal import handler.
export async function localSample({ driver, visible, activate }) {
    const fixture = await readFile(new URL('../../core/db/resources/KDBX4.1.kdbx', import.meta.url), 'base64');
    const row = '.vault-row[data-vault="KDBX4.1"]';

    async function selectFile() {
        await visible('#open-file');
        await driver.executeScript(function (data) {
            const input = document.querySelector('#open-file-input');
            const file = new File([Uint8Array.from(atob(data), ch => ch.charCodeAt(0))], 'KDBX4.1.kdbx',
                { type: 'application/octet-stream' });
            const transfer = new DataTransfer();
            transfer.items.add(file);
            input.files = transfer.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
        }, fixture);
    }

    async function fill(input, value) {
        await driver.executeScript(function (control, text) {
            control.value = text;
            control.dispatchEvent(new Event('input', { bubbles: true }));
            control.blur();
        }, input, value);
    }

    async function unlock(title) {
        await fill(await visible('#password'), 'test');
        await activate(await visible('#unlock'));
        await visible(`.entry-row[data-entry="${title}"]`);
        await visible('.entry-row[data-entry="DisabledQ"]');
    }

    async function lock() {
        await driver.wait(() => driver.executeScript(function () {
            return document.querySelector('#sync-state')?.classList.contains('sync--saved');
        }), 30000, 'The local save did not finish');
        await activate(await visible('.mobile-toolbar #lock'));
        await visible(row);
    }

    return { row, selectFile, fill, unlock, lock };
}

export async function runStorage({ driver, visible, activate, capture }) {
    const { row, selectFile, fill, unlock, lock } = await localSample({ driver, visible, activate });
    const edited = 'Stored on this device';
    async function reopen() {
        await driver.navigate().refresh();
        await visible(row);
        await unlock(edited);
    }

    async function remove(accept) {
        // Use the accessible keyboard path to reveal the action. Only the
        // confirmation response is supplied by the test, never the deletion.
        await driver.executeScript(function (control) {
            control.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        }, await visible(row));
        const remove = await visible('.vault-row__remove:not(:disabled)');
        const messages = await driver.executeScript(function (control, answer) {
            const prompts = [];
            const confirm = window.confirm;
            window.confirm = message => { prompts.push(message); return answer; };
            try { control.click(); } finally { window.confirm = confirm; }
            return prompts;
        }, remove, accept);
        assert.equal(messages.length, 1);
        assert.match(messages[0], /^Remove KDBX4\.1\.kdbx from this browser\?/);
    }

    await selectFile();
    await unlock('Sample Entry');
    // Simulate the offline signal for the current document only. The page
    // reload below exercises a fresh application reading its own local copy.
    await driver.executeScript(function () {
        Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
        window.dispatchEvent(new Event('offline'));
    });
    await activate(await visible('.entry-row[data-entry="Sample Entry"]'));
    await activate(await visible('.entry-detail__actions > .pill--tinted'));
    const title = await visible('.entry-editor__field .field-label input');
    assert.equal(await title.getProperty('value'), 'Sample Entry');
    await fill(title, edited);
    await activate(await visible('.entry-editor__actions button[type="submit"]'));
    assert.equal(await (await visible('#entry-title')).getText(), edited);
    assert.equal(await driver.executeScript('return navigator.onLine'), false);
    await lock();
    await reopen();
    capture('01-local-edit-reopened');

    await lock();
    await remove(false);
    await reopen();
    capture('02-cancel-preserved-edit');

    await lock();
    await remove(true);
    await driver.wait(() => driver.executeScript('return !document.querySelector(".vault-row")'), 30000);
    await driver.navigate().refresh();
    await visible('#open-file');
    assert.equal(await driver.executeScript('return document.querySelectorAll(".vault-row").length'), 0);
    capture('03-local-copy-removed');

    await selectFile();
    await unlock('Sample Entry');
    capture('04-original-file-reopened');
}
