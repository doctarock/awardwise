/**
 * Transactional outbox.
 *
 * Domain code records an event in platform.outbox_events *in the same
 * transaction* as the state change it describes, so an event exists if and
 * only if the change committed. The worker's dispatcher then fans each event
 * out to subscriber jobs.
 *
 * Dispatch is exactly-once per (event, subscriber): job creation uses the
 * event id as the idempotency key and happens in the same transaction that
 * marks the event dispatched. Job *execution* remains at-least-once.
 */
import { enqueueJob } from './jobs.js';

const EVENT_TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

/**
 * Record an event. Pass the PoolClient of the surrounding transaction.
 * @param {import('pg').PoolClient} client
 * @param {{ aggregateType: string, aggregateId: string, eventType: string, payload?: object,
 *           organisationId?: string|null }} event
 */
export async function recordEvent(client, event) {
  if (!EVENT_TYPE.test(event.eventType ?? '')) throw new Error(`Invalid event type: ${event.eventType}`);
  const { rows } = await client.query(
    `INSERT INTO platform.outbox_events (aggregate_type, aggregate_id, event_type, payload, organisation_id)
     VALUES ($1, $2, $3, $4::jsonb, $5)
     RETURNING id, event_id, occurred_at`,
    [event.aggregateType, String(event.aggregateId), event.eventType, JSON.stringify(event.payload ?? {}), event.organisationId ?? null],
  );
  return rows[0];
}

/**
 * Create a subscription registry: event type → job types to enqueue, and the
 * queue each job type runs on (default: 'default').
 * @param {Record<string, string[]>} [initial]
 */
export function createSubscriptions(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, [...v]]));
  const queues = new Map();
  return {
    subscribe(eventType, jobType) {
      const list = map.get(eventType) ?? [];
      if (!list.includes(jobType)) list.push(jobType);
      map.set(eventType, list);
    },
    setQueue(jobType, queue) {
      queues.set(jobType, queue);
    },
    jobTypesFor: (eventType) => map.get(eventType) ?? [],
    queueFor: (jobType) => queues.get(jobType) ?? 'default',
  };
}

/**
 * Dispatch a batch of undispatched events. Returns the number dispatched.
 * Events with no subscribers are marked dispatched (they remain in the table as an audit record).
 * @param {import('pg').Pool} pool
 */
export async function dispatchOutbox(pool, subscriptions, { batchSize = 100 } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: events } = await client.query(
      `SELECT id, event_id, event_type, aggregate_type, aggregate_id, organisation_id
         FROM platform.outbox_events
        WHERE dispatched_at IS NULL
        ORDER BY id
        LIMIT $1
        FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    for (const ev of events) {
      for (const jobType of subscriptions.jobTypesFor(ev.event_type)) {
        await enqueueJob(client, {
          type: jobType,
          queue: subscriptions.queueFor?.(jobType) ?? 'default',
          idempotencyKey: `outbox:${ev.event_id}`,
          organisationId: ev.organisation_id,
          payload: { eventId: ev.event_id, eventType: ev.event_type, aggregateType: ev.aggregate_type, aggregateId: ev.aggregate_id },
        });
      }
    }
    if (events.length) {
      await client.query(
        'UPDATE platform.outbox_events SET dispatched_at = now(), dispatch_attempts = dispatch_attempts + 1 WHERE id = ANY($1::bigint[])',
        [events.map((e) => e.id)],
      );
    }
    await client.query('COMMIT');
    return events.length;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
