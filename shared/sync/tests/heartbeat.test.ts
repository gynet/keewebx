import { afterEach, beforeEach, expect, jest, mock, setSystemTime, test } from 'bun:test';
import { heartbeat, type HeartbeatEvent } from '../src/heartbeat';

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

// Advance the wall clock only. Promise reactions can run before overdue
// timers when a suspended browser or resident node resumes.
for (const outcome of ['reply', 'rejection']) {
    test('a late ' + outcome + ' after sleep requires a fresh probe before reporting online', async () => {
        const stale = Promise.withResolvers<number>();
        const done = Promise.withResolvers<void>();
        const ping = mock(async () => 7).mockImplementationOnce(() => stale.promise);
        const lost = mock(() => done.resolve());
        const events: HeartbeatEvent[] = [], latencies: number[] = [];
        const monitor = heartbeat(ping, lost, (event, ms) => {
            events.push(event);
            if (ms !== undefined) latencies.push(ms);
            if (event === 'ack') done.resolve();
        });
        try {
            monitor.probe();
            await Promise.resolve();
            setSystemTime(Date.now() + 60_000);
            if (outcome === 'reply') stale.resolve(60_000);
            else stale.reject(Error('stale'));
            await done.promise;
            expect(events).toEqual(['sent', 'sleep_gap', 'sent', 'ack']);
            expect(latencies).toEqual([7]);
            expect(ping).toHaveBeenCalledTimes(2);
            expect(lost).not.toHaveBeenCalled();
            expect(jest.getTimerCount()).toBe(1);
        } finally { monitor.stop(); }
        expect(jest.getTimerCount()).toBe(0);
    });

    test('a ' + outcome + ' at the ordinary deadline times out exactly once', async () => {
        const stale = Promise.withResolvers<number>();
        const done = Promise.withResolvers<void>();
        const lost = mock(() => done.resolve());
        const events: HeartbeatEvent[] = [];
        const monitor = heartbeat(() => stale.promise, lost, event => {
            events.push(event);
            if (event === 'ack') done.resolve();
        });
        try {
            monitor.probe();
            await Promise.resolve();
            setSystemTime(Date.now() + 12_000);
            if (outcome === 'reply') stale.resolve(12_000);
            else stale.reject(Error('late'));
            await done.promise;
            jest.advanceTimersByTime(60_000);
            expect(events).toEqual(['sent', 'timeout']);
            expect(lost).toHaveBeenCalledTimes(1);
            expect(jest.getTimerCount()).toBe(0);
        } finally { monitor.stop(); }
    });
}
