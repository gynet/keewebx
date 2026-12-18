interface Subscribers {
    count: number;
    channel?: BroadcastChannel;
}

// Send only invalidations. Readers reload the committed data from IndexedDB.
const local = new EventTarget();
const subscribers = new Map<string, Subscribers>();

function channelName(db: IDBDatabase, fileId: string) {
    // Keep the channel shared with tabs running the earlier version.
    return JSON.stringify(['keewebx-queue-change', db.name, fileId]);
}

function dispatch(name: string, change: unknown) {
    local.dispatchEvent(new CustomEvent(name, { detail: change }));
}

// A channel never receives its own messages. Sharing it lets every watcher
// use the same local event path, even if a previous attempt to open it failed.
function openChannel(name: string, group?: Subscribers) {
    if (group?.channel) return group.channel;
    let channel: BroadcastChannel;
    try { channel = new BroadcastChannel(name); }
    catch { return; }
    if (group) {
        group.channel = channel;
        channel.onmessage = event => dispatch(name, event.data);
    }
    return channel;
}

// A file writer can register a general update before a later request in
// the transaction supplies a more specific reason. Publish each topic once.
const pending = new WeakMap<IDBTransaction, Map<string, Map<string, string>>>();

export function notifyFileCommit(store: IDBObjectStore, fileId: string, change: string, topic = change) {
    const tx = store.transaction;
    const name = channelName(tx.db, fileId);
    let files = pending.get(tx);
    if (!files) {
        files = new Map();
        pending.set(tx, files);
    }
    const existing = files.get(name);
    if (existing) {
        // A general notice cannot downgrade an already registered reason.
        if (change !== topic || !existing.has(topic)) existing.set(topic, change);
        return;
    }
    const changes = new Map([[topic, change]]);
    files.set(name, changes);
    tx.addEventListener('complete', () => {
        const group = subscribers.get(name);
        const channel = openChannel(name, group);
        try {
            for (const kind of changes.values()) {
                try { channel?.postMessage(kind); }
                catch { /* Other pages refresh on resume. Local listeners still need this commit. */ }
            }
        } finally {
            if (!group) channel?.close();
        }
        // A local callback may unsubscribe the last listener and close
        // the shared channel. Finish all cross-page messages first.
        for (const kind of changes.values()) dispatch(name, kind);
    }, { once: true });
}

export function watchFileChanges(db: IDBDatabase, fileId: string, refresh: () => void, accepts: (kind: unknown) => boolean) {
    const name = channelName(db, fileId);
    const group: Subscribers = subscribers.get(name) ?? { count: 0 };
    if (!group.count) subscribers.set(name, group);
    group.count++;
    const channel = openChannel(name, group);
    const localChange = (event: Event) => {
        if (event instanceof CustomEvent && accepts(event.detail)) refresh();
    };
    local.addEventListener(name, localChange);
    // Also recover missed events after suspension or on browsers without channels.
    const resume = () => { if (!document.hidden) refresh(); };
    if (!channel) window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    let stopped = false;
    return () => {
        if (stopped) return;
        stopped = true;
        local.removeEventListener(name, localChange);
        window.removeEventListener('focus', resume);
        document.removeEventListener('visibilitychange', resume);
        window.removeEventListener('pageshow', resume);
        if (--group.count === 0) {
            group.channel?.close();
            subscribers.delete(name);
        }
    };
}
