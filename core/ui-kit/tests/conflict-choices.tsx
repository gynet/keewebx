import { render } from 'preact';
import { useState } from 'preact/hooks';
import { ConflictChoices, type ConflictSide } from '../src/conflict-choices';

function Fixture() {
    const [choices, setChoices] = useState<Record<number, ConflictSide>>({});
    const items = ['first', 'second', 'first'].map((entryId, index) => ({
        entryId, title: 'Same title', field: 'Field ' + index, sensitive: false,
        local: { label: 'Local', read: () => index ? '' : 'a'.repeat(2048) },
        remote: { label: 'Other', read: () => undefined }
    }));
    return <>
        <ConflictChoices items={items} choices={choices} disabled={false}
            select={(i, side) => setChoices(previous => ({ ...previous, [i]: side }))}
            labels={{
                show: 'Show', hide: 'Hide', empty: 'Empty', removed: 'Removed',
                progress: (chosen, total) => String(total - chosen)
            }} />
        <output>{items.map((_, i) => choices[i] ?? '-').join(',')}</output>
    </>;
}

render(<Fixture />, document.body);
