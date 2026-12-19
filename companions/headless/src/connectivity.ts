import { networkInterfaces } from 'node:os';
import type { Diagnostic } from './diagnostics';

// A node may have several peers. Poll once for the whole process and expose only
// the change notification. Interface names and addresses never leave this closure.
export function connectivityCheck(target: EventTarget, diagnostic: Diagnostic, inspect = networkInterfaces) {
    function addresses() {
        try {
            return Object.values(inspect()).flatMap(entries => entries
                ?.filter(entry => !entry.internal).map(entry => entry.address) ?? []).sort().join('\n');
        } catch {
            // Some hosts do not expose interface details. Sleep detection still works.
            return undefined;
        }
    }
    let previous = addresses();
    let last = Date.now();
    return () => {
        const now = Date.now();
        const gap = now - last;
        if (gap >= 0 && gap < 15_000) return;
        last = now;
        const next = addresses();
        const changed = previous !== undefined && next !== undefined && next !== previous;
        if (next !== undefined) previous = next;
        if (gap > 45_000) diagnostic('node.sleep_gap', { durationMs: gap });
        if (changed) diagnostic('node.network_changed');
        if (changed || gap > 45_000) target.dispatchEvent(new Event('change'));
    };
}
