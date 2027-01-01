# Configuration backups and fleet recovery

Instance backups hold each instance's data. This page covers the panel itself: its automation policies, schedules, maintenance windows, applications, monitoring channels, server settings and API tokens. Lose `/data` without one and a replacement panel starts empty, with nothing scheduled and nothing it knows about your fleet.

Configuration backups use encryption by default when a key is set.
Set `CONFIG_BACKUP_PLAINTEXT=true` to enable unencrypted JSON backups explicitly, even when a key is present. This applies to local and off-site copies. Keep storage private. Anyone with read access can see fleet metadata and settings. Checksums detect corruption but cannot authenticate a file. Restore only trusted files. Plaintext copies omit monitoring configuration and API tokens. Reconfigure those separately after recovery.

Set the same flag when verifying or restoring a plaintext file. For earlier encrypted files, supply `--key-file` to override plaintext mode. Changing modes creates a new backup at the next scheduler tick. Existing copies age out under normal retention.

A configuration backup is a single file. It never holds instance data, a secret value from the panel's environment, or any work that was running or waiting to run.

## Turn it on

1. Make a passphrase of at least 20 characters, for example `openssl rand -base64 30`. Store it in your password manager. It is the only way to open a backup, and it is not in the backup.
2. Set `CONFIG_BACKUP_KEY` on the panel and redeploy.

The panel then backs up its configuration every `CONFIG_BACKUP_HOURS` (24) into `/data/config-backups/` and keeps the newest `CONFIG_BACKUP_KEEP` (14). The first one runs a minute after start, once the fleet is discovered. With `BACKUP_S3_BUCKET` set it also copies each one to `camberdock-config/` in that bucket, downloads it again and compares the checksum. A copy that does not match is deleted and the backup fails. The bucket keeps the newest `CONFIG_BACKUP_OFFSITE_KEEP` (60). Set `CONFIG_BACKUP_OFFSITE=false` to keep them on the server only.

A backup counts only once it decrypts again from disk and every file in it matches its checksum. A file that is there but cannot be read fails the backup. A failed backup is tried again after an hour. Each success or failure is recorded as an event, and a failure is sent like any other error alert.

| Method and path | Purpose |
| --- | --- |
| `GET /api/config-backup` | Whether it is on, the newest backup, the last error and the files on the server |
| `POST /api/config-backup` | Back up now |

Both need the owner role.

## What is in a backup

| Kept | Left out |
| --- | --- |
| Automation policy, rollout pacing and guard, skipped and moved runs | The job queue, a rollout in progress, a rebuild journal, moves between servers |
| Maintenance windows, sizing mode per instance, held versions | Backup retries and a nightly run in progress, recovery plans, recent jobs |
| Git sources, storage folder per instance, server settings | Health and metric history, events, the audit log, storage scans |
| Applications and templates, monitoring checks and channels, memory alert settings | Instance backups and downloads, the setup wizard's saved values |
| API tokens, as hashes | Every secret value in the environment |
| Which images and code each instance ran | Files this version does not recognise. They are named in the backup, so you notice |

It also records the instances (name, uuid, address, image tag), the newest checked backup of each and whether it was copied off-site, the panel's non-secret settings such as `BACKUP_HOUR` and `COOLIFY_API_URL`, and which secrets were set. Secret values like `COOLIFY_TOKEN`, `PANEL_PASSWORD`, the bucket keys, `ALERT_WEBHOOK_URL`, `AUTO_WAKE_SECRET`, the Hetzner and Hostinger tokens, `HOSTINGER_PAYMENT_METHOD_ID` and `CONFIG_BACKUP_KEY` itself are never written.

Monitoring webhook addresses and API token hashes are inside the encrypted part, because the panel needs them to work after a restore. Nothing outside it says more than when the backup was made.

### The file format

`SBCFG\x01`, a 4-byte header length, a JSON header and then AES-256-GCM ciphertext of the gzipped bundle. The key comes from the passphrase through scrypt (N=2^15, r=8, p=1) with a fresh salt for every file. The header is authenticated too, so changing any byte of the file makes it fail to open. A short check value in the header tells a wrong passphrase apart from a damaged file without revealing the passphrase.

## The command-line tool

It runs on the host against a data directory, or inside the image:

```sh
docker run --rm -v camberdock_panel-data:/data -e CONFIG_BACKUP_KEY ghcr.io/cpreston321/camberdock bun server/cli/config-backup.ts <command>
```

`camberdock_panel-data` is the volume `install.sh` creates. A Coolify application or a Compose checkout names it differently, so look it up with `docker volume ls` first. Docker creates an empty volume for a name that does not exist, and the command then works on nothing without saying so.

From a checkout use `bun scripts/config-backup.ts <command>`. The passphrase comes from `CONFIG_BACKUP_KEY` or `--key-file`, never from the command line, so it stays out of your shell history.

| Command | What it does |
| --- | --- |
| `export [--out <file>]` | Back up `DATA_DIR` now. Run offline, it knows only the instances that have backups |
| `verify <file>` | Decrypt and check every file |
| `inspect <file>` | File names, counts and which secrets were set. No contents |
| `offsite list`, `offsite fetch <name\|latest>` | List or download from `BACKUP_S3_BUCKET`, then check it |
| `env <file>` | A starting `.env` for a replacement panel |
| `guide <file>` | The recovery steps below, filled in for this fleet |
| `map <file> [--out map.json]` | Match old instances to new Coolify services by name |
| `restore <file> [--map map.json] [--skip-tokens] [--apply]` | Show what a restore would do; `--apply` does it |
| `resume` | Turn held automation back on after a restore |

## Restore safely

A restore only runs while the panel is stopped. The panel touches `/data/config-backups/.panel-alive` every minute, and `restore --apply` refuses while that is less than 3 minutes old. Use `--force` only when you are sure no panel uses that directory.

Without `--apply`, `restore` writes nothing and prints the plan. With it:

1. Every file the restore replaces, and every file of work in flight (`queue.json`, `rollout.json`, `rebuild-in-progress.json`, `migrations.json`, `protection.json`, `recovery-plans.json`, `jobs.json`, `fixes.json`, `auto-wake.json`), moves to `/data/pre-restore-<time>/`. Nothing is deleted, and nothing resumes when the panel starts. A rebuild journal left in place would delete a service on start, and a queued job would restart an instance that may not exist. Auto-wake has to be turned on again for each application after a restore.
2. Moved runs whose time has passed are dropped instead of running at once. One-off maintenance windows that ended are dropped. Application runs that had not finished are marked failed.
3. Automation that changes instances on its own is held: automatic upgrades, scheduled restarts, automatic resizing, storage cleanup, automatic fixes, git auto-deploys and pull request previews. Backup schedules and monitoring start immediately. Development sleep and data refresh stay disabled even after `resume`. Confirm the environment identities and allowed fields before enabling them manually.
4. The last storage cleanup is set to now, so cleanup cannot judge bucket folders before the new instances are mapped.
5. `/data/config-restore.json` records what was held and the uuid map.

Once the fleet checks out, stop the panel and run `resume`, or turn each automation back on under Automation. `resume` skips any setting you changed since the restore.

## Recover the fleet on a replacement server

`guide <file>` prints these steps with your instances, folders and newest backups filled in. It also names the secrets to fill in and any settings file the backup does not hold.

1. **Get the backup.** On any machine with the bucket keys: `bun server/cli/config-backup.ts offsite fetch latest`. Without a bucket, use a copy of `/data/config-backups/` you kept elsewhere.
2. **Prepare the server.** Install Coolify, add the server and create the `coolify` network.
3. **Write the environment.** `env <file> > camberdock.env` fills in recorded settings and leaves each secret blank. `AUTOFIX`, `AUTO_PIN`, `ALLOW_GIT_DEPLOYS`, `DASHBOARD_AUTO_UPDATE`, `AUTO_WAKE` and `PROVISION_PAID` start at `false` and `UPKEEP_CLEANUP` at `preview`, with their old value noted. Fill in the secrets from your password manager. Do not start the panel yet.
4. **Recreate the instances** in Coolify with the same names, image tags and domains.
5. **Map them.** With `COOLIFY_API_URL` and `COOLIFY_TOKEN` set, `map <file> --out map.json` pairs old and new services by exact name. Names it cannot match, or that several services share, are listed for you to add by hand as `{ "<old uuid>": "<new uuid>" }`. Settings of an instance left out keep its old uuid, and the panel drops maintenance windows of instances it cannot find.
6. **Restore.** `restore <file> --map map.json`, read the plan, then add `--apply`.
7. **Bring back the data.** Start the panel. Under Protection, off-site recovery lists the bucket folders by old uuid. Restore each into its new instance. Every restore is checked against its checksum and compared table by table, as described in [Backups](backups.md#off-site-recovery). Deploy functions and set each instance's environment variables: neither is part of a backup.
8. **Resume.** When every instance is healthy, stop the panel, run `resume`, set the variables noted in `camberdock.env` back, and start it again.

Practice this once on a spare machine with a copy of a real backup. Steps 1 to 6 change nothing outside the new data directory.
