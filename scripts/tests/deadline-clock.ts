import { spyOn } from 'bun:test';

// Drive sync deadlines directly. Bun's asynchronous test runner and the
// actual work performed between callbacks must keep running on real time.
export function deadlineClock() {
    let now = Date.now();
    let nextId = 1;
    const pending = new Map<number, { at: number; run(): void }>();
    const date = spyOn(Date, 'now').mockImplementation(() => now);
    function schedule(run: () => void, delay = 0) {
        const id = nextId++;
        pending.set(id, { at: now + delay, run });
        return id;
    }
    function repeat(run: () => void, delay: number) {
        if (!Number.isFinite(delay) || delay <= 0) throw Error('expected a positive interval');
        const id = schedule(tick, delay);
        function tick() {
            pending.set(id, { at: now + delay, run: tick });
            run();
        }
        return id;
    }
    function cancel(id: unknown) { pending.delete(Number(id)); }
    const start = spyOn(globalThis, 'setTimeout').mockImplementation(schedule as typeof setTimeout);
    const stop = spyOn(globalThis, 'clearTimeout').mockImplementation(cancel);
    const interval = spyOn(globalThis, 'setInterval').mockImplementation(repeat as typeof setInterval);
    const clear = spyOn(globalThis, 'clearInterval').mockImplementation(cancel);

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
        clear.mockRestore();
        interval.mockRestore();
        stop.mockRestore();
        start.mockRestore();
        date.mockRestore();
        pending.clear();
    }
    return { advance, [Symbol.dispose]: restore };
}
