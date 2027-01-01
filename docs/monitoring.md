# Monitoring and notifications

Every instance already gets a `/version` health check every `CHECK_INTERVAL_SECONDS`. The
Monitoring page adds deeper checks, a disk forecast, alerts to Slack, Discord or email, and a
daily digest. **Everything here is off until you turn it on.** Settings live in
`/data/monitoring.json`; readings and alert state in `/data/monitoring-state.json`.

## Checks

Choose checks per instance under **Monitoring → What to check**. Each runs on its own schedule,
at most four at a time, after the regular health round.

| Check | Every | What it does | Warns | Fails |
|---|---|---|---|---|
| Certificate expiry | 6 h | Reads the TLS certificate of the API and HTTP actions addresses. | Fewer than 14 days left | Fewer than 3 days, expired, or not trusted |
| HTTP actions | 1 min | Requests a path on `CONVEX_SITE_ORIGIN` and compares the status and, optionally, a string in the body. Redirects are not followed. | | Wrong status, missing text, no answer in 10 s |
| WebSocket sync | 5 min | Opens the sync socket clients subscribe through (`/api/1.31.0/sync` by default) and closes it. | | The upgrade is refused or takes over 10 s |
| Database | 15 min | Reads Postgres size, connections in use and `max_connections`. Growth is a least-squares trend over the last 7 days of hourly sizes. | 80% of connections, or growth over 500 MB a day | 95% of connections, or Postgres cannot be read |
| Object storage | 10 min | Lists one key from each of the instance's five buckets (R2 or S3). Instances on local disk are skipped. | | Any bucket is unreachable within 15 s |
| Restart loops | 1 min | Inspects the backend and Postgres containers. Counts new start times (Coolify restarts) and Docker restart-policy restarts. | Last stop was an out-of-memory kill | 3 starts in 30 minutes, or Docker is restarting it |
| Disk forecast | 1 h | Fleet-wide. Projects when the panel's data disk fills from the last week of hourly readings. | Full within 14 days, or 90% used | Full within 3 days, or 95% used |

All thresholds are editable under **Thresholds**. A stopped instance is not probed; its last
readings stay until it starts again. Turning a check off removes its reading without a recovery
message.

Requirements:

- Database checks need `DATABASE_QUERIES=true` and the Docker proxy rules that allow exec (see
  [configuration](configuration.md)).
- Restart checks need Docker access. The proxy in `docker-compose.yaml` already allows
  `GET /containers/{name}/json`.
- Storage checks and the bucket browser need readable S3 settings (`INSTANCE_AWS_*` and
  `INSTANCE_S3_ENDPOINT_URL`, or the instance's own variables).
- Behind Cloudflare's proxy, the certificate read is Cloudflare's edge certificate, which is what
  browsers see. The origin certificate is not checked.
- The WebSocket path includes a client version. Change it per instance if a backend rejects it.

## Notifications

Add channels under **Monitoring → Notifications**:

- **Slack**: an incoming webhook URL. Receives `{ "text": "…" }`.
- **Discord**: a channel webhook URL. Receives `{ "content": "…" }` with mentions disabled,
  trimmed to Discord's 2,000 characters.
- **Email relay**: any HTTPS endpoint that sends mail. Receives
  `{ "to": ["a@example.com"], "subject": "[Camberdock] …", "text": "…", "level": "problem" }`.
  A small Worker or automation in front of your mail API is enough.

Webhook addresses must use `https://` and are stored in the panel's data volume. The API and page
only ever show the host and last four characters. **Send test** posts a test message to one saved
channel.

How alerts behave:

- **Deduplicated.** A problem is sent once when it starts. HTTP, WebSocket and storage checks
  wait for a second failing result first, so one dropped request does not page anyone.
- **Escalation.** A warning that becomes a failure is sent again.
- **Reminders.** An open problem is repeated every 6 hours by default. Set 0 to turn reminders off.
  A stopped instance gets no reminders until it runs again.
- **Recovery.** A recovery is sent only for a problem that was announced.
- **Maintenance.** While an instance is in a maintenance window, its checks keep running and
  show as *Muted*, but nothing is sent and the time does not count against uptime. When the window
  ends, a problem that is still there is announced; a problem that was announced before the window
  and recovered during it gets its recovery message.
- **Panel events.** With *Forward the panel's own problems* on, the warnings and errors the panel
  records (instance down, automatic restart, failed jobs, disk over 90%) and "Answering again"
  recoveries also go to these channels. The same text for the same instance is sent at most once
  per reminder period (minimum 30 minutes), also after a recovery; numbers in the text are ignored
  when comparing. Events
  for an instance in maintenance are not forwarded.

### Delivery

Each channel is tracked on its own. For every alert the panel remembers what each channel was
last told (a warning, a problem, or nothing) and works out what it is owed from that, instead of
queueing messages:

- **Only after success.** A channel counts as told once its webhook answers with a 2xx. Nothing
  is marked sent before the request succeeds.
- **Retries.** A failed send is retried for that channel only, after 1, 2, 4, 8 and 16 minutes.
  After 6 attempts it is given up: a problem or recovery stays given up until the alert changes
  (for example from warning to failure, or back to healthy), and a missed reminder is skipped
  until the next reminder period. Channels that succeeded are not sent the message again.
- **No stale notices.** A problem that recovers before a channel heard about it is dropped for
  that channel, and that channel gets no recovery either. A recovery only goes to channels that
  received the problem.
- **No channels.** With no enabled channel nothing is marked sent. A channel added while a problem
  is still open receives it right away; a problem that came and went in the meantime sends nothing.
- **Maintenance.** While an instance is in maintenance nothing is sent for it, retries included.
  What is owed is decided again when the window ends, from the state at that moment.
- **Disabled or removed channels** lose their pending retries and what they were told. Turned on
  again while a problem is open, the channel receives the problem again.
- **Restarts.** Per-channel state, pending retries and the queue of forwarded events and digests
  are saved in `/data/monitoring-state.json` after every round and every delivery, so retries
  continue after a restart. Delivery is at least once: if the panel stops between a successful
  send and saving, that one message can be sent again.
- **One run at a time.** Scheduled rounds, **Run now** and deliveries never overlap, so a notice
  is never decided or sent twice by two runs at once.
- **Forwarded panel events** are queued per channel with the same retries. When "Answering again"
  arrives, a problem for that instance that has not gone out yet is dropped, and the recovery goes
  only to channels that received a problem for it. Queued events are dropped if forwarding is
  turned off or the instance enters maintenance.

`GET /api/monitoring` lists failing and given-up deliveries under `deliveries` (channel name,
what it was about, attempts, next retry and the last error with the webhook address removed).
Failures are also logged.

`ALERT_WEBHOOK_URL` keeps working as before and is independent of these channels.

## Daily digest

Turn on **Send every day** and pick an hour (UTC). The digest lists, per instance: uptime over 24
hours and 7 days (from the regular health checks, maintenance excluded), database size and daily
growth, days left on the certificate, plus open problems, the disk forecast, bucket storage change
over 7 days and the number of problems and warnings recorded in the last 24 hours. **Preview**
shows it without sending; **Send now** sends it to every enabled channel and reports each
result without retrying.

The scheduled digest is queued per enabled channel during the chosen hour and retried like an
alert. It is dropped if it has not gone out by the end of that UTC day. *Last sent* is the last day
it reached at least one channel. With no enabled channel the day is not used up, so a channel
added during that hour still gets it.

With *Scan bucket storage an hour before*, a storage scan job starts one hour before the digest,
unless another job is running, so the digest reports fresh totals.

## Storage history and browser

Every completed storage scan (from the Storage page, or the daily scan) is appended to
`/data/storage-history.jsonl` with the total and the bytes per owning instance. History is kept
for 400 days. **Monitoring → Storage** charts the total and shows each owner's change over about
a month.

The bucket browser lists folders and objects in any bucket an instance uses, 200 at a time. It
is read-only. Download opens a presigned link valid for five minutes.

## API

All routes need the same sign-in as the rest of the panel. Changes are written to the audit log.

| Method and path | Does |
|---|---|
| `GET /api/monitoring` | Settings (webhook addresses masked), readings, uptime, database trends, disk samples and forecast, instances in maintenance, failing deliveries, capabilities. |
| `POST /api/monitoring/config` | Saves settings. Send the whole object back; a channel without `url` keeps its saved address. |
| `POST /api/monitoring/run` | Runs every enabled check now and returns the readings. |
| `POST /api/monitoring/test` | Sends a test message. `{ "channel": "<id>" }` for one channel, or every enabled channel. |
| `GET /api/monitoring/digest` | Today's digest, not sent. |
| `POST /api/monitoring/digest` | Sends the digest now. |
| `GET /api/monitoring/storage/history` | Storage points. |
| `GET /api/monitoring/storage/browse?bucket=&prefix=&cursor=` | One page of a bucket listing. |
| `GET /api/monitoring/storage/link?bucket=&key=` | A five-minute presigned download link. |

## Code

- `server/monitoring/index.ts`: scheduling, state, API. Its dependencies (fleet, database,
  Docker, buckets, maintenance) are passed in from `server.ts`, so it runs in tests without them.
- `server/monitoring/alerts.ts`: deduplication, reminders, recovery, and per-channel delivery and retry state.
- `server/monitoring/probes.ts`: TLS, HTTP and WebSocket probes.
- `server/monitoring/forecast.ts`: trends, disk forecast, restart counting.
- `server/monitoring/notify.ts`, `digest.ts`, `config.ts`: messages, digest, validation.
- `shared/monitoring.ts`: types shared with `web/src/Monitoring.tsx`.
- Tests: `tests/monitoring.test.ts` (units and the service with fakes) and
  `tests/monitoring-panel.test.ts` (through the running panel).
