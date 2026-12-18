// Opt-in, from companions/headless:
//   bun --no-install tests/volume.ts prepare <existing-parent>
//   bun --no-install tests/volume.ts verify <printed-trial-directory>
// The operator chooses when to restart the host. Verification only reads the trial.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { prepareTrial, scenarios, verifyTrial, type Samples } from './volume-trial';

const format = 'keewebx-volume-v1';

function payload(label: string) {
    return new TextEncoder().encode(`Synthetic volume trial: ${label}\n`);
}

function textSamples(): Samples {
    return new Map(Object.values(scenarios).flat().map(label => [label, payload(label)]));
}

function shellQuote(path: string) {
    return `'${path.replaceAll("'", "'\\''")}'`;
}

const script = shellQuote(process.argv[1]);
const [command, path, ...extra] = process.argv.slice(2);
if (!path?.trim() || extra.length || (command !== 'prepare' && command !== 'verify')) {
    console.error(`Usage: bun ${script} prepare <existing-parent> | verify <trial-directory>`);
    process.exitCode = 2;
} else {
    console.log(`${process.platform}/${process.arch} Bun ${Bun.version}`);
    if (command === 'prepare') {
        const root = mkdtempSync(join(realpathSync(path), 'keewebx-volume-'));
        console.log('Trial directory:', root);
        await prepareTrial(root, format, textSamples());
        console.log(`bun --no-install ${script} verify ${shellQuote(root)}`);
    } else {
        const { files } = await verifyTrial(resolve(path), format);
        assert.deepEqual(files, textSamples());
        console.log('Verified original and backup. Each has 5 exact payloads and receipts, 1 latest tip and 2 fork tips.');
        console.log('Record any host restart separately. This check cannot establish that a reboot occurred.');
    }
}
