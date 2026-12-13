import { vaultDisplayName } from './vault-location';
import { useEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { FieldConflict } from 'comp/app/vault-merge';
import { getSessionAccess } from 'comp/app/session-access';
import { t } from './i18n';
import { PromptDialog } from './prompt-dialog';
import './vault-conflicts.css';

type Choice = 'local' | 'remote';

export interface VaultConflict {
    id: string;
    file: FileModel;
    device: string;
    ready(): boolean;
    load(): Promise<{ head: string; conflicts: FieldConflict[] }>;
    resolve(head: string, choices: Choice[]): Promise<void>;
    backup(): void;
    pause(): Promise<void>;
}

function Review({ model, issue, close }: {
    model: AppModel; issue: VaultConflict; close(): void;
}) {
    const { file, device } = issue;
    const [plan, setPlan] = useState<{ head: string; conflicts: FieldConflict[] }>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);
    const [choices, setChoices] = useState<Record<number, Choice>>({});
    const [show, setShow] = useState<Record<number, boolean>>({});
    useEffect(() => {
        let active = true;
        const cancel = getSessionAccess(model).subscribeInvalidation(close);
        void issue.load().then(result => {
            if (active && issue.ready()) setPlan(result);
        }).catch(() => { if (active) setError(true); });
        return () => { active = false; cancel(); };
    }, [issue.id]);
    function run(task: Promise<void>) {
        setBusy(true);
        void task.then(close).catch(() => { setBusy(false); setError(true); });
    }
    function apply() {
        if (!plan || busy) return;
        run(issue.resolve(plan.head, plan.conflicts.map((_, i) => choices[i])));
    }
    return <PromptDialog title={t('Review changes in {}', vaultDisplayName(model, file))} icon="sync-alt" cancel={close}
        confirm={error ? undefined : apply} confirmLabel={t('Save and sync')}
        disabled={!plan || busy || plan.conflicts.some((_, i) => !choices[i])}>
        {error ? <>
            <p role="alert">{t('These changes could not be merged safely. Both encrypted copies are preserved.')}</p>
            <div class="vault-conflicts__row">
                <button type="button" class="pill" disabled={busy} onClick={issue.backup}>{t('Download encrypted copy from {}', device)}</button>
                <button type="button" class="pill" disabled={busy} onClick={() => run(issue.pause())}>{t('Pause sync with {}', device)}</button>
            </div>
        </> :
            !plan ? <p>{t('Checking changes…')}</p> : <>
                <p>{t('Choose which value to keep. All other changes merge automatically.')}</p>
                {plan.conflicts.map((c, i) => <fieldset key={i} class="vault-conflict">
                    <legend>{c.title || t('Untitled')} · {c.field}</legend>
                    {(['local', 'remote'] as const).map(side => {
                        const value = c[side];
                        const stamp = side === 'local' ? c.localTime : c.remoteTime;
                        return <label class="cardlist__row" key={side}>
                            <input type="radio" name={'conflict' + i} checked={choices[i] === side}
                                onChange={() => setChoices({ ...choices, [i]: side })} />
                            <span>
                                <strong>{side === 'local' ? t('This device') : device}</strong>
                                <small class="muted">{new Date(stamp).toLocaleString()}</small>
                                <span>{value === undefined ? t('Removed') :
                                    (c.field !== 'Title' || typeof value !== 'string') && !show[i] ? '••••••••' :
                                    typeof value === 'string' ? value : value.getText()}</span>
                            </span>
                        </label>;
                    })}
                    {(c.field !== 'Title' || typeof c.local === 'object' || typeof c.remote === 'object') && <button type="button" class="link"
                        onClick={() => setShow({ ...show, [i]: !show[i] })}>{t(show[i] ? 'Hide values' : 'Show values')}</button>}
                </fieldset>)}
            </>}
    </PromptDialog>;
}

export function VaultConflicts({ model, issues }: { model: AppModel; issues: VaultConflict[] }) {
    const [open, setOpen] = useState('');
    const current = issues.find(issue => issue.id === open);
    if (!issues.length) return null;
    return <section class="vault-conflicts" role="status">
        {issues.map(issue => <div class="vault-conflicts__row" key={issue.id}>
            <strong>{t('{} has conflicting changes', vaultDisplayName(model, issue.file))} · {issue.device}</strong>
            {issue.ready() ? <button class="link" type="button" onClick={() => setOpen(issue.id)}>{t('Review changes')}</button> :
                <span>{t('Finish editing to review changes.')}</span>}
        </div>)}
        {current?.ready() && <Review key={open} model={model} issue={current} close={() => setOpen('')} />}
    </section>;
}
