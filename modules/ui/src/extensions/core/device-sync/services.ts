import { type Network, validateNetwork } from 'comp/device-sync/transport';

export function defaultNetwork(): Network {
    return {
        relays: ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net'],
        stun: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478']
    };
}

export function readPreferences(read: () => string | null) {
    try {
        const raw = JSON.parse(read() || 'null');
        if (raw) return { enabled: raw.enabled === true, network: validateNetwork(raw.network) };
    } catch { /* Missing or corrupt preferences never authorize a connection. */ }
    return { enabled: false, network: defaultNetwork() };
}

export function serviceFields(network: Network) {
    return { relays: network.relays.join('\n'), stun: network.stun.join('\n') };
}

export function parseServices(fields: ReturnType<typeof serviceFields>): Network {
    const list = (value: string) => value.split(/\s+/).filter(Boolean);
    return validateNetwork({ relays: list(fields.relays), stun: list(fields.stun) });
}
