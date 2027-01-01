# Schedule, rollouts and the job queue

The Schedule page shows what automation will do next, in your browser's time zone, and lets you
change one run without touching the policy. It also holds maintenance windows, rollout pacing and
limits, and the job queue.

## Upcoming automation

Every automatic task runs at a whole UTC hour: the nightly backup at `BACKUP_HOUR`, and automatic
upgrades, nightly restarts, automatic resizing and storage cleanup in the quiet hour. The page
lists the next seven days of runs, each with its local and UTC time.

- **Skip once** skips that one run. The next day's run is unchanged. "Undo skip" puts it back.
- **Reschedule** moves that one run to a time you pick (up to 30 days ahead). The original slot
  stays quiet, also after the moved run has happened.
- **Run now** (one button per task, at the top) queues the task at once. It goes through the job
  queue, so it waits for a running job and is checked again before it starts.
- A run whose instances are in a maintenance window at that time says so ("Paused for ...").

Skips and moves are kept in `DATA_DIR/schedule-overrides.json` and dropped a day after they pass.

## Maintenance windows

A window pauses automation for one instance:

- no alert webhook for its events (they are still recorded in Activity),
- no automatic restart when it stops answering, and no automatic known-problem fix that restarts it,
- no automatic upgrade (a rollout waits for the window to end, then continues with the same image),
- no automatic resize, urgent or scheduled,
- no nightly restart,
- its health checks do not count toward a rollout's limits.

What a person starts by hand, including bulk jobs, still runs. Windows are one-off (starting now or
later, for a number of hours, at most 30 days) or weekly (days, start time and duration in a time
zone, at most 24 hours, may run past midnight). One-off windows are removed a day after they end.

Other code asks `inMaintenance(uuid)` from `server/services/maintenance.ts`. It takes an optional
time, so a planner can ask about the future too.

## Image rollouts

With automatic upgrades on (Automation dialog), a newer `latest` image is rolled out like this:

1. **Test image.** In the quiet hour the panel downloads `latest` once and tags it locally as
   `fleet-<first 12 characters of the image id>`. Only the panel writes those tags, so the tag
   always means exactly that image. If `latest` moves later, the rollout keeps going with the
   image it tested. Before every upgrade the panel checks that the tag still resolves to the
   tested image id, and stops without changing anything if it does not.
2. **Canary.** The canary is backed up and upgraded first. Its latency (p95) and failed checks are
   then compared with its own numbers from before the upgrade, on every check, for the soak time
   (at least the watch time below). Without a canary, the first instance plays that part. A
   canary that is set but no longer in the fleet stops automatic upgrades: no other instance
   stands in for it, and the Schedule page says why. Pick another canary or clear it to go on.
   The rollout is named after the commit of the image it actually tested.
3. **Batches.** After the soak the rest follow in batches. A batch starts only when every
   instance upgraded before it has passed enough checks, the pause between batches has passed, and
   (by default) it is the quiet hour. Instances in a maintenance window are left for a later batch.
   Instances pinned by a rollback, stopped, without an `INSTANCE_SECRET`, or already on a newer
   build are never touched. A watched instance that leaves the fleet before its checks are done
   does not count as passing: the rollout stops and names it. **Resume** drops its watch.
   A newer `latest` that appears mid-rollout waits until the rollout and any rollback it queued
   have finished; it never replaces a rollout that is soaking or rolling.
4. **Stop.** The rollout stops at once when an upgraded instance:
   - fails 3 checks in a row,
   - fails more than the allowed share of checks,
   - has a p95 latency above `factor x before + 25 ms`, or above the fixed ceiling if one is set,
   - or is moved to another image by someone else.

   With automatic rollback on (the default) that instance is returned to the image it ran before.
   The rollback goes through the job queue at high priority, backs the instance up first, and
   pins it so automation leaves it alone until you upgrade it by hand. It waits out a maintenance
   window on that instance, like every other automatic change. If the instance is not answering,
   no safety backup can be taken and it is not rolled back; roll it back by hand to confirm going
   on without one. Instances that passed stay on the new image. An upgrade that does not come
   back healthy is rolled back by the upgrade itself, and stops the rollout too.

   Every rollback from a rollout, automatic or not, checks right before it changes anything that
   the instance still runs the image the rollout tested. One upgraded by hand since, or whose
   image cannot be read, is left alone and the job is marked skipped.

Controls on the Schedule page: **Stop rollout**, **Resume** (continues with the same tested image
and watches the upgraded instances again), **Next batch now** (skips the pause and the quiet-hour
rule, not the checks), and **Roll back this rollout** (queues a rollback of every instance it
upgraded, also after the rollout is done). While rollback jobs are waiting or running the
rollout reads "Rolling back"; it reads "Rolled back" only once all of them finished, and lists
the instances that were not rolled back otherwise. `GET /automation` reports the count as
`rollout.rollback: { whole, by, pending, done, failed }`. Resume is refused while a rollback is
pending, and after **Roll back this rollout**.

### Pacing and limits

| Setting | Default | Meaning |
| --- | --- | --- |
| Instances per batch | 5 | 1 to 50 |
| Minutes between batches | 15 | 0 to 1440 |
| Start batches only in the quiet hour | on | Off lets batches continue around the clock |
| Watch each instance for | 60 min | How long a new instance's checks count toward a stop |
| Checks before judging | 10 | No batch starts until the previous one has this many checks |
| Latency factor | 2x | p95 after may be at most this times p95 before, plus 25 ms |
| Latency ceiling | none | Optional fixed p95 limit in ms |
| Failed checks | 5% | Share of failed checks that stops the rollout |
| Roll back on its own | on | Off only stops the rollout and leaves the instance for you |

They are kept in `DATA_DIR/automation.json`. The rollout itself is in `DATA_DIR/rollout.json`
and survives a panel restart.

## Job queue

Bulk actions (restart, back up, upgrade, apply the suggested size) put one job per instance in
the queue. Run-now, rescheduled runs and automatic rollbacks go through it too.

- Queued jobs run one at a time. Rollbacks go first.
- A queued job waits only for a running job on the same instance, or for one that needs the whole fleet.
- Right before each attempt the job is checked again: the instance still exists, is not stopped
  or being rebuilt, and the job still makes sense (a backup needs an answering instance with a
  secret, a resize needs a suggestion, a rollback needs that image in its history, an upgrade is
  not already on that tag). A job that no longer makes sense is marked skipped, not run.
- Restarts are tried twice (1 minute apart) and backups three times (waiting 1, then 2 minutes).
  Upgrades and resizes are not retried. A failed upgrade cancels the upgrades still waiting in
  its batch, so a bad release reaches one instance only.
- Waiting jobs can be cancelled one by one or per batch. Failed, skipped and cancelled jobs can
  be retried.
- A job cut off by a panel restart is marked failed with a note, not run again, because the
  instance's state is unknown.

The queue is kept in `DATA_DIR/queue.json` (the newest 200 entries).

## API

All routes are under `/api` and need an owner unless the access policy says otherwise.

| Route | Does |
| --- | --- |
| `GET /schedule` | Upcoming runs, windows, instances in maintenance now, queue, rollout and settings |
| `POST /schedule/skip`, `/schedule/unskip` | `{ key }`, for example `restart@2026-12-20` |
| `POST /schedule/reschedule` | `{ key, at }`, `at` in epoch milliseconds |
| `POST /schedule/run` | `{ task }`: `backup`, `upgrade`, `restart`, `resize` or `storage` |
| `GET /automation` | Pacing, limits and the rollout with each watched instance's verdict |
| `POST /automation/settings` | `{ pacing: { batchSize, batchPauseMinutes, quietOnly }, guard: { maxLatencyFactor, maxLatencyMs, maxErrorRate, minSamples, watchMinutes, autoRollback } }`, any subset |
| `POST /rollout/halt`, `/rollout/resume`, `/rollout/next`, `/rollout/rollback` | Rollout controls |
| `POST /maintenance` | `{ uuid, label?, kind: 'once', start: 'now' or ms, hours or end }` or `{ uuid, label?, kind: 'weekly', days: [0-6], startMinute, durationMinutes, timeZone }` |
| `DELETE /maintenance/:id` | Ends or removes a window |
| `GET /queue`, `POST /queue` | `{ action: 'restart' or 'backup' or 'upgrade' or 'resize', uuids, tag? }` |
| `POST /queue/:id/cancel`, `/queue/:id/retry`, `/queue/batch/:batch` | Cancel, retry, cancel a batch |

Release summaries, recommended upgrade windows and Docker cleanup are described in [upkeep.md](upkeep.md).
