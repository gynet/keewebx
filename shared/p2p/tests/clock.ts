import { spyOn } from 'bun:test';

// Only advance the one-shot deadlines used by the pairing fixture. Bun's
// event loop and asynchronous callbacks must keep running on real time.
export function pairingClock() {
    let now = Date.now();
    let nextId = 1;
    const pending = new Map<number, { at: number; run(): void }>();
    const date = spyOn(Date, 'now').mockImplementation(() => now);
    const start = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, delay = 0) => {
        const id = nextId++;
        pending.set(id, { at: now + delay, run });
        return id;
    }) as typeof setTimeout);
    const stop = spyOn(globalThis, 'clearTimeout').mockImplementation(id => { pending.delete(Number(id)); });

    function advance(ms: number) {
        const end = now + ms;
        if (!Number.isFinite(end) || end < now) throw Error('invalid time step');
        // Equal deadlines fire in registration order. A callback can cancel
        // or replace another timer, so reconsider the queue after each one.
        for (;;) {
            const next = [...pending].sort(([, a], [, b]) => a.at - b.at)[0];
            if (!next || next[1].at > end) break;
            const [id, { at, run }] = next;
            pending.delete(id);
            now = at;
            run();
        }
        now = end;
    }

    function restore() {
        stop.mockRestore();
        start.mockRestore();
        date.mockRestore();
        pending.clear();
    }
    return { advance, [Symbol.dispose]: restore };
}
