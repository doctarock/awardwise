# ADR-0002: PostgreSQL-backed job queue and transactional outbox

**Status:** Accepted (Milestone 001)

## Context
Ingestion, scheduled assessments, payroll synchronisation and notifications need reliable background processing. Events must not be lost, or emitted for changes that rolled back.

## Decision
* `platform.jobs` is the queue. Workers claim with `FOR UPDATE SKIP LOCKED`, take a time-bounded lock, retry with exponential backoff and jitter, and mark jobs `dead` after `max_attempts`. `PermanentJobError` skips retries. Expired locks are recovered.
* Enqueue accepts an idempotency key, unique per `job_type` for all time; re-enqueueing returns the existing job.
* `platform.outbox_events` records domain events in the same transaction as the state change. In one transaction the dispatcher locks undispatched events, enqueues one job per subscriber with idempotency key `outbox:<event_id>`, and marks the events dispatched.

## Consequences
* No Redis/RabbitMQ to operate. Throughput is ample for expected load; revisit if measurements say otherwise.
* Execution is at-least-once: **every handler must be idempotent.**
* Dead jobs need an operator view (admin console, Milestone 003+).
* Completed jobs accumulate; a retention job will prune old `succeeded` rows (Milestone 015). Because pruning removes idempotency keys, ingestion also deduplicates on content hash. *(Done in [ADR-0033](0033-retention-limits.md): finished jobs and delivered events after 30 days.)*
