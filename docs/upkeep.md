# Releases, upgrade windows and Docker cleanup

Three panels at the bottom of the Schedule page. None of them changes an instance on its own.

## Convex releases

Every registry check (`UPDATE_CHECK_HOURS`, default 6) reads the commit behind the backend image's
`latest` tag. A commit not seen before is recorded as a release in `DATA_DIR/releases.json` (the
newest 20) and an Activity entry says so.

Each release gets a summary built from the GitHub comparison with the previous release. The first
release seen is compared with the commit most instances run. Commit titles are sorted into
breaking, migration, security, storage, fix, performance and feature changes. Dashboard commits
are counted but not highlighted.

- **High risk**: a breaking change or a migration. Read the full comparison and take a backup
  you have restored before upgrading.
- **Check first**: a security or storage change.
- **Low risk**: everything else.

The summary reads titles only, and GitHub lists at most 250 commits per comparison. The panel says
when it read fewer than the total, and links the full comparison. A failed comparison (rate limit,
network) is retried at most once an hour. Set `GITHUB_TOKEN` to raise GitHub's rate limit.

**Check now** runs the registry check at once (operator or owner). So does the round arrow on the
Image card of an instance.

Instances may still use Convex's old image name, `ghcr.io/get-convex/convex-backend`, which the
registry no longer serves. Each name in use is asked on its own, so such an instance shows "Updates
unknown" with the reason and the others are checked as usual. When the registry cannot be reached
at all, the panel tries again after 5 minutes.

The Image card links the changes on GitHub between the commit an instance runs and the newest one.
Convex also has a [self-hosted changelog](https://github.com/convex/convex-backend/blob/main/self-hosted/CHANGELOG.md),
but has rarely updated it since September 2025 and points to the commit list instead.

## Recommended upgrade windows

Convex does not report request counts to the panel, so the windows are an estimate from **proxy
signals**, labelled as such in the panel:

| Signal | Weight | Source |
| --- | --- | --- |
| Backend CPU | 50% | Backend container CPU, from the 5-minute metric samples |
| Postgres CPU | 30% | Postgres container CPU, same samples |
| Health probe latency | 20% | The panel's own `/version` probe. Also moves with the network, so it counts least |

Each instance's readings are scaled to its own 95th percentile, so a large instance does not hide a
small one, and a signal that never changes is ignored. The scaled readings are averaged per hour of
the week (UTC) and across instances. The quietest stretches of the chosen length (1 to 4 hours)
that do not overlap are recommended, best first. A stretch needs readings for at least half its
hours.

Limits of the estimate:

- Metric samples are kept for 7 days, so one unusual week shifts the result.
- Heavy crons or scheduled functions look like traffic. Quiet traffic during a big cron looks busy.
- Stopped instances are left out.

Confidence: **high** with 6 or more days and readings for 80% of the week's hours, **medium** with
3 days and 50%, **low** with less. The panel also shows where the current quiet hour ranks among
the 24 hours of the day, and suggests a better one when it ranks below the third quietest. The
quiet hour is changed in Automation, by hand.

## Docker cleanup

Preview only by default. A preview lists what could be removed and everything kept with the
reason. Nothing is removed unless the panel runs with `UPKEEP_CLEANUP=execute`.

Only two kinds of item are ever considered:

- **Convex backend images**: every name the image has must belong to a backend repository the
  fleet uses. An image that also carries any other name is kept.
- **Stopped backend containers**: named by `BACKEND_CONTAINER_TEMPLATE` (default `backend-{uuid}`),
  exited, created or dead, and running a Convex backend image. Postgres containers, volumes,
  networks and other images are never touched.

Kept, with the reason shown:

- Any container that is running, paused or restarting.
- Containers of a service Coolify still has (read fresh from Coolify at every preview and again
  before removal; if Coolify cannot be read, nothing is offered), a fleet instance, a move in
  any state, a rebuild, a recovery plan, an instance held on a rolled-back image, or an instance
  with backups on this server.
- Images any container uses, in any state.
- Images an instance can roll back to, the image a rollout tested, and the previous image of a
  watched upgrade.
- The image of the newest Convex release, and the tags instances start from, including `:latest`.
- Anything created less than `UPKEEP_MIN_AGE_DAYS` days ago (default 14, at least 1).

Removal is blocked while any job runs, while a rollout or rollback is in progress, while the last
fleet read from Coolify failed, and while the fleet is empty.

To remove:

1. **Preview**. The preview is valid for 10 minutes and can be used once.
2. Choose items, type `remove N` (N is the number chosen) and press **Remove**.
3. The panel builds a new plan and removes only items that are still candidates with the same
   fingerprint. Each container is inspected again right before removal. Images are untagged one
   name at a time without force, so Docker refuses if a container picked one up meanwhile.
   Anything that changed is kept and listed.

Removal needs an owner. Previewing needs an operator. Every removal is written to Activity and the
audit log.

## API

| Route | Role | Does |
| --- | --- | --- |
| `GET /api/upkeep?hours=2` | viewer | `{ releases, windows }` |
| `GET /api/upkeep/cleanup` | operator | A new cleanup preview: `planId`, `candidates`, `kept`, `blocked`, `executeEnabled` |
| `POST /api/upkeep/cleanup` | owner | `{ planId, ids, confirm: "remove N" }`. `403` while preview only, `409` for an unknown or expired plan or a running job |
| `POST /api/updates` | operator | Checks the registry now |

These are panel routes. API tokens (`/api/v1`) cannot reach them.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `UPKEEP_CLEANUP` | `preview` | `execute` allows removal after confirmation. Anything else keeps cleanup preview only |
| `UPKEEP_MIN_AGE_DAYS` | `14` | Images and containers younger than this are kept |

The bundled proxy permits inventory reads for previews. Its default DELETE rule only permits fleet rollback tags. Setting `UPKEEP_CLEANUP=execute` does not expand proxy permissions. Other removals require a separately configured Docker proxy that permits those specific paths. A refused deletion appears as skipped. Keep the proxy private to the panel.
