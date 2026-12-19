export {
    initStore, openStore, checkStore, recoverStore, rebuildStore, storeStatus, storeHistory, storeVaultHistory,
    storeVaultIds, storeRevisionIndex, storeReceipt,
    planHistoryRepair, repairVaultHistory, planVaultCompletion, completeVaultHistory, watchStore, exportRevision,
    type StoreStatus, type HeadlessStore, type IntegrityReport
} from './store';
export { StorageError, type StorageErrorCode } from './errors';
export { backupStore } from './backup';
export { followVaultHistory, type FollowUpdate } from './follow';
export { receiveHeadlessRevisions, runHeadlessReceiver } from './receiver';
export type { StoreLocation } from './files';
export type { StorageReceipt } from './receipts';
export type { HistoryReport, VaultHistory, CompletedHistory, HistoryRepairPlan, RevisionIndex } from './history';
