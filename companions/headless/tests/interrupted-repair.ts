// Only run as an isolated child. The first ancestor is durable when the
// second insert is staged, so the next run must resume at the second one.
import './spill-pages';
import { repairVaultHistory } from '../src';

const [directory, backup, vault] = process.argv.slice(2);
let attempts = 0;
await repairVaultHistory(directory, backup, vault, () => {
    if (++attempts === 2) process.kill(process.pid, 'SIGKILL');
});
throw Error('repair survived the simulated interruption');
