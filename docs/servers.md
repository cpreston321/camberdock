# Servers, placement and moves

The Servers page lists every server Coolify manages, which instances run on each, how much
memory and CPU their limits promise there, and moves of an instance from one server to another.
The rules live in `server/fleet/`: `capacity.ts` (placement), `servers.ts` (inventory),
`migration.ts` (moves) and `routes.ts` (HTTP).
To buy a new server from Hostinger or Hetzner and add it to Coolify, or to see what each instance
costs, see [ordering servers and instance costs](provisioning.md).

## Inventory

About once a minute (`SERVER_REFRESH_SECONDS`, default 60) the panel reads from Coolify:

| Call | Used for |
|---|---|
| `GET /servers`, `GET /servers/{uuid}` | name, address, `is_reachable`, `is_usable` |
| `GET /servers/{uuid}/resources` | which services run on which server |
| `GET /servers/{uuid}/destinations` | the Docker destination new copies go to |
| `GET /servers/{uuid}/validate` | "Check" on a server card (Coolify checks in the background) |

The server whose address is `host.docker.internal` is the one Coolify itself runs on, and is
treated as the panel's own host. With a single server, every instance is on it, as before.

Coolify does not report a server's size. Enter cores and memory under a server's Settings. For
the panel's own host, the numbers Docker reports are used until you do. Settings are stored in
`DATA_DIR/servers.json`:

| Setting | What it does |
|---|---|
| Cores, Memory | The server's size. Without memory, nothing is placed or moved there. |
| Kept free | Memory left for Coolify, its proxy and the system. Default 1.5 GB. |
| Public IPv4 for DNS | Where its instances' DNS records lead. Needed when Coolify lists a private address or hostname. |
| Coolify destination UUID | Needed when Coolify has several destinations on that server. |
| Cordoned | Takes no new instances and no moves. Instances already there are not touched. |

## Placement

A server can take an instance when Coolify can reach it and marks it usable, it is not cordoned,
a destination is known, and the memory limits of everything on it plus the new instance fit in
its memory less what is kept free. Stopped instances count, because anyone can start them from
Coolify. CPU limits are shares, so they may add up to twice the cores before a warning, but one
instance may not ask for more cores than the server has. Of the servers that fit, the one least
full afterwards is recommended, so instances spread out.

"Where would a new instance go?" on the Servers page, and `POST /api/servers/placement` with
`{ backendCpus, backendMemory, postgresCpus, postgresMemory }`, return every server with whether
it fits and why.

### Where a new instance is created

**New instance** and application provisioning use the same rules. Both forms show a **Server**
choice when Coolify lists more than one server: **Best fit** (the default) or a named server. The
API takes `serverUuid` on `POST /api/instances`, and `servers: { production, development }` on
`POST /api/applications`, `/api/applications/plan` and `/api/applications/<id>/provision`.

- The server list and the fleet are read from Coolify again when the request arrives and again
  right before the service is created. If Coolify cannot be read, nothing is created.
- A named server that does not fit, is cordoned, or is not listed is refused with the reasons.
  The panel never falls back to another server.
- The service is created with that server's `server_uuid` and its `destination_uuid`, and both
  DNS records lead to that server's public address. If DNS is managed and the address is
  unknown, nothing is created. Set **Public IPv4** on the Servers page.
- A lone server with no declared or detected capacity takes new instances as it did before the
  fleet existed, with a warning that the fit was not checked. Coolify picks its destination if
  none is known. Cordoned or unreachable servers are still refused. With two or more servers,
  each candidate needs known memory.
- An application environment records the server it was created on. **Run again** on a start
  that did not finish uses the server Coolify lists for that service, else the recorded one,
  never a new best fit. Its DNS goes there too.

Rebuilds and clones stay on the source instance's server and destination. `COOLIFY_DESTINATION_UUID`
only applies to the default server (`COOLIFY_SERVER_UUID`, or the panel's own host), so a copy of
an instance on another server is never sent there.

## Moving an instance

A move goes step by step, and each step waits for you. Nothing is stopped or deleted until you
ask for that step, and the steps that delete need the instance name typed.

1. **Plan.** "Move an instance" checks: the instance answers with a working admin key; no
   rebuild or other move is in progress; both addresses are `https://` hostnames; the target is
   another server, fits it, and has a destination and a public IPv4; with Cloudflare, each
   address is a single A record (or none) that the panel may change, and the current server's
   address is known so DNS can be put back; the exact image is known, so the copy does not
   start a newer Convex than the one whose data it receives. An instance on `latest` with no
   known image must be pinned first.
2. **Prepare.** Exports the instance with its files and Convex environment variables, clones
   the Coolify service onto the target server's destination with an empty database, and checks
   (from a fresh read of Coolify's resource listing) that the clone landed on the target server
   before touching it. It gives the copy the same `INSTANCE_SECRET` (so admin keys and deploy
   keys keep working) and the temporary addresses, starts it, imports the data, checks the admin
   key, and exports the copy again to check that every table holds what was exported. The
   original keeps serving throughout. If any step fails, the half-made copy is deleted and the
   original was never touched. Deploy your functions to the copy at its temporary address to
   try it.
3. **Cut over.** You confirm that writes during the final copy can be lost. Coolify must show
   the original running and both services on the servers the move expects. The panel takes a
   final export, stops the original, waits until Coolify shows it stopped and it stops
   answering, imports the export into the copy at its temporary address, checks every table,
   gives the copy the live addresses and name in Coolify, restarts it, moves both DNS records to
   the target server, and waits until the live address answers with a working admin key while
   Coolify shows the original stopped. Repository links, deploy history, sizing settings and
   holds move to the copy.
4. **Finish** (after `MIGRATION_SOAK_MINUTES`, default 15, of serving from the new server).
   Checks again that Coolify shows the original stopped (or gone), that the live address answers
   from the copy, and that the copy is on the target server. If the original's repository link and
   settings did not move to the copy at cutover, it moves them now and deletes nothing if that fails.
   Then it deletes the original and its
   database volume. The final export stays in `DATA_DIR/backups/<original uuid>/`. A bucket
   folder the original used shows as left-over on the Storage page after a scan; delete it there.

Until you finish:

- **Roll back** needs Coolify to show the original stopped, and you to confirm writers are
  paused. It exports the copy (so data written since cutover comes along), stops it and waits
  until Coolify shows it stopped, moves DNS back, starts the original, imports that export into
  it and checks every table. If the copy is not answering, you must tick "roll back without its
  data" to accept losing what was written to it. If it fails before the addresses moved back,
  the copy is started again.
- **Abort** (when the copy is prepared, failed or rolled back) deletes the copy. It refuses when
  the panel cannot read which address the copy is configured for, when the copy is configured
  for any address but its temporary one and Coolify does not show it stopped, and (except for a
  failed prepare) when Coolify does not show the original running or it is not answering.

While a move is open, Delete, Rebuild and Domains are refused for both instances. Once a move
has cut over, or while it needs you, the stopped original is hidden from the instance list, like
the old copy in a rebuild, so nothing checks, heals or re-points it.

### Which side is which

The copy has the same `INSTANCE_SECRET` as the original, so an accepted admin key does not say
which of the two answered. The panel only trusts an answer on the live address while Coolify
reports the other side as stopped (`exited` or `stopped`). A status Coolify cannot give, or one
it reports as unknown, never counts as stopped.

### The point of no return

Every step is written to `DATA_DIR/migrations.json` before the outside change it names (stopping
a service, giving the copy the live addresses, changing DNS), and the file is replaced whole, so
a crash leaves the step that may have happened, never half a record. A step that cannot be saved
is not taken.

Up to the point where the copy could have been reached on the live addresses, a failure puts the
original back on its own: with Cloudflare, until the first DNS record changes; without a
Cloudflare token, until the copy is given the live addresses, because you may have pointed DNS
already. If the original cannot be started either, the move goes back to prepared and says so:
start it in Coolify, then cut over again or abort. From that point on, the copy may have taken writes, so a failure (or a half-moved DNS
change) puts nothing back. The move shows **Needs you**, and you settle it:

- **Complete cutover**: Coolify must show the original stopped. The copy gets the live addresses
  again, DNS is pointed at it, and it must answer with the admin key.
- **Keep original**: Coolify must show the original running and the copy stopped. DNS is pointed
  back at the original, which must answer. Anything the copy took stays on the stopped copy.
- **Roll back**: as above, carrying the copy's data to the original.

A rollback that fails after the addresses moved back, or whose imported tables do not match the
export (a write slipped in), also ends in Needs you, with the copy kept, stopped, holding its data.
Failures after the copy is live (saving the record, the audit log, moving settings) are reported
and never undo the move.

### The write windows

Convex has no read-only mode. At cutover the original keeps accepting writes until it is
stopped, so writes between the final export and the stop, typically a few seconds, are lost.
At rollback the same holds for the copy, and the original serves on the live address while the
export is imported into it; a write there is caught by the table check but not merged. Pause
writers for both, or move at a quiet time. The job log reports how long the cutover window was.

### Without a Cloudflare token

Plan warns instead of checking records. Prepare and cutover tell you which records to change and
wait up to `MIGRATION_DNS_WAIT_SECONDS` (default 900) for the address to answer. Tick "I have
already pointed both addresses" if you changed them before starting the cutover. If nothing
answers in time, the move needs you rather than putting the original back: point the records,
then Complete cutover, or point them back and Keep original.

### If the panel restarts during a move

- Preparing: marked failed. The original was never touched. Abort removes the half-made copy.
- Cutting over, before the point of no return: the panel puts the original back on its own, as
  for a rebuild, because nobody can have reached the copy yet.
- Cutting over after it, or rolling back: nothing is done on its own. The move needs you.

## Memory: forecasts, alerts and right-sizing

The rules live in `server/memory/`: `analysis.ts` (windows, growth, forecasts, right-sizing),
`alerts.ts` (alert levels and notices), `history.ts` (daily peaks), `series.ts` (memory over time
for the dashboard), `calculator.ts` and `index.ts` (the service behind `/api/memory`).

### Where the readings come from

Every `METRIC_EVERY_SECONDS` (default 300) the panel keeps, per container, the highest working
memory (memory the kernel cannot reclaim, so page cache is left out) since the last reading. These
come from the Docker daemon the panel reaches, so **only the panel's own server is measured**.
Instances and servers elsewhere are shown as not measured, and nothing about them is estimated
from this one. A server's use is the sum of the instances Coolify lists on it, against the memory
it can give instances (its size less what is kept free).

The 5-minute readings are kept 7 days. Each day's peak per container, and per server, is also
written to `DATA_DIR/memory-history.json` and kept 90 days, so trends and right-sizing can look back
further. A day only counts as complete with at least half its readings, and today never does. For
an instance this is counted per container: a day the backend was read on a few intervals and
Postgres on all of them is complete for Postgres only. Days saved before per-container counts were
kept cannot say which container was read, so they never count as complete for trends or
right-sizing; they age out as new days come in. Days an instance spent on another server are left
out of its trend.

### Gaps and maintenance

- Two readings more than 1.5 intervals apart have a gap between them. An alert window with a gap
  never opens, raises or recovers an alert: it holds where it was. After 6 hours with no readings an
  open alert is closed and its recovery says why.
- On a server, an instance that has readings shortly before and after a moment but none at it makes
  that moment a gap, because a sum without it would look like a drop. A running instance with no
  reading in the latest interval, or anywhere in a server alert's window, makes those moments gaps
  too, so the server's current use and its alert never read low while one is unread. Further back,
  an instance silent for longer than a gap on either side was stopped and counts as using nothing.
- Readings inside an instance's maintenance window are counted but left out of its daily peaks, and
  so out of trends and right-sizing. While a window is open, or a move involves the instance, its
  alerts (and its server's) hold and send nothing.

### Sustained alerts

Each container is compared with its own memory limit, and each measured server with the memory it
can give instances.

- An alert opens at 80, 90 or 95% when every reading for the last 15 minutes (`sustainMinutes`) was
  at or above that level, and rises as soon as a higher level holds as long.
- It lowers only when every reading in the window was 5 points (`hysteresis`) under its current
  level, so use hovering at a threshold does not flap. Falling to a lower level that is still a
  problem is recorded without a notice; rising again from there sends one.
- Below every level, it recovers and a recovery is sent. Stopping the instance, moving it to an
  unmeasured server, removing its limit or deleting it closes the alert the same way.

Notices go to the enabled channels set up under Monitoring, independent of "forward events".
Each channel is tracked on its own in `DATA_DIR/memory.json`, so it survives a restart: a channel
that took a notice is not sent it again, a failed one is retried alone with the same backoff as
monitoring alerts and given up after 6 tries, and a recovery goes only to channels that heard the
problem. With no channel enabled (or notices off) nobody counts as told: a channel added while an
alert is open hears about it. Notices are sent in the background, so a slow channel never holds
up the checks.
Every change is also written to the activity log. Switch alerts or notices off under
**Alerts and history** on the Servers page.

### Growth and forecasts

Growth is sustained when, over the last 14 complete days (at least 5), the least-squares slope of
the daily peaks is positive and explains at least half their variation (R² at least 0.5), at least
6 days in 10 are no lower than the day before, the last 3 days average above the first 3, and the
total rise is at least 64 MB and 5% of the first day. One busy day, a restart, or a weekly rhythm
does not qualify.

Only sustained growth is forecast. The forecast gives the days until 90% and 100% of the limit (or of
the server) from the latest peak, a range from the slope plus and minus its standard error (open
ended when the slow end never fills it), and a confidence: high with 14 days and R² 0.8, medium
with 7 days and R² 0.65, low otherwise.

### Right-sizing

Advice only: nothing is changed. Automatic sizing (on the instance's Settings tab) still makes changes
by its own rules over 7 days. For each container, from up to 30 days (`lookbackDays`, 7 to 90):

- A peak at or above 90% of the limit asks for more, at least one step up, whatever the history.
- Otherwise at least 7 complete days are needed. The highest daily peak, plus 30 days of growth when
  growth is sustained, gets the same 1.5 × headroom, floor (1 GB backend, 512 MB Postgres), ceiling
  (half or a quarter of the server, at most 16 GB or 8 GB) and rounding as automatic sizing. The ceiling
  only limits raises, so a higher limit is never advised below what the peak needs.
- A result at least 256 MB under the limit is a saving. Each instance and server shows what
  following every recommendation would free and what instances near their limits would need.

### Capacity calculator

Counts how many more development and production instances fit, with the placement rules above:
limits must fit in memory less what is kept free, stopped instances count, cordoned or unreachable
servers take nothing, and CPU may reach 2 × cores. Profiles start at the Standard template's sizes
(production 4G and 2G, development 2G and 1G) and can be changed. For each server it shows how
many of each fit on their own, then places the requested mix, production first, each on the best
fit, and says what does not fit and why. **Assume right-sizing is applied** counts the memory
recommendations would free (and need) first. A server whose use grows towards full within 60
days is flagged.

### On the Instances page

The Instances page puts three things first:

- **Needs attention**: one list of everything to act on across the fleet, urgent first. An instance
  that is not answering, problems the panel found (each with its fix: Fix DNS, Apply fix, Apply
  size), a rebuild waiting, memory alerts at or above 80%, a limit forecast to fill within 14
  days, limits that add up to more than the server, and a backup past its configured age limit. Each line has
  its action button; the first four show, the rest behind **Show all**.
- **Room to grow**: how many more production and development instances of the Standard sizes fit,
  from the capacity calculator with nothing added, the memory no limit has claimed yet, and the
  same per server when there are several. **Plan capacity** opens the full calculator.
- **Fleet memory**: Convex backend and Postgres memory stacked, over 1 hour, 24 hours, 7 days or
  30 days, against the measured servers' memory. 1 hour shows every reading and moves live
  between them with the panel's update stream; 24 hours folds readings into 15-minute peaks, 7 days
  into hourly peaks, and 30 days reads the stored daily peaks. Below it each measured instance
  shows its Convex and Postgres use against its limits; tapping one shows its own line against its
  limits. Over buckets longer than a reading the fleet line adds each instance's own peak, so it
  can read higher than the fleet used at any one moment, which is the safe side for capacity.

An instance's Trends offer the same four ranges, with memory split into Convex and Postgres.
Response time, CPU and database size stop at 7 days.

The list below has All, Attention, Running and Stopped filters, sorts by attention, name or memory,
and each row has a menu for restart, back up, upgrade, deploy and resize, so a phone never has to
open the instance first. If `/api/memory` is not available, the page shows the server
memory card as before.

## DNS on several servers

Each instance's records now lead to the server it runs on: its Public IPv4 setting, else the
address Coolify lists if it is public, else (for the panel's own host) `SERVER_IP` or the detected
address. The hourly DNS check, the "Fix DNS" button, automatic DNS fixes, Domains and Clone all
use it. When a remote server's public address is unknown, the DNS check reports that instead of
"fixing" the record towards the panel's own server.

## API

All routes need the owner role (new routes fail closed under TEAM_ROLES).

| Route | |
|---|---|
| `GET /api/servers` | servers, their load and instances, and moves |
| `POST /api/servers/refresh` | read Coolify again now |
| `PATCH /api/servers/{uuid}` | settings: `cpus`, `memory`, `reserved`, `publicIp`, `destinationUuid`, `cordoned`, `note` |
| `POST /api/servers/{uuid}/validate` | ask Coolify to check the connection |
| `POST /api/servers/placement` | rank servers for given limits |
| `GET /api/migrations` | moves |
| `POST /api/migrations/plan` | `{ instance, server, apiHost, siteHost }`: the checks, changes nothing |
| `POST /api/migrations` | same body: start the Prepare job |
| `POST /api/migrations/{id}/cutover` | `{ confirm: name, acknowledge: true, manualDnsDone? }` |
| `POST /api/migrations/{id}/resume` | `{ confirm, acknowledge: true, manualDnsDone? }`: Complete cutover, from Needs you |
| `POST /api/migrations/{id}/keep-original` | `{ confirm, acknowledge: true }`: from Needs you |
| `POST /api/migrations/{id}/rollback` | `{ confirm, acknowledge: true, withoutCopyData? }`, from live or Needs you |
| `POST /api/migrations/{id}/finish` | `{ confirm }` |
| `POST /api/migrations/{id}/abort` | `{ confirm }` |
| `GET /api/memory` | memory in use, growth, forecasts, right-sizing and alerts, per instance and server |
| `POST /api/memory/settings` | `{ alerts, notify, sustainMinutes, hysteresis, lookbackDays }` |
| `GET /api/memory/history/{1h,24h,7d,30d}[/{uuid}]` | Convex and Postgres memory per instance, as `[time, backend, postgres]` peaks per bucket |
| `POST /api/memory/capacity` | `{ dev, prod, devCount, prodCount, rightSized }`, profiles as limits; changes nothing |

## Limits

- Memory and CPU readings, automatic sizing and image pinning use the Docker daemon the panel
  reaches, so they only work for instances on the panel's own host. Instances elsewhere are
  checked, backed up, upgraded and moved through Coolify and their public addresses.
- A move relies on Coolify's service clone accepting a destination on another server.
- Sizing compares memory limits only with other instances on the same server, against the
  panel host's memory.
- Memory forecasts, alerts and right-sizing measure the panel's own server only. A percentage is
  against the current limit, so readings just after a resize compare with the new limit.

## Settings during a move

While a move is open, Camberdock pauses automatic restarts, resizing, upgrades, Git deploys,
preview removal, DNS repairs and storage cleanup for its participants. Monitoring and backups
continue. Finish or abort the move to resume automation.

At cutover the application environment, maintenance windows, monitoring check configuration,
canary selection, scheduled restarts and pending backup retries follow the new service ID.
Rollback transfers them back. Existing backup archives, alert history and measurements stay
under the ID that produced them. Check external integrations and any explicit public status
allowlist after a move because those references still use the old service ID.
