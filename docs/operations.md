# Operations reference

## Deploy (on the Coolify server)

1. Put this folder in a git repo and add it to Coolify as a Docker Compose application
   (`docker-compose.yaml`), with a domain on port 3000.
2. Set the environment variables:

| Variable | Needed | What it is |
|---|---|---|
| `PANEL_PASSWORD` | unless an identity provider is set | At least 16 characters. The page asks for it. |
| `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` | no | Turns on Cloudflare Access sign-in. See below. |
| `COOLIFY_TOKEN` | yes | Coolify API token with read, read:sensitive, write, deploy and delete. Without delete, the panel cannot delete or rebuild an instance. |
| `COOLIFY_API_URL` | no | Defaults to `http://coolify:8080`, Coolify's own container on its `coolify` network, which the panel joins. |
| `CLOUDFLARE_API_TOKEN` | no | Token with DNS edit on your zones. With it, the panel keeps each instance's two addresses as proxied A records at this server. |
| `SERVER_IP` | no | The server's public IPv4. Detected when unset; set it if the server sends and receives on different addresses. |
| `CLOUDFLARE_PROXIED` | no | `false` creates unproxied records instead. |
| `INSTANCE_AWS_ACCESS_KEY_ID`, `INSTANCE_AWS_SECRET_ACCESS_KEY`, `INSTANCE_S3_ENDPOINT_URL` | no | The panel's own view of the R2 keys, for backups and for reading an instance's storage. Set each to `{{team.R2_ACCESS_KEY_ID}}`, `{{team.R2_SECRET_ACCESS_KEY}}` and `{{team.R2_ENDPOINT_URL}}` so it uses the same Coolify team variables as the instances. |
| `COOLIFY_DESTINATION_UUID` | no | The destination on the default server, for new instances, rebuilds and clones there when it has more than one. Ignored for instances on other servers: set each server's destination on the Servers page instead. |
| `MIGRATION_SOAK_MINUTES` | no | How long a moved instance serves from its new server before the original may be deleted. Defaults to 15. See [servers](servers.md). |
| `MIGRATION_DNS_WAIT_SECONDS` | no | Without a Cloudflare token, how long a move waits for you to change DNS. Defaults to 900. |
| `SERVER_REFRESH_SECONDS` | no | How often the list of Coolify servers is read. Defaults to 60. |
| `PROVISION_PAID`, `HOSTINGER_API_TOKEN`, `HETZNER_API_TOKEN`, `PROVISION_COOLIFY_KEY_UUID` | no | Order servers from a provider and add them to Coolify. Off unless `PROVISION_PAID=true`. See [ordering servers](provisioning.md). |
| `COST_CPU_CORE_MONTH`, `COST_MEMORY_GB_MONTH`, `COST_CURRENCY` | no | Rates for per-instance cost estimates. Default 2.00 a core and 1.00 a GB a month, USD. See [instance costs](provisioning.md#costs). |
| `DOCKER_HOST` | no | Set in `docker-compose.yaml` to a proxy that passes only the Docker calls the panel needs. |
| `DASHBOARD_URL` | no | Public address you gave port 3001. Turns on "Open dashboard". |
| `BACKUP_S3_BUCKET` | no | Bucket for off-site copies of every backup. `BACKUP_S3_ENDPOINT_URL`, `BACKUP_S3_ACCESS_KEY_ID` and `BACKUP_S3_SECRET_ACCESS_KEY` default to the `INSTANCE_` values. |
| `BACKUP_HOUR` | no | Hour (UTC) of the nightly backup. Defaults to `off`. Set 0–23 to enable. |
| `BACKUP_RETENTION_DAYS` | no | How long off-site backups are kept. Defaults to 14; the newest three always stay. |
| `BACKUP_KEEP` | no | Checked backups kept on the server per instance. Defaults to 5. Rollback and safety backups are kept on top. |
| `BACKUP_RETRY_MINUTES` | no | Delays before retrying a failed nightly backup. Defaults to `15,60,240`. |
| `BACKUP_MAX_AGE_HOURS` | no | Alert when an instance's newest good backup is older than this. Defaults to 26. |
| `BACKUP_VERIFY_URL`, `BACKUP_VERIFY_ADMIN_KEY` | no | A disposable Convex backend for restore tests, on its own host name and with its own `INSTANCE_SECRET`. Every test replaces all of its data. The panel refuses a test unless it can prove the backend is not an instance. See [Backups](backups.md#restore-tests). |
| `BACKUP_VERIFY_EVERY_DAYS` | no | Restore-test each instance's newest backup during the nightly run this often. Defaults to 7; 0 turns it off. |
| `EXPORT_LIMIT_MINUTES` | no | A backup is given up when making and downloading the export takes longer than this. Defaults to 120. |
| `RECOVERY_PLAN_MINUTES` | no | How long a checked off-site recovery plan can be approved. Defaults to 60. |
| `CONFIG_BACKUP_KEY` | no | Passphrase of at least 20 characters. Turns on encrypted backups of the panel's own settings and automation policies. Keep a copy off the server. See [configuration backups](config-backup.md). |
| `CONFIG_BACKUP_HOURS` | no | Hours between configuration backups. Defaults to 24; 0 keeps only backups made by hand. |
| `CONFIG_BACKUP_KEEP`, `CONFIG_BACKUP_OFFSITE_KEEP` | no | Configuration backups kept on the server (14) and in `BACKUP_S3_BUCKET` (60). |
| `CONFIG_BACKUP_OFFSITE` | no | Set `false` to keep configuration backups off the bucket. Defaults to on whenever `BACKUP_S3_BUCKET` is set. |
| `ALERT_WEBHOOK_URL` | no | Receives a JSON `{ text, level, instance, time }` for every problem, automatic restart and recovery. Works as a Slack webhook; for Discord add `/slack` to the webhook URL. |
| `HEARTBEAT_URL` | no | Requested after every successful check round. Point it at a push monitor so you hear about it when the panel itself stops. |
| `IMAGES_KEPT` | no | Earlier images kept per instance for rollback. Defaults to 5. |
| `GITHUB_TOKEN` | no | Fine-grained token with Contents read access, for deploying functions from private repositories. Add Commit statuses and Pull requests write access to let applications post [preview status checks and link comments](applications.md#status-checks-and-link-comments). |
| `AUTOFIX` | no | Set `true` to enable automatic restarts. |

New instances use `compose.local.yaml` by default. R2 and S3 use `compose.template.yaml`. Edit the latter to change the region or bucket names before provisioning.

## What it does on its own

- Checks every instance's `/version` every 30 seconds.
- With `AUTOFIX=true`, restarts an instance through Coolify after 3 failed checks, at most 3 times an hour.
- Flags a missing `INSTANCE_SECRET`, a localhost origin, and an admin key the backend rejects.
- Before an upgrade, exports a backup to `/data/backups/<service uuid>/` and keeps the last 5.
- Rolls an instance back to the image it ran before if it does not come back after an upgrade (without
  Docker access, to its previous tag).
- Downloads the new image before any instance restarts, when it has Docker access (the
  proxy in `docker-compose.yaml`). A tag that does not exist stops the run before anything is touched.
- "Upgrade all" goes one instance at a time, skips instances it cannot back up, and stops at the
  first failure.

## Sign-in with Cloudflare Access

1. In Cloudflare Zero Trust, add a self-hosted Access application for the panel's hostname and
   give it a policy for the people who may use it.
2. Copy the application's Audience (AUD) tag into `CF_ACCESS_AUD`, and your team domain
   (`yourteam.cloudflareaccess.com`, or just `yourteam`) into `CF_ACCESS_TEAM_DOMAIN`.

The panel then accepts only requests carrying a token Cloudflare signed for that application,
and checks the signature, audience, issuer and expiry on every request. The password is no
longer accepted, so `PANEL_PASSWORD` can be removed. Jobs and restarts record who started them.

## Setup check

The Setup tab tests each thing the panel depends on: Coolify and its token, the key generator
and CLI, Docker access and container names, the Cloudflare token, instance storage, off-site
backups, the dashboard, sign-in, alerts and disk space. Run it after the first deploy.

## Backups

Every backup is a Convex export with file storage, read back in full and recorded with its checksum before it
counts. With a backup hour set, one runs nightly, and a failed one is retried per instance after 15 minutes, 1 hour
and 4 hours. The panel also backs up before an upgrade, rollback, rebuild and restore. With `BACKUP_S3_BUCKET` set,
each is copied off the server and read back from there. A restore or data rollback stops unless a checked safety
backup is taken first, and compares every table afterwards. See [Backups and recovery](backups.md) for retention,
age alerts, restore tests and off-site recovery.

## Dashboard

The image bundles Convex's own dashboard and serves it on port 3001. Give that port a domain in
Coolify and set `DASHBOARD_URL` to it. "Open dashboard" then opens it signed in to that instance:
the panel issues a link that works once within a minute, which becomes a 12-hour session cookie
on the dashboard's address. Opening a second instance in the same browser switches the session.

Set `DASHBOARD_AUTO_UPDATE=true` to enable updates. Every `UPDATE_CHECK_HOURS` it asks GitHub for
the newest Convex release and, when that has a newer `dashboard.zip`, downloads it into
`DATA_DIR/dashboard` and serves it from then on. No image rebuild is needed. Setup shows the
version in use and has a button to update right away. A broken download is not installed, and the
version before the current one is kept. The copy built into the image is only used until the first
download.

Instances do not need their own dashboard containers: the fleet's one opens any of them.

## Resource use and settings

With Docker access, each instance shows memory and CPU for its backend and Postgres containers,
and the server strip shows memory in use, how much is not yet promised to an instance by limits,
and disk space. An alert goes out when the disk passes 90%.

An instance's Settings tab renames it and changes CPU and memory limits (which restarts it). Its
Environment tab edits the variables its Convex functions read, and its Logs tab shows the backend log.

## Automation

The Automation button holds the two schedules below, which start during the quiet hour you choose. It also
holds settings for applying known fixes, sizing memory and CPU, weekly bucket cleanup, and
[Back up more often](backups.md#more-often-than-nightly), which runs on its own interval at any hour.

- **Automatic upgrades.** When the registry's `latest` moves, one instance (the canary) is backed
  up and upgraded first. If it is still healthy on the new image after the wait you set, the rest
  follow in batches. A failure returns that instance to its previous image and stops upgrades
  to that image; the next image is tried fresh. Instances pinned by a manual rollback are skipped.
  With no canary, the first instance plays that part and the rest follow in batches. Needs Docker access.
- **Nightly restarts** for the instances you tick, because Convex holds memory until restarted.

Rollouts go in paced batches on the exact image the canary tested and stop on rising latency or failed checks. Maintenance windows, skipping or moving one run, and the job queue are on the Schedule page. See [Schedule, rollouts and the job queue](automation.md).

## Clone

"Clone" in an instance's ⋯ menu makes a second instance from it: same limits, a copy of its data,
files and environment variables, and its own secret, database and addresses. The source keeps
running. The copy has no functions until you deploy to it.

## Deploying functions

Functions can also be deployed from your project. An instance's Code tab gives the exact command, or the `.env.local` lines. For GitHub Actions and other CI, see [Deploy from CI](ci-deploys.md).

## Storage

Convex never deletes function packages or search index files it has replaced, so each instance's
bucket folder only grows. The optional cleanup schedule works as follows.

- Every 7 days, in the quiet hour, it asks each running instance's database which files it
  mentions, and moves every package and search file that is not mentioned into a `_fleet-trash/`
  folder in the same bucket. Files newer than 48 hours and all uploaded user files are left alone.
- Trash older than 7 days is deleted for good. Until then "Restore" on the Storage tab puts every
  file back.
- It refuses to move anything if the database lists no files, or if it cannot tell which single
  folder is the instance's own.
- "Clean now" on the Storage tab runs it at once. The switch is under Automation.

Database reads require the optional exec proxy configuration. The proxy can restrict container paths but cannot enforce which command runs. The Storage tab also scans the buckets and lists every
folder with its size and owner; a folder that belongs to no instance can be deleted once every
instance's folder is known and nothing has written to it for 7 days (`STORAGE_QUIET_DAYS`). The
panel cannot see instances on other servers that share the buckets.

## Updates

Every 6 hours the panel reads which commit the registry's `latest` tag points at, without
downloading the image. Instances on an older image get an "Update" badge, and the upgrade dialog
lists the commits between what runs and what is available. Convex publishes no release notes for
these images, so the list is the commit history; "Likely to matter" is a keyword match.

## If the panel restarts mid-job

Jobs are saved to disk. A job that was running is marked failed with an "Interrupted" line. A
rebuild that had already stopped the old copy is undone on start: the new copy is deleted and the
old one started again. If Coolify will not delete a new copy, the job names it, no other rebuild
starts, and the panel tries the delete again at its next start.

## Certificates behind Cloudflare Access

Coolify gets the origin certificate from Let's Encrypt over HTTP. Access answers that validation
request with its sign-in page, so the certificate is never issued and Cloudflare shows error 526
when the zone's SSL mode is Full (strict). Add a second Access application for the path
`/.well-known/acme-challenge` on each panel hostname with a Bypass policy for Everyone, then
redeploy.

## DNS

With a Cloudflare token set, creating an instance and "Domains" both make each address one
proxied A record at the server, so Cloudflare forwards it to Coolify's proxy. A record with the
wrong address or with the proxy off is corrected. A wildcard that leads to the server is enough: no
record is made beside it, and a wildcard is never changed or removed. An address that has other record types or
several records is left alone and reported. Every instance's records are re-checked about once
an hour; a mismatch shows as a problem with a "Fix DNS" button, which does not restart anything.
With several servers, records lead to the server each instance runs on. See [servers](servers.md).

### Removing records

Deleting an instance, or dropping one of its domains, offers to remove the DNS records too, and
lists them first. A deleted preview takes its records with it. A record is only removed when all of
this holds, checked again right before:

- the panel made it, which the note "... on Coolify (Camberdock)" on the record shows,
  or "<name of the instance> on Coolify" on older ones,
- it is the only record of that name and leads to the server of the instance,
- no other instance or Coolify service uses the name.

Anything else stays and is named. A domain change that is put back removes nothing.

## Deploying functions from git

An instance's Code tab links it to a GitHub repository, branch and folder. "Deploy" downloads
that commit, installs it with the project's own lockfile, runs a dry run, and deploys with the
project's own Convex CLI version. A deploy that would delete an index is refused unless "Allow
index deletions" is ticked. Every deploy is recorded with its commit, and any earlier one can be
redeployed. With "Deploy every new commit" on, the branch is checked every 2 minutes
(`GIT_POLL_SECONDS`); this starts after the first deploy from the panel and never deletes an index.

Enable `ALLOW_GIT_DEPLOYS=true` only for trusted projects. Installing and bundling run in the `builder` container. It has no network of its own, none of the panel's secrets and a read-only file system, and the code in it runs as a user without rights. It reaches public addresses over HTTPS and the one instance it deploys to, both through the panel, but nothing on the server or in a private network. It holds that instance's admin key while it deploys, as the code then runs there anyway. Each build ends the container, so nothing carries over to the next. A panel without that container refuses to deploy from a repository. The code still becomes part of your instance, so link only repositories you trust with its data. Private repositories need `GITHUB_TOKEN`: a fine-grained token with read access to
"Contents" on those repositories.

## Layout

A sidebar lists the pages (Instances, Applications, Servers, Functions, Monitoring, Protection,
Schedule, Storage, Jobs, Activity, Setup) and every instance with its
status. On a phone it slides in from the menu button. Each instance has its own page with tabs for
Overview, Functions, Code, Backups, Environment, Logs and Settings, and every page has its own address, so
links, Back and bookmarks work. Problems and a waiting rebuild show above the tabs with the button
that fixes them.

A job reports back when it ends, on whatever page you are, with a link to its log. Logs follow new
lines every 5 seconds and filter by text, errors or warnings. The Environment tab takes a pasted
`.env` file and shows what it adds and changes before saving. A quoted value may span several lines.
If a line cannot be read for certain, it says which one and saves nothing until it is fixed. Light or dark follows the system until
you pick one. On a phone, "Add to Home Screen" installs the panel with the Camberdock icon, and it opens
full screen. The health bar is saved, so it is still there after the panel restarts.

## Known fixes, applied automatically

Problems the panel knows how to fix are fixed without asking (Automation, "Apply known fixes
automatically"; on by default when `AUTOFIX` is on):

- Cloudflare R2 uploads: the equal-part setting is added at once when uploads already fail, or at
  the quiet hour before they do, since it restarts the instance.
- DNS: a missing record is created. A wrong record is corrected only when the instance has stopped
  answering, because one pointing elsewhere while it works may be deliberate. CNAMEs and hosts
  with several records are never changed.
- Each fix is tried at most once a day per instance. If the problem is still there afterwards, the
  issue says so and waits for you, and the attempt is in Activity.

Set `AUTO_PIN=true` to enable discovery-time pinning.

## R2 keys in one place

The R2 keys live once, in Coolify team variables (Shared Variables, Team): `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY` and `R2_ENDPOINT_URL`. New object-backed instances refer to them instead of keeping a
copy: its `AWS_ACCESS_KEY_ID` is `{{team.R2_ACCESS_KEY_ID}}`, and so on. Changing a key in Coolify
changes it everywhere, from each instance's next restart.

- A new object-backed instance gets the references, never the values. Creating one is refused while any of the
  three team variables is missing, since Convex cannot move an existing deployment to other
  storage later.
- A clone or a storage rebuild keeps the source's references.
- Setup warns about any instance that still keeps its own copy of the keys.

## Automatic sizing

Each instance's memory and CPU limits follow what it uses. The panel reads the backend and Postgres
containers separately every check, keeping the memory the kernel cannot reclaim (page cache does
not count) and how often the CPU limit held a container back.

- Memory goes up at once when a container runs out (killed, or restarted on its own right after
  running at its limit), or stays above 90% of its limit for 15 minutes.
- Memory goes up ahead of time, at the quiet hour, when its daily peak is climbing toward the
  limit fast enough to reach it within 3 days.
- Memory comes down at the quiet hour once a full week of readings is in, with some on every day, to
  1.5 times the busiest moment of that week, if that saves at least 512 MB and 40%.
- CPU goes up when the limit holds a container back a quarter of the time for 15 minutes. It never
  comes down: unused CPU is shared by every container anyway.
- Floors are 1 GB and 1 core for the backend, 512 MB and half a core for Postgres. The backend gets
  at most half the server's memory, Postgres a quarter, and all limits together stay 1.5 GB under
  the server's memory unless an instance ran out. These shares only limit raises: a higher limit set
  by hand is not lowered to fit them.
- Every change restarts the instance once and is undone if it does not come back. Limits set by
  hand are left alone for a week. After 3 automatic changes in a day, the next waits for you.

The fleet mode is in Automation: change automatically, suggest changes (the default), or off. Each
instance can override it in its Settings tab. Suggestions show on the instance's Overview with the
reason and an Apply button; one that cannot wait also shows as a warning at the top. The rules
live in `sizing.ts`, with tests in `tests/sizing.test.ts`.

## Live updates, search and trends

The page receives changes as they happen over a server-sent event stream, and falls back to
polling while it reconnects. ⌘K (Ctrl+K) searches instances and actions. Each instance keeps 7
days of response time, memory, CPU and database size, sampled every 5 minutes.

## Pinned images

A restart recreates the container from whatever the image tag points at, so an instance on
`latest` moves to the newest image on any restart, including one from Coolify itself. With `AUTO_PIN=true`, the panel
pins every running instance to the exact image it runs: the compose file reads
`${CONVEX_TAG}` and `CONVEX_TAG` is the image's git commit, which Convex also publishes as a
tag. Restarts, limit changes, domain changes and automatic healing keep the version; only an
upgrade moves it. An instance you roll back by hand is also held there by automatic upgrades
until you upgrade it.

## Deeper health checks

Every 5 minutes (`LOG_CHECK_SECONDS`) the panel reads each backend's recent log and raises a
problem, with an alert, for search or vector indexes that cannot load, uploads rejected by
Cloudflare R2, failing backups, and files missing from storage. An instance on R2 without
`STORAGE_MAX_INTERMEDIATE_PART_SIZE` gets a warning before anything fails; "Apply fix" adds the
setting and restarts it.

Opt-in certificate, HTTP action, WebSocket, database, object storage and restart-loop checks, a
disk forecast, Slack, Discord and email alerts and a daily digest are described in
[Monitoring and notifications](monitoring.md).

## Rollback

Needs Docker access (the proxy in `docker-compose.yaml`). While an instance answers, the panel records the exact image it runs
(the git commit from the image label) and adds a local `fleet-<id>` tag so that image stays on the
server when a newer one is pulled under the same tag, such as `latest`.

- A failed upgrade returns the instance to that exact image, not to the tag it came from.
- "Roll back" in an instance's ⋯ menu lists the last 5 images that worked there. Going back is a
  restart with no download. If the image was cleaned off the server, it is fetched again by commit.
- Optionally restores the data backup taken while that image was last running.
- "Upgrade all" leaves an instance alone when it already runs the image the tag points at.
- Images are recorded however the change happened, including a pull from Coolify's own UI.

An older backend may not open data written by a newer one. If the instance does not come back
on the older image, it is returned to what it ran before.

## Restarts and stops

Every restart, stop and start is followed to its end, whoever asked: a person, a job such as an
upgrade, or the panel itself. Until the instance answers again, or Coolify has stopped it, the
dashboard shows it as restarting, stopping or starting with the name of who asked. For that time it
is not counted as down and automatic repair leaves it alone. After 5 minutes without an answer it
counts as down again.

"Stop" is in the menu of an instance. It is refused while a job works on the instance.

A job says how long it usually takes once it has finished twice on the same instance, or three times
on any. The panel keeps the last 7 durations.

One stopped or started in Coolify itself shows as "outside the panel" and is noted under Activity.
A restart outside the panel, which can also be a crash, needs Docker access to be seen.

## Domains

"Domains" in an instance's Settings tab ties it to two addresses in one step: it creates the Cloudflare
DNS records (when configured), routes them in Coolify to ports 3210 and 3211, sets
`CONVEX_CLOUD_ORIGIN` and `CONVEX_SITE_ORIGIN` to match, and restarts the instance. If the
instance does not answer at the new address, the previous addresses are put back.

### More than one domain

"Add a domain" leads further domains to the same instance, each to the API or to HTTP actions. They
share its data. The two main addresses keep their role: Convex puts them in file links and uses the
site address as the issuer of sign-in tokens, whichever domain a visitor came through.

- Only Coolify keeps the list, so a domain added there shows up in the panel, and every change made
  here keeps what is there.
- A new domain must be active in the Cloudflare account of the panel's token. One that is pending is
  refused, because anybody can add a name they do not own. Its DNS record is made for you. Without a
  token any domain is taken, and you point it at the server yourself.
- "Test domains" goes the way an app does: the domain is in Cloudflare, its record leads to the
  server, HTTPS works, the right part of the backend answers, and a live connection opens. No key is
  sent. The same test runs after every change, and its result is in the job log.
- A domain that does not answer yet does not undo the change. The panel looks every 5 minutes and
  says so when one stops reaching the instance.
- "Make main" swaps a domain with the main one. Nothing stops working that way.
- A rebuild keeps extra domains and a clone does not take them over. A move to another server is
  refused until they are removed.
- Wake on request only covers the main addresses.

## Rebuild storage

Convex never deletes old function packages or replaced search index files, so each instance's
bucket folders only grow. "Rebuild storage" moves an instance to a fresh folder. It is offered for
instances that use S3 or R2, and needs a Coolify token that may delete:

1. Exports data and files, saves the Convex environment variables, and finds the instance's
   bucket folder by matching its own export object byte for byte.
2. Stops the old copy and clones the Coolify service with an empty database, on the same
   addresses and with the same admin key.
3. Imports the export. You then run `npx convex deploy` from your project.
4. "Finish" deletes the old copy and every object in the old folder. It refuses if anything was
   written to that folder after the old copy stopped. "Undo" puts the old copy back instead.
   Once Finish has deleted the old copy, or Coolify may still be deleting it, there is no Undo. If
   only the folder could not be removed, delete it later on the Storage page.

The app is down from step 2 until you deploy. Pending scheduled functions, cron state and writes
made during the export are not carried over.
