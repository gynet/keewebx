import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { Builder, By, error, until } from 'selenium-webdriver';
import { runStorage } from './storage.mjs';
import { activateControl } from './controls.mjs';

const udid = process.argv[2];
assert.match(udid, /^[0-9a-f-]{36}$/i);
const scenario = process.env.IOS_SCENARIO || 'demo';
assert.ok(['demo', 'storage'].includes(scenario), 'Unsupported simulator scenario');
const builder = new Builder().disableEnvironmentOverrides()
    .usingServer('http://localhost:4444')
    .withCapabilities({
        browserName: 'Safari', platformName: 'iOS',
        'safari:useSimulator': true, 'safari:deviceUDID': udid
    });

async function connect() {
    // A successful simctl launch and WebDriver status check can precede
    // discovery of Safari's inspector by several minutes on a cold Intel Mac.
    const attempts = scenario === 'storage' ? 5 : 2;
    for (let attempt = 1; ; attempt++) {
        try {
            return await builder.build();
        } catch (cause) {
            if (attempt >= attempts || !(cause instanceof error.SessionNotCreatedError)) throw cause;
            if (!cause.message.includes('RWIApplication') &&
                !cause.message.includes('Booting Simulator.app if not already running')) throw cause;
            console.warn(`Waiting for Simulator and Safari before session attempt ${attempt + 1}/${attempts}`);
            await delay(5000);
        }
    }
}

async function visible(selector) {
    const element = await driver.wait(until.elementLocated(By.css(selector)), 30000);
    return driver.wait(until.elementIsVisible(element), 10000);
}

// Loaded simulators can turn a WebDriver tap into a text-selection long press.
// Exercise DOM activation only after checking the actual hit target in Safari.
async function activate(element) {
    await driver.wait(until.elementIsVisible(element), 10000);
    assert.ok(await element.isEnabled(), 'Expected an enabled control');
    await driver.executeScript(activateControl, element);
}

function capture(name) {
    execFileSync('xcrun', ['simctl', 'io', udid, 'screenshot', `test-results/ios/${name}.png`]);
    console.log(name);
}

async function runDemo() {
    const demo = await visible('#open-demo');
    capture('01-start');
    await activate(demo);

    const row = await visible('.entry-row[data-entry="GitHub"]');
    await visible('.mobile-toolbar #lock');
    capture('02-demo');
    await activate(row);
    assert.equal(await (await visible('#entry-title')).getText(), 'GitHub');
    assert.equal(await (await visible('[data-field="user"] .field__value')).getText(), 'demouser');
    capture('03-entry');

    await activate(await visible('.mobile-toolbar #lock'));
    await visible('#open-demo');
    assert.equal((await driver.findElements(By.css('.entry-row, #entry-title'))).length, 0);
    capture('04-locked');

    // Inspect the two entry points without creating an invitation, contacting
    // a relay, requesting camera access or recording a pairing secret.
    const pairing = By.xpath("//button[normalize-space(.)='Pair a device']");
    await activate(await driver.wait(until.elementLocated(pairing), 10000));
    const toggle = await visible('.device-sync__toggle input');
    assert.equal(await toggle.isSelected(), false);
    assert.match(await (await visible('.device-sync__toggle')).getText(), /Enable device sync/);
    await activate(toggle);
    await visible('.device-sync__choices button');
    const actions = await driver.findElements(By.css('.device-sync__choices button strong'));
    assert.deepEqual(await Promise.all(actions.map(action => action.getText())), ['Invite device', 'Join network']);
    assert.equal(await driver.executeScript(`
        const panel = document.querySelector('.device-sync');
        return panel.scrollWidth <= panel.clientWidth &&
            !panel.querySelector('details[open], .device-sync__peer, img, video:not([hidden])');
    `), true);
    capture('05-private-network');
    await activate(toggle);
    await driver.wait(until.stalenessOf(actions[0]), 10000);
    assert.equal(await toggle.isSelected(), false);
    await activate(toggle);
    await visible('.device-sync__choices button');
    await driver.navigate().refresh();
    await activate(await driver.wait(until.elementLocated(pairing), 10000));
    assert.equal(await (await visible('.device-sync__toggle input')).isSelected(), true);
}

let driver, failed = false;
try {
    driver = await connect();
    await driver.get('http://127.0.0.1:8085/next.html');
    const info = await driver.executeScript('return [navigator.userAgent, innerWidth, innerHeight]');
    console.log('Safari', info, scenario);
    assert.match(info[0], /iPhone/);
    assert.ok(info[1] > 0 && info[1] < 760, 'Expected the phone viewport');
    if (scenario === 'storage') await runStorage({ driver, visible, activate, capture });
    else await runDemo();
} catch (error) {
    failed = true;
    try { capture('failure'); } catch (captureError) { console.error(captureError); }
    throw error;
} finally {
    try { await driver?.quit(); } catch (cause) {
        if (!failed) throw cause;
        console.warn('Safari session cleanup failed:', cause.name);
    }
}
