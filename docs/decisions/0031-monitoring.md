# ADR-0031: Monitoring and error reports

**Status:** Accepted (part of Milestone 015, 2026-12-18). Migration `0022_monitoring`.

## Context
Failures only reached the log stream. Nothing noticed a stopped worker, jobs waiting for hours, or a route failing for every caller, unless someone read the logs. AwardWise has no host yet, so the answer cannot depend on one provider's tools. It also must not copy personal data into another place: error messages quote values, such as the email address in a duplicate-key error.

## Decision
**AwardWise records where it failed, never what it was working on.** A failure becomes an error report holding the kind of failure (request, job, task, worker loop or process), the route pattern or job type, the error's name and code, and up to eight AwardWise source lines. It keeps no message, path, payload or value. The full message stays in the logs, found by the report's request id.

**The same failure is one report with a count.** Reports are grouped by a fingerprint of those fields without line numbers, so moving unrelated code does not split them. They are collected in memory and written every five seconds, so a burst costs one write and never slows a request. If the database is unreachable, they are kept, up to 200 kinds, and written later.

**What counts as a failure:**
* any request that ends in an unexpected error or a 5xx response. Refusals (4xx) are normal and not reported;
* a job that gives up. Retries are expected, because sources ask AwardWise to wait;
* a periodic task or worker poll that fails, and an uncaught exception or rejection.

**Staff mark reports dealt with, and a report opens again if the failure recurs.** Marking is audited. Only platform administrators see operations (`operations.read`, `operations.manage`), because frames and job types describe the system's inside.

**Workers check in every 30 seconds** and remove their row when they stop cleanly. One that has not checked in for `MONITOR_WORKER_STALE_SECONDS` (120) counts as stopped.

**One address for any uptime monitor:** `GET /health/checks` with `MONITOR_TOKEN` as a bearer token. It returns 200 only when the database and schema are ready, a worker is running, nothing waits more than `MONITOR_QUEUE_DELAY_MINUTES` (15) past its time in a queue a running worker serves, and no open report was seen in the last `MONITOR_ERROR_WINDOW_HOURS` (24). Otherwise it returns 503 with the names of the failing checks, and no counts or details. Without a token set, the address does not exist. The token is at least 32 characters and compared in constant time; like the other health checks, it is not rate limited.

**The staff console's Operations page** shows the same checks with the detail behind them: workers, queues, waiting events, jobs that gave up in the last week, and error reports.

## Alternatives not taken
* **A hosted error service** (Sentry or similar) would receive messages and stack traces from a system that handles pay and personal records. It can be added later behind the same reporter, once the provider is chosen and what it receives is reviewed.
* **Metrics for Prometheus** would suit some hosts but not all, and need a collector to be of any use. The checks above cover what has to wake someone up.
* **Email alerts from AwardWise itself** cannot report that AwardWise is down. An outside monitor can.

## Consequences
* Someone has to set up an uptime monitor, give it the token and decide who it alerts. Until then, problems are only seen on the Operations page.
* A report records which code failed but not why. Finding out needs the logs, so the host must keep them, ideally searchable by request id.
* An open report keeps the check red for up to 24 hours, so monitors should alert on the check and staff should mark reports dealt with.
* Queues that no running worker takes (such as `operator`, used for live checks) are listed but never late.
* Backups are watched separately with `npm run backup -- status` (ADR-0030); the API cannot see them.
