import {
    ChannelInterrupted, type Channel, type ChannelEvents, type DiscoveryMode, type PairTransport, type Route
} from './transport';

const directMs = 10_000;
const relayMs = 45_000;

interface Attempt {
    current(): void;
    relaying?(): void;
    select(route: Route): void;
}

// Only switch before the first binding reaches the session. Each side starts
// its own deadline when a remote description arrives, so a silent peer or
// passive pairing listener never requests a relay.
export function openChannel(transport: PairTransport, route: Route, events: ChannelEvents,
    mode: DiscoveryMode | undefined, attempt: Attempt): Channel {
    if (!route.relayRoute || route.turn) return transport.open(route, events, mode);
    const { relayRoute, ...direct } = route;

    const controller = new AbortController();
    const { signal } = controller;
    let active: Channel | undefined;
    let leaving = Promise.resolve();
    let matched = false, connected = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function leave() {
        const previous = active;
        active = undefined; // Ignore the retiring channel's close and any late callbacks.
        if (previous) leaving = previous.close();
        return leaving;
    }

    function stop(error?: unknown) {
        if (signal.aborted) return leaving;
        clearTimeout(timer);
        controller.abort();
        const done = leave();
        events.closed(error);
        return done;
    }

    function fail(error: unknown) {
        // The session receives the original failure even if room teardown fails.
        void stop(error).catch(() => {});
    }

    async function fallback() {
        if (!active || signal.aborted || connected || !matched) return;
        clearTimeout(timer);
        timer = setTimeout(() => fail(new ChannelInterrupted('relay timeout')), relayMs);
        try {
            attempt.current();
            attempt.relaying?.();
            if (signal.aborted) return;
            const [, next] = await Promise.all([leave(), relayRoute(signal)]);
            if (signal.aborted) return;
            attempt.current();
            attempt.select(next);
            open(next, true);
        } catch (error) {
            fail(error);
        }
    }

    function open(address: Route, relayed: boolean) {
        const current = () => active === channel && !signal.aborted;
        const channel: Channel = transport.open(address, {
            liveCatalog: events.liveCatalog,
            deviceNames: events.deviceNames,
            negotiating() {
                if (!current() || relayed || matched || connected) return;
                matched = true;
                timer = setTimeout(fallback, directMs);
                events.negotiating?.();
            },
            unreachable(reason) {
                if (!current() || connected) return;
                if (relayed) fail(new ChannelInterrupted('relay unavailable'));
                else if (reason === 'peer' && matched) void fallback();
                else events.unreachable?.(reason);
            },
            async connected(local, remote) {
                if (!current()) return;
                connected = true;
                clearTimeout(timer);
                await events.connected(local, remote);
            },
            async message(frame, bytes) {
                if (current()) await events.message(frame, bytes);
            },
            closed(error) {
                if (!current()) return;
                active = undefined;
                fail(error);
            }
        }, mode);
        active = channel;
    }

    async function ping() {
        const channel = active;
        if (!connected || !channel?.ping) throw new ChannelInterrupted('channel unavailable');
        const elapsed = await channel.ping();
        if (active !== channel) throw new ChannelInterrupted('channel unavailable');
        return elapsed;
    }
    open(direct, false);
    return {
        get liveCatalog() { return connected && active?.liveCatalog === true; },
        get deviceNames() { return connected && active?.deviceNames === true; },
        get ping() { return active?.ping && ping; },
        async send(frame, bytes, beforeDispatch) {
            if (!active || !connected) throw new ChannelInterrupted('channel unavailable');
            await active.send(frame, bytes, beforeDispatch);
        },
        close: stop
    };
}
