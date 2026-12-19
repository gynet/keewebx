import { expect, test } from 'bun:test';
import { deadlineClock } from './deadline-clock';

test('a repeating tick can cancel itself and another deadline, then schedule a final callback', () => {
    const real = { setInterval, clearInterval, setTimeout, clearTimeout, now: Date.now };
    const events: string[] = [];
    {
        using clock = deadlineClock();
        const start = Date.now();
        const timer = setInterval(() => {
            events.push(`tick ${Date.now() - start}`);
            if (events.length === 2) {
                clearInterval(timer);
                clearTimeout(delayed);
                setTimeout(() => events.push('done'), 1);
            }
        }, 2);
        const delayed = setTimeout(() => events.push('canceled'), 5);
        clock.advance(3);
        expect(events).toEqual(['tick 2']);
        clock.advance(10);
        expect(events).toEqual(['tick 2', 'tick 4', 'done']);
        expect(Date.now() - start).toBe(13);
    }
    expect({ setInterval, clearInterval, setTimeout, clearTimeout, now: Date.now }).toEqual(real);
});
