export {
    initStore, openStore, checkStore, recoverStore, rebuildStore, storeStatus, storeHistory, storeVaultHistory,
    storeVaultIds, storeRevisionIndex,
    planHistoryRepair, repairVaultHistory, planVaultCompletion, completeVaultHistory, watchStore, exportRevision,
    type StoreStatus, type HeadlessStore, type IntegrityReport
} from './store';
export { StorageError, type StorageErrorCode } from './errors';
export type { StoreLocation } from './files';
export type { HistoryReport, VaultHistory, CompletedHistory, HistoryRepairPlan, RevisionIndex } from './history';
