// Only KDBX test fixtures load the editor. The ordinary CLI and the
// lightweight text-only volume trial have no dependency on the file editor.
import assert from 'node:assert/strict';
import { Credentials, CryptoEngine, Kdbx, ProtectedValue } from '../../../core/db/lib';
import { argon2 } from '../../../core/db/test/test-support/argon2';
import { runVolumeTrial } from './volume-restore.ts';

CryptoEngine.setArgon2Impl(argon2);
const credentials = () => new Credentials(ProtectedValue.fromString('disposable fixture'));

export const kdbx = {
    async save(title, parent) {
        const db = parent
            ? await Kdbx.load(parent, credentials())
            : Kdbx.create(credentials(), 'Volume trial');
        db.header.versionMinor = 1;
        const group = db.getDefaultGroup();
        const entry = parent ? group.entries[0] : db.createEntry(group);
        if (parent) entry.pushHistory();
        entry.fields.set('Title', title);
        entry.times.update();
        return db.save();
    },
    async inspect(bytes) {
        const db = await Kdbx.load(bytes, credentials());
        assert.equal(db.header.versionMajor, 4);
        assert.equal(db.header.versionMinor, 1);
        const { entries } = db.getDefaultGroup();
        assert.equal(entries.length, 1);
        const [entry] = entries;
        return {
            id: entry.uuid.id,
            title: entry.fields.get('Title'),
            history: entry.history.map(item => item.fields.get('Title'))
        };
    }
};

if (import.meta.main) await runVolumeTrial(kdbx);
