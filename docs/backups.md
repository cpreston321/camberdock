# Backups and recovery

Camberdock backs up each instance as a Convex export with file storage. A backup only counts once the panel has read it back in full. Nothing replaces an instance's data until a checked safety backup of what is there now exists.

## What every backup goes through

1. `convex export` writes the archive to `/data/backups/<service uuid>/` under a `.part.zip` name. It gets its real name once it has passed the next step. What a panel restart leaves half written is removed at the next start and never counts as a backup.
2. The panel reads the whole zip back: the directory, every entry's CRC and size, and every JSONL line. An export that fails this is deleted and the backup fails. It is never listed and never pushes a good backup out.
3. A manifest is written next to it (`<name>.zip.json`) with the SHA-256, size, document count per table and the number of stored files.
4. With `BACKUP_S3_BUCKET` set, the archive is uploaded, downloaded again and hashed. A copy that does not match is deleted from the bucket. The manifest is uploaded beside it.

When only the upload fails, the checked backup stays on the server and counts as a good backup. The panel uploads that same file again every 15 minutes until it is in the bucket and reads back the same, without a new export. The waiting upload is stored in `/data/protection.json`, so it survives a panel restart. A newer full backup whose upload works replaces it, and the file waiting for upload is kept out of retention meanwhile. A backup without file storage never replaces or clears a waiting full backup's upload, whether its own upload works or fails, and leaves that upload's retry time as it was. Its own failed upload is then not retried. The first failure records a warning. A backup started by hand or before an upgrade still fails, so you see it, but its upload is retried the same way. Nightly, retry and interval runs count it as done and start no retry of the export.

The Backups tab of an instance shows for each backup how it was made (by hand, nightly, retry, safety, before upgrade) and whether it is checked, damaged, off-site and checked, or restore tested. Older backups made before these checks show "Not checked" until you press Check.

## Nightly backups and retries

Set `BACKUP_HOUR` to a UTC hour from 0 to 23. When an instance's nightly backup fails, only that instance is tried again 15 minutes later, then 1 hour, then 4 hours after each further failure. After the third retry fails the panel sends an error alert and leaves it for you. The schedule is stored in `/data/protection.json`, so a panel restart does not lose a waiting retry. `BACKUP_RETRY_MINUTES` changes the delays, for example `15,60,240`.

A nightly run saves the list of instances it still has to back up in `/data/protection.json` before it starts, and removes each one once it is backed up, failed (and given a retry) or skipped. If the panel restarts part way through, it resumes with the instances still on that list once discovery has read the fleet. An instance with a checked backup made after the run started is not backed up again, and its retry schedule is left alone. While an instance waits to be resumed, its own retry does not run separately. The run is not resumed, and an event names the instances it did not reach, when that day's run was skipped or moved on the Schedule page afterwards, when `BACKUP_HOUR` is now off, or when the next regular run is due at that moment anyway. Runs started with Run now or moved to another time resume regardless of `BACKUP_HOUR`.

## More often than nightly

Under Automation, "Back up more often" gives an instance its own interval: every 1, 2, 3, 4, 6, 8 or 12 hours. The panel starts a backup when the newest good full backup is older than that. A backup without file storage, such as a data-only backup from the job queue, does not count, so it never postpones a full one. It goes through the same checks and off-site copy as any other backup, and shows as "Scheduled" in the Backups tab. A failed one is tried again 15 minutes later. Nothing is started while another job runs, during a maintenance window, or while the instance is stopped or being moved. The nightly backup still runs for every instance.

## Age alerts

When the newest good full backup of a running instance is older than `BACKUP_MAX_AGE_HOURS` (26 by default) the panel records an error and sends it to `ALERT_WEBHOOK_URL`. An instance backed up more often than nightly is held to its own interval: it is stale once it misses one run, after twice its interval (at least one hour more than it), and never later than `BACKUP_MAX_AGE_HOURS`. An instance backed up every 2 hours alerts after 4 hours, one every 12 hours after 24. With off-site backups on, a missing or old checked off-site copy is a warning on the same limit. A new instance gets that long for its first backup, and so does one that has just moved to another server, because its older backups stay under its old UUID. Each alert goes out once, and once more when backups are current again. Stopped instances are ignored.

## Next backup

The Protection page shows the next backup of each instance as the earliest of its own interval, a waiting retry and the nightly run. The nightly run follows the Schedule page: a skipped night is passed over, a moved one counts at its new time, and a run that already happened today moves it to tomorrow. A failed interval backup shows 15 minutes after it failed.

Each instance also shows three facts on their own, because each can fail without the others:

- **Local**: the newest good full backup on this server, and whether it is checked.
- **Off-site**: when the newest full backup was downloaded from the bucket again and matched its checksum, or when a failed upload is tried next.
- **Restore test**: when the newest restore test ran and whether it passed.

## Retention

The panel keeps the newest `BACKUP_KEEP` (5) checked backups on the server. Damaged ones do not count towards that number. Some backups are kept beyond it:

- the backup an image rollback would restore,
- the newest checked backup,
- the newest checked full backup, even when newer backups without file storage fill `BACKUP_KEEP`,
- the newest safety backup, which undoes the latest restore,
- any backup a running job is restoring or checking,
- a backup whose off-site upload is waiting for a retry.

Off-site, the newest three always stay. Every copy stays for 2 days. After that only the newest copy of each day stays, until `BACKUP_RETENTION_DAYS` (14). When that copy has no file storage, the day's newest full copy stays as well. The newest full copy always stays, however old. Copies a rollback needs are kept regardless.

Removing older copies happens after a backup is checked and uploaded. If that fails, the job log says so and the backup still counts as good. The next backup tries again.

## Restoring

Open the instance's Backups tab, press Restore and type the instance name. The panel then:

1. fetches the backup from the bucket if it is no longer on the server,
2. checks its SHA-256 against the manifest and reads it back in full,
3. takes a safety backup of the current data and checks it. If the instance is not answering or the safety backup fails, it stops and nothing is changed,
4. imports the backup with `--replace-all`,
5. exports the instance again and compares the document count of every table with the backup.

If step 5 finds a difference, the job fails and names the safety backup that holds the data from before. Functions and environment variables are not part of a backup. Deploy and set them separately.

An image rollback that also restores data follows the same rules. A rollback without data needs a safety backup when the instance is answering. If it is not answering, the API refuses unless the request sends `withoutSafetyBackup: true`.

## Restore tests

Press Check on a backup to read it back in full and compare it with its checksum. To also test a real restore, run a separate, disposable Convex backend and set `BACKUP_VERIFY_URL` and `BACKUP_VERIFY_ADMIN_KEY`. Check then imports the backup there, exports it again and compares every table. With `BACKUP_VERIFY_EVERY_DAYS` (7) above zero, the nightly run also restore-tests each instance's newest checked backup when its last test is older than that. Never point the test backend at data you want to keep: every test replaces all of it.

The test backend must be provably separate from the fleet. Give it its own host name and its own `INSTANCE_SECRET`. The panel refuses a restore test, and imports nothing, when:

- `BACKUP_VERIFY_URL` is not a plain `https://` or `http://` address, or holds a user name, password, query or fragment,
- its host name is one an instance uses, on any port. Case and a trailing dot do not matter,
- `BACKUP_VERIFY_ADMIN_KEY` names the same instance name as an instance, unless that is the shared default `convex-self-hosted`.

Right before every import it also checks with the backends themselves. It lists every Convex backend in Coolify, including the stopped old copy of a rebuild and the source of a move, and asks each one through `/api/check_admin_key`:

- the test backend must accept `BACKUP_VERIFY_ADMIN_KEY`,
- no instance may accept `BACKUP_VERIFY_ADMIN_KEY`, and the test backend may not accept any instance's admin key. Either would mean the test backend is that instance under another address, or a copy sharing its secret,
- for every instance, one side must explicitly reject the other's key. An instance that is down and has no known `INSTANCE_SECRET` cannot be ruled out, so restore tests stop until it answers or its secret is visible.

A refused test fails the job and is logged as an error. It does not change the backup's last restore test result, because nothing was tested. If Coolify cannot be read, the test is refused too.

## Off-site recovery

Use this when the server, its disk or the instance is gone. The Protection page lists every folder in the backup bucket, including instances that are no longer in the fleet.

1. Choose a backup and the instance to restore into. Create an empty instance first if the original is gone.
2. Download and check. The panel downloads it into `/data/recovery/`, compares it with the recorded checksum and reads it back in full. Nothing changes on the instance.
3. Approve. The plan shows the checksum result and the tables, documents and files it holds. Approval needs the box ticked and the instance name typed, and a backup with no recorded checksum needs that accepted separately. A plan expires after `RECOVERY_PLAN_MINUTES` (60) and must then be prepared again.
4. The restore runs as above: the file is hashed again, a safety backup is taken, the data is replaced and every table is compared. The downloaded file is deleted afterwards.

A plan cut off by a panel restart is marked failed and never resumes on its own. A plan that fails or expires deletes its download.

## API

| Method and path | Purpose |
| --- | --- |
| `GET /api/protection` | Per instance: schedule and next time, retry and waiting upload, newest good backup, newest checked off-site copy, newest restore test, and age with its limit |
| `POST /api/instances/:uuid/backups/:name/verify` | Check a backup, and restore-test it if a test backend is set |
| `GET /api/protection/offsite` | Every backup folder in the bucket |
| `GET /api/protection/recovery` | Recovery plans, newest first |
| `POST /api/protection/recovery` | `{ source, name, target }`: download and check, no changes |
| `POST /api/protection/recovery/:id/approve` | `{ approve: true, confirm: "<target name>", acceptMissingChecksum? }` |
| `DELETE /api/protection/recovery/:id` | Cancel a plan and delete its download |

## What a backup does not cover

Protect the instance secret (`INSTANCE_SECRET` in Coolify) on its own. The panel's settings and automation policies have their own encrypted backup: see [configuration backups](config-backup.md). Practice a recovery on a disposable instance before you need one.

Off-site cleanup leaves archives with missing or unreadable manifests untouched. They cannot displace a confirmed full backup. Review legacy archives manually if they have no manifest.
