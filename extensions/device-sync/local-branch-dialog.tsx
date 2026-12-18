import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from 'app/i18n';
import { PromptDialog } from 'app/prompt-dialog';
import { VaultConflictChoices } from 'app/vault-conflicts';
import { vaultDisplayName } from 'app/vault-location';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { ConflictSide } from 'ui-kit/conflict-choices';
import type { BranchReview } from './revisions/branch-review';
import { reviewLocalBranches } from './review-local-branches';

type Plan = Awaited<ReturnType<typeof reviewLocalBranches>>;

function confirmLabel(kind: BranchReview['kind']) {
    switch (kind) {
        case 'merge': return t('Save merged version');
        case 'advance': return t('Use this version');
        case 'compare': return t('Use both for the next edit');
    }
}

export function LocalBranchDialog({ model, file, review, close }: {
    model: AppModel; file: FileModel; review: BranchReview; close(): void;
}) {
    const [plan, setPlan] = useState<Plan>();
    const [choices, setChoices] = useState<Record<number, ConflictSide>>({});
    const [phase, setPhase] = useState<'preview' | 'waiting' | 'committing' | 'error'>('preview');
    const [controller] = useState(() => new AbortController());
    const submitted = useRef(false);
    const error = phase === 'error';
    const saving = phase === 'waiting' || phase === 'committing';
    const { signal } = controller;
    function cancel() {
        controller.abort();
        close();
    }
    useEffect(() => {
        const stop = getSessionAccess(model).subscribeInvalidation(cancel);
        void reviewLocalBranches(model, file, review, signal, () => setPhase('committing')).then(result => {
            if (!signal.aborted) setPlan(result);
        }).catch(() => { if (!signal.aborted) setPhase('error'); });
        return () => { controller.abort(); stop(); };
    }, [model, file, review, controller]);

    const merge = plan?.kind === 'merge';
    const different = plan && !plan.save;
    const ready = plan && plan.conflicts.every((_, index) => choices[index]);
    function save() {
        if (!plan?.save || !ready || submitted.current || error) return;
        submitted.current = true;
        setPhase('waiting');
        void plan.save(plan.conflicts.map((_, index) => choices[index])).then(() => {
            if (!signal.aborted) close();
        }).catch(() => {
            if (!signal.aborted) setPhase('error');
        });
    }
    return <PromptDialog title={t('Review changes in {}', vaultDisplayName(model, file))} icon="sync-alt"
        cancel={cancel} cancelDisabled={phase === 'committing'} confirm={error || different ? undefined : save}
        confirmLabel={saving ? t('Saving…') : confirmLabel(plan?.kind ?? review.kind)}
        disabled={saving || !ready}>
        {error ? <p role="alert">{t('Could not apply the reviewed version. Reopen local history and check the saved copies.')}</p> :
            !plan ? <p>{t('Checking changes…')}</p> :
            plan.kind === 'compare' ? <p>{different ?
                t('These merge results differ. Both copies are kept for manual review.') :
                t('These merge results match. Include both in the next edit without saving another copy now?')}</p> : <>
                {plan.conflicts.length ? <>
                    <p>{t('Choose which value to keep. All other changes merge automatically.')}</p>
                    <VaultConflictChoices conflicts={plan.conflicts} device={t('Branch {}', review.target.slice(0, 12))}
                        choices={choices} disabled={saving}
                        select={(i, side) => setChoices(previous => ({ ...previous, [i]: side }))} />
                </> : <p>{merge ? t('Both branches can be merged without choosing individual fields.') :
                    t('Use branch {} in this browser? All saved versions stay in local history.', review.target.slice(0, 12))}</p>}
                {merge && <p>{plan.queued ?
                    t('Both branches will be kept. The merged version will be queued for the selected storage destinations.') :
                    t('Both branches will be kept in local history.')}</p>}
            </>}
    </PromptDialog>;
}
