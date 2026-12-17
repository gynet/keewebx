import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Builder, By, error, until } from 'selenium-webdriver';

const udid = process.argv[2];
assert.match(udid, /^[0-9a-f-]{36}$/i);
const builder = new Builder().disableEnvironmentOverrides()
    .usingServer('http://localhost:4444')
    .withCapabilities({
        browserName: 'Safari', platformName: 'iOS',
        'safari:useSimulator': true, 'safari:deviceUDID': udid
    });

async function connect() {
    try {
        return await builder.build();
    } catch (cause) {
        // A newly booted simulator can expose Safari before its inspector is ready.
        if (!(cause instanceof error.SessionNotCreatedError) || !cause.message.includes('RWIApplication')) throw cause;
        console.warn('Safari inspector still starting, retrying session creation once');
        return builder.build();
    }
}

async function visible(selector) {
    const element = await driver.wait(until.elementLocated(By.css(selector)), 30000);
    return driver.wait(until.elementIsVisible(element), 10000);
}

function capture(name) {
    execFileSync('xcrun', ['simctl', 'io', udid, 'screenshot', `test-results/ios/${name}.png`]);
    console.log(name);
}

let driver;
try {
    driver = await connect();
    await driver.get('http://127.0.0.1:8085/next.html');
    const info = await driver.executeScript('return [navigator.userAgent, innerWidth, innerHeight]');
    console.log('Safari', info);
    assert.match(info[0], /iPhone/);
    assert.ok(info[1] > 0 && info[1] < 760, 'Expected the phone viewport');
    const demo = await visible('#open-demo');
    capture('01-start');
    await demo.click();

    const row = await visible('.entry-row[data-entry="GitHub"]');
    await visible('.mobile-toolbar #lock');
    capture('02-demo');
    await row.click();
    assert.equal(await (await visible('#entry-title')).getText(), 'GitHub');
    assert.equal(await (await visible('[data-field="user"] .field__value')).getText(), 'demouser');
    capture('03-entry');

    await (await visible('.mobile-toolbar #lock')).click();
    await visible('#open-demo');
    assert.equal((await driver.findElements(By.css('.entry-row, #entry-title'))).length, 0);
    capture('04-locked');

    // Inspect the two entry points without creating an invitation, contacting
    // a relay, requesting camera access or recording a pairing secret.
    const pairing = By.xpath("//button[normalize-space(.)='Pair a device']");
    await (await driver.wait(until.elementLocated(pairing), 10000)).click();
    const toggle = await visible('.device-sync__toggle input');
    assert.equal(await toggle.isSelected(), false);
    assert.match(await (await visible('.device-sync__toggle')).getText(), /Private network/);
    await toggle.click();
    await visible('.device-sync__choices button');
    const actions = await driver.findElements(By.css('.device-sync__choices button strong'));
    assert.deepEqual(await Promise.all(actions.map(action => action.getText())), ['Invite device', 'Join network']);
    assert.equal(await driver.executeScript(`
        const panel = document.querySelector('.device-sync');
        return panel.scrollWidth <= panel.clientWidth &&
            !panel.querySelector('details[open], .device-sync__peer, img, video:not([hidden])');
    `), true);
    capture('05-private-network');
    await toggle.click();
    await driver.wait(until.stalenessOf(actions[0]), 10000);
    assert.equal(await toggle.isSelected(), false);
} catch (error) {
    try { capture('failure'); } catch (captureError) { console.error(captureError); }
    throw error;
} finally {
    await driver?.quit();
}
