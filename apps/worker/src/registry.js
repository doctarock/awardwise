/**
 * Job handler, event subscription and periodic task registry.
 *
 * Each domain module that needs background work provides
 *   { jobHandlers: { 'domain.job_name': async ({ job, pool, log, signal }) => result },
 *     subscriptions: { 'domain.event_name': ['domain.job_name', ...] },
 *     jobQueues: { 'domain.job_name': 'queue' }   (optional; default 'default')
 *     periodicTasks: [{ name, intervalMs, run: async ({ pool, log }) => void }] }
 * and is added in defaultModules below. Handlers must be idempotent.
 */
import { createSubscriptions } from '#platform/outbox.js';
import { createIngestModule } from '#ingest/module.js';
import { createNotifyModule } from '#notify/module.js';
import { createInvestigationsModule } from '#investigations/module.js';
import { createComplianceModule } from '#compliance/module.js';
import { createPersonalModule } from '#personal/module.js';
import { createPayrollModule } from '#payroll/module.js';
import { createRetentionModule } from '#platform/retention.js';

/** Platform-level handlers. `platform.noop` exists for smoke tests and operational checks. */
const platformModule = {
  jobHandlers: {
    'platform.noop': async ({ job }) => ({ ok: true, jobId: job.id }),
  },
  subscriptions: {},
};

/**
 * @param {{ config?: object, storage?: object, version?: string, mailer?: object }} deps
 *   Modules that need configuration or storage are included only when given them.
 */
export function defaultModules(deps = {}) {
  const modules = [platformModule, createRetentionModule()];
  if (deps.config && deps.storage) modules.push(createIngestModule(deps));
  if (deps.storage) modules.push(createPersonalModule(deps));
  if (deps.config) modules.push(createNotifyModule(deps));
  if (deps.config) modules.push(createInvestigationsModule(deps));
  if (deps.config) modules.push(createComplianceModule(deps));
  if (deps.config) modules.push(createPayrollModule(deps));
  return modules;
}

export function buildRegistry(modules = defaultModules()) {
  const handlers = {};
  const subscriptions = createSubscriptions();
  const periodicTasks = [];
  for (const mod of modules) {
    for (const [type, fn] of Object.entries(mod.jobHandlers ?? {})) {
      if (handlers[type]) throw new Error(`Duplicate job handler: ${type}`);
      handlers[type] = fn;
    }
    for (const [jobType, queue] of Object.entries(mod.jobQueues ?? {})) subscriptions.setQueue(jobType, queue);
    for (const [eventType, jobTypes] of Object.entries(mod.subscriptions ?? {})) {
      for (const jobType of jobTypes) subscriptions.subscribe(eventType, jobType);
    }
    for (const task of mod.periodicTasks ?? []) {
      if (periodicTasks.some((t) => t.name === task.name)) throw new Error(`Duplicate periodic task: ${task.name}`);
      periodicTasks.push(task);
    }
  }
  return { handlers, subscriptions, periodicTasks };
}
