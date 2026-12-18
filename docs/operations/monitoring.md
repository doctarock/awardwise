# Monitoring and error reports

Decisions and reasons: [ADR-0031](../decisions/0031-monitoring.md).

## Setting up
1. Make a token of at least 32 characters, for example `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`, and set it as `MONITOR_TOKEN` for the API.
2. In any uptime service, or a scheduled `curl`, check `GET https://<your address>/health/checks` every minute or few, with the header `Authorization: Bearer <token>`. Alert when the answer is not 200.
3. Alert on backups as well: run `npm run backup -- status` from the scheduler and alert when it exits with anything but 0 ([backups](backups.md)).
4. Keep the API's and worker's logs (one JSON object per line on standard output), so that a report's request id leads to the full message.

## What the check says
`/health/checks` answers 200 when every check is `ok`, and 503 with the failing ones as `problem` (or `unknown` when the database could not be read):

| Check | A problem means | Usually |
|---|---|---|
| `database`, `schema` | The database is unreachable, or migrations have not been applied | Start the database; run `npm run migrate` |
| `worker` | No worker has checked in for `MONITOR_WORKER_STALE_SECONDS` (120) | Start or restart the worker; read its log |
| `queue` | A job, in a queue a running worker serves, or an event, has waited more than `MONITOR_QUEUE_DELAY_MINUTES` (15) past its time | The worker is overloaded or stuck; see Operations |
| `errors` | An error report not marked dealt with was seen in the last `MONITOR_ERROR_WINDOW_HOURS` (24) | Read it on the Operations page, find the message in the logs, then mark it dealt with |

The answer never includes counts, names or details. Without `MONITOR_TOKEN` the address answers 404, and with a wrong token 401.

## The Operations page
In the staff console (`/admin/` → **Operations**), for platform administrators:
* the same checks, with workers and when each last checked in;
* queues: waiting, running, late, and whether a running worker takes them;
* events not yet passed on;
* jobs that gave up in the last 7 days, by type;
* error reports: where it failed, the error's name and code, the AwardWise source lines, how many times, when, and the last request id.

**Mark dealt with** once the cause is fixed or understood. It is recorded in the audit log. If the same failure happens again, the report opens again and says so.

## What a report holds, and what it does not
A report holds the kind of failure, the route pattern (`GET /api/v1/organisations/:orgId/...`) or job type, the error's name and code, up to eight source lines from AwardWise's own code, counts and times, the last request id and version. It never holds the error message, the real path, a payload or any value, because those can contain someone's details. Search the logs for the request id to see the message.

Refusals such as "not signed in" or "not found" are not errors. A job that will be retried is not reported until it gives up.

## Settings

| Setting | Default | |
|---|---|---|
| `MONITOR_TOKEN` | unset (check off) | At least 32 characters. A secret: keep it out of the repository |
| `MONITOR_WORKER_STALE_SECONDS` | 120 | 60 to 3600. Workers check in every 30 seconds |
| `MONITOR_QUEUE_DELAY_MINUTES` | 15 | 1 to 1440 |
| `MONITOR_ERROR_WINDOW_HOURS` | 24 | 1 to 720 |
