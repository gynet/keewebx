// Firefox cannot adopt a Promise returned by a Violentmonkey content-script
// callback into the page's Web Locks implementation. Run only the lock in a
// dedicated worker. Storage, keys and authorization decisions stay in the script.
const lockWorker = `
    self.onmessage = ({ data: name }) => {
        self.onmessage = null;
        navigator.locks.request(name, { mode: 'exclusive' }, () =>
            new Promise(release => {
                self.onmessage = () => release();
                self.postMessage('held');
            })
        ).then(() => self.close(), () => self.postMessage('failed'));
    };
`;

export async function withWorkerLock(name: string, operation: () => Promise<void>): Promise<void> {
    const url = URL.createObjectURL(new Blob([lockWorker], { type: 'text/javascript' }));
    let worker: Worker | undefined;
    try {
        const lock = new Worker(url);
        worker = lock;
        await new Promise<void>((resolve, reject) => {
            const failed = () => reject(new Error('The selection lock is unavailable.'));
            lock.onerror = lock.onmessageerror = failed;
            lock.onmessage = event => event.data === 'held' ? resolve() : failed();
            lock.postMessage(name);
        });
        try {
            await operation();
        } finally {
            lock.postMessage('release');
            worker = undefined;
        }
    } finally {
        worker?.terminate();
        URL.revokeObjectURL(url);
    }
}
