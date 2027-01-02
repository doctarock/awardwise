/**
 * Worker module for payroll provider syncs (ADR-0037).
 */
import { dataKeys } from '#platform/encryption.js';
import { loadPermissionCatalog } from '#organisations/permissions.js';
import { createProviderSyncHandler, PROVIDER_SYNC_JOB } from './provider-sync.js';

/** @param {{ config: object, fetchImpl?: typeof fetch }} deps */
export function createPayrollModule({ config, fetchImpl }) {
  let catalog = null;
  const catalogFor = async (pool) => (catalog ??= await loadPermissionCatalog(pool));
  return {
    jobHandlers: { [PROVIDER_SYNC_JOB]: createProviderSyncHandler({ config, keys: dataKeys(config), catalogFor, fetchImpl }) },
    jobQueues: { [PROVIDER_SYNC_JOB]: 'default' },
    subscriptions: {},
  };
}
