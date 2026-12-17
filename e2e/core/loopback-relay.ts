import type { BrowserContext, WebSocketRoute } from '@playwright/test';

// Only discovery is simulated. Both isolated browser profiles use real WebRTC,
// Web Crypto, IndexedDB, and the production transport.
export function relay(drop?: (content: string) => boolean) {
    const clients = new Map<WebSocketRoute, Map<string, { kinds: number[]; '#x': string[] }>>();
    const addresses = new Set<string>();
    const install = (context: BrowserContext) => context.routeWebSocket('**/*', socket => {
        addresses.add(socket.url());
        const filters = new Map();
        clients.set(socket, filters);
        socket.onClose(() => { clients.delete(socket); });
        socket.onMessage(raw => {
            const [type, id, filter] = JSON.parse(String(raw));
            if (type === 'REQ') {
                filters.set(id, filter);
                socket.send(JSON.stringify(['EOSE', id]));
            } else if (type === 'CLOSE') filters.delete(id);
            else if (type === 'EVENT') {
                socket.send(JSON.stringify(['OK', id.id, true, '']));
                if (drop?.(id.content)) return;
                for (const [subscriber, queries] of clients) for (const [sub, query] of queries) {
                    if (query.kinds.includes(id.kind) && query['#x'].includes(id.tags[0][1])) {
                        subscriber.send(JSON.stringify(['EVENT', sub, id]));
                    }
                }
            }
        });
    });
    return { install, clients, addresses };
}
