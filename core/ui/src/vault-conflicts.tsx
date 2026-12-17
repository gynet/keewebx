import { vaultDisplayName } from './vault-location';
import { useEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { FieldConflict } from 'comp/app/vault-merge';
import { getSessionAccess } from 'comp/app/session-access';
import { t } from './i18n';
import { ConflictChoices, type ConflictSide } from 'ui-kit/conflict-choices';
import { PromptDialog } from './prompt-dialog';
import './vault-conflicts.css';

type ReviewPlan = { head: string; conflicts: FieldConflict[] } | { keepLocal(): Promise<void> };

export interface VaultConflict {
    id: string;
    file: FileModel;
    device: string;
    ready(): boolean;
    load(): Promise<ReviewPlan>;
    resolve(head: string, choices: ConflictSide[]): Promise<void>;
    backup(): void;
    pause(): Promise<void>;
}

function comparison(conflict: FieldConflict, device: string) {
    const read = (value: FieldConflict['local']) => () => typeof value === 'string' ? value : value?.getText();
    const { local, remote, original, field } = conflict;
    return {
        title: conflict.title || t('Untitled'),
        field,
        sensitive: field !== 'Title' || [local, remote, original].some(value => typeof value === 'object'),
        original: { label: t('Original'), read: read(original ?? t('Not set')) },
        local: { label: t('This device'), timestamp: new Date(conflict.localTime).toLocaleString(), read: read(local) },
        remote: { label: device, timestamp: new Date(conflict.remoteTime).toLocaleString(), read: read(remote) }
    };
}

function Review({ model, issue, close }: {
    model: AppModel; issue: VaultConflict; close(): void;
}) {
    const { file, device } = issue;
    const [plan, setPlan] = useState<ReviewPlan>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);
    const [choices, setChoices] = useState<Record<number, ConflictSide>>({});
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
        if (!plan || busy || error || !issue.ready()) return;
        if ('keepLocal' in plan) {
            if (window.confirm(t('Replace the other device’s copy with this version on the next sync? Changes from the other copy won’t be merged.')) && issue.ready()) {
                run(plan.keepLocal());
            }
            return;
        }
        if (plan.conflicts.every((_, i) => choices[i])) {
            run(issue.resolve(plan.head, plan.conflicts.map((_, i) => choices[i])));
        }
    }
    const noHistory = plan && 'keepLocal' in plan;
    return <PromptDialog title={t('Review changes in {}', vaultDisplayName(model, file))} icon="sync-alt" cancel={close}
        confirm={error ? undefined : apply} confirmLabel={noHistory ? t('Keep this device’s version') : t('Save and sync')}
        disabled={!plan || busy || (!noHistory && plan.conflicts.some((_, i) => !choices[i]))}>
        {error || noHistory ? <>
            {error ? <p role="alert">{t('These changes could not be merged safely. Both encrypted copies are preserved.')}</p> : <>
                <p>{t('The two copies differ and have no shared sync history, so they can’t be merged automatically.')}</p>
                <p>{t('If you keep this device’s version, the other copy will be saved as an encrypted backup.')}</p>
                <p>{t('To keep the other version, review the changes on that device.')}</p>
            </>}
            <div class="vault-conflicts__row">
                <button type="button" class="pill" disabled={busy} onClick={issue.backup}>{t('Download encrypted copy from {}', device)}</button>
                <button type="button" class="pill" disabled={busy} onClick={() => run(issue.pause())}>{t('Pause sync with {}', device)}</button>
            </div>
        </> :
            !plan ? <p>{t('Checking changes…')}</p> : <>
                <p>{t('Choose which value to keep. All other changes merge automatically.')}</p>
                <ConflictChoices items={plan.conflicts.map(field => comparison(field, device))}
                    choices={choices} select={(i, side) => setChoices(previous => ({ ...previous, [i]: side }))}
                    disabled={busy}
                    labels={{
                        show: t('Show values'), hide: t('Hide values'), empty: t('Empty value'), removed: t('Removed'),
                        progress: (chosen, total) => t('{} of {} selected', String(chosen), String(total))
                    }} />
            </>}
    </PromptDialog>;
}

export function VaultConflicts({ model, issues }: { model: AppModel; issues: VaultConflict[] }) {
    const [open, setOpen] = useState('');
    const current = issues.find(issue => issue.id === open);
    if (!issues.length) return null;
    return <section class="vault-conflicts">
        {issues.map(issue => <div class="vault-conflicts__row" key={issue.id}>
            <strong role="status">{t('{} has conflicting changes', vaultDisplayName(model, issue.file))} · {issue.device}</strong>
            {issue.ready() ? <button class="link" type="button" onClick={() => setOpen(issue.id)}>{t('Review changes')}</button> :
                <span>{t('Finish editing to review changes.')}</span>}
        </div>)}
        {current?.ready() && <Review key={open} model={model} issue={current} close={() => setOpen('')} />}
    </section>;
}
