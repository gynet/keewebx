import { useId, useLayoutEffect, useState } from 'preact/hooks';
import './conflict-choices.css';

export type ConflictSide = 'local' | 'remote';

interface Candidate {
    label: string;
    timestamp?: string;
    // Resolve text only while visible. Undefined means removed, not empty.
    read(): string | undefined;
}

interface Comparison {
    title: string;
    field: string;
    sensitive: boolean;
    original?: Candidate;
    local: Candidate;
    remote: Candidate;
}

interface Props {
    items: readonly Comparison[];
    choices: Readonly<Partial<Record<number, ConflictSide>>>;
    select(index: number, side: ConflictSide): void;
    disabled: boolean;
    labels: {
        show: string;
        hide: string;
        empty: string;
        removed: string;
        progress(chosen: number, total: number): string;
    };
}

function value(candidate: Candidate, visible: boolean, labels: Props['labels']) {
    if (!visible) return '••••••••';
    const text = candidate.read();
    if (text === undefined) return <em>{labels.removed}</em>;
    if (text === '') return <em>{labels.empty}</em>;
    return <bdi>{text}</bdi>;
}

// Keep choices controlled by the review session. The control has no access to
// a vault, an unlock key, a storage provider or the commit operation.
export function ConflictChoices({ items, choices, select, disabled, labels }: Props) {
    const group = useId();
    const [revealed, setRevealed] = useState<number>();
    useLayoutEffect(() => {
        const conceal = () => setRevealed(undefined);
        window.addEventListener('blur', conceal);
        document.addEventListener('visibilitychange', conceal);
        return () => {
            window.removeEventListener('blur', conceal);
            document.removeEventListener('visibilitychange', conceal);
        };
    }, []);
    const chosen = items.filter((_, i) => !!choices[i]).length;
    return <div class="conflict-choices">
        <p role="status">{labels.progress(chosen, items.length)}</p>
        {items.map((item, i) => {
            const visible = !item.sensitive || (!disabled && i === revealed);
            return <fieldset key={i} disabled={disabled}>
                <legend><bdi>{item.title}</bdi> · <bdi>{item.field}</bdi></legend>
                <div class="conflict-choices__reference">
                    {item.original && <div>{item.original.label} · {value(item.original, visible, labels)}</div>}
                    {item.sensitive && <button type="button" class="link" aria-pressed={visible}
                        onClick={() => setRevealed(visible ? undefined : i)}>{visible ? labels.hide : labels.show}</button>}
                </div>
                <div class="conflict-choices__options">
                    {(['local', 'remote'] as const).map(side => {
                        const candidate = item[side];
                        return <label key={side} class={choices[i] === side ? 'is-selected' : ''}>
                            <input type="radio" name={group + '-' + i} checked={choices[i] === side}
                                onChange={() => select(i, side)} />
                            <strong><bdi>{candidate.label}</bdi></strong>
                            {candidate.timestamp && <small>{candidate.timestamp}</small>}
                            <span>{value(candidate, visible, labels)}</span>
                        </label>;
                    })}
                </div>
            </fieldset>;
        })}
    </div>;
}
