// Use a fresh authenticated channel after failure. Keep retries bounded when a
// peer stays offline. A visibility or network change starts a fresh cycle.
export function retryDelay(failures: number, random: () => number = Math.random) {
    if (!Number.isInteger(failures) || failures < 1 || failures > 6) return;
    return Math.min(60000, 3000 * 2 ** (failures - 1)) + Math.floor(random() * 2000);
}
