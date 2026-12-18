import { render } from 'preact';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { VaultConflicts, type VaultConflict } from '../src/vault-conflicts';

const file = { name: 'Example', editSeq: 1, db: {} } as FileModel;
const model = { files: [file] } as unknown as AppModel;
let ready = true;
let finish: (() => void) | undefined;
const resolved: string[] = [];

function branch(id: string): VaultConflict {
    return {
        id, file, device: id,
        ready: () => ready,
        async load() {
            return {
                head: 'local-' + file.editSeq,
                conflicts: [{
                    entryId: 'entry', title: 'Example entry', field: 'Title',
                    local: 'Here', remote: id, localTime: 1000, remoteTime: 2000
                }]
            };
        },
        async resolve(head, choices) {
            resolved.push([id, head, ...choices].join('/'));
            await new Promise<void>(resolve => { finish = resolve; });
        },
        backup() { throw Error('unexpected backup'); },
        async pause() { throw Error('unexpected pause'); }
    };
}

function show(ids: string[]) {
    render(<VaultConflicts model={model} issues={ids.map(branch)} />, document.body);
}

export const review = {
    show, resolved,
    edit() { file.editSeq++; },
    replace() { file.db = {} as FileModel['db']; },
    setReady(value: boolean) { ready = value; },
    finish() { finish?.(); }
};
Object.assign(window, { review });
show(['First', 'Second']);
