import { vaultDisplayName } from './vault-location';
import { useEffect, useLayoutEffect, useState } from 'preact/hooks';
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
        entryId: conflict.entryId,
        title: conflict.title || t('Untitled'),
        field: conflict.line === undefined ? field : t('Notes · line {}', String(conflict.line)),
        sensitive: field !== 'Title' || [local, remote, original].some(value => typeof value === 'object'),
        original: { label: t('Original'), read: read(original ?? t('Not set')) },
        local: { label: t('This device'), timestamp: new Date(conflict.localTime).toLocaleString(), read: read(local) },
        remote: { label: device, timestamp: new Date(conflict.remoteTime).toLocaleString(), read: read(remote) }
    };
}

export function VaultConflictChoices({ conflicts, device, choices, select, disabled }: {
    conflicts: FieldConflict[];
    device: string;
    choices: Record<number, ConflictSide>;
    select(index: number, side: ConflictSide): void;
    disabled: boolean;
}) {
    return <ConflictChoices items={conflicts.map(field => comparison(field, device))}
        choices={choices} select={select} disabled={disabled}
        labels={{
            show: t('Show values'), hide: t('Hide values'), empty: t('Empty value'), removed: t('Removed'),
            progress: (chosen, total) => [
                t('{} of {} selected', String(chosen), String(total)),
                t('{} remaining', String(total - chosen))
            ].join(' · ')
        }} />;
}

interface OpenReview {
    id: string;
    current(candidate: VaultConflict): boolean;
}

function openReview(issue: VaultConflict): OpenReview {
    const { id, file } = issue;
    const { db, editSeq } = file;
    return {
        id,
        current: candidate => candidate.id === id && candidate.file === file &&
            file.db === db && file.editSeq === editSeq && candidate.ready()
    };
}

function Review({ model, issue, review, close }: {
    model: AppModel; issue: VaultConflict; review: OpenReview; close(): void;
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
            if (!active) return;
            if (review.current(issue)) setPlan(result);
            else close();
        }).catch(() => { if (active) setError(true); });
        return () => { active = false; cancel(); };
    }, [review]);
    function run(task: Promise<void>) {
        setBusy(true);
        void task.then(close).catch(() => { setBusy(false); setError(true); });
    }
    function apply() {
        if (!plan || busy || error) return;
        if (!review.current(issue)) return close();
        if ('keepLocal' in plan) {
            if (window.confirm(t('Replace the other device’s copy with this version on the next sync? Changes from the other copy won’t be merged.')) && review.current(issue)) {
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
                <VaultConflictChoices conflicts={plan.conflicts} device={device} choices={choices} disabled={busy}
                    select={(i, side) => setChoices(previous => ({ ...previous, [i]: side }))} />
            </>}
    </PromptDialog>;
}

export function VaultConflicts({ model, issues }: { model: AppModel; issues: VaultConflict[] }) {
    const [open, setOpen] = useState<OpenReview>();
    const current = open && issues.find(open.current);
    // Completion of a previous save must not dismiss a different review.
    const close = () => setOpen(active => active === open ? undefined : active);
    useLayoutEffect(() => {
        if (open && !current) close();
    }, [open, current]);
    if (!issues.length) return null;
    return <section class="vault-conflicts">
        {issues.map(issue => <div class="vault-conflicts__row" key={issue.id}>
            <strong role="status">{t('{} has conflicting changes', vaultDisplayName(model, issue.file))} · {issue.device}</strong>
            {issue.ready() ? <button class="link" type="button" onClick={() => setOpen(openReview(issue))}>{t('Review changes')}</button> :
                <span>{t('Finish editing to review changes.')}</span>}
        </div>)}
        {open && current && <Review key={open.id} model={model} issue={current} review={open} close={close} />}
    </section>;
}
