# Upgrades

Back up /data and record the previous image digest and environment before changing Camberdock. Run a single replica. New containers run as UID 1000 and require a writable data volume. Test migration on a fresh isolated host with fake credentials. An old volume may resume real jobs. Roll back by restoring the previous image and its matching data snapshot.

For Convex updates, start with one disposable backend. Verify the backup, dashboard, queries, HTTP actions and file reads before continuing. Docker image rollback does not reverse database changes. Keep an independent data export and review upstream migration guidance. The Schedule page summarizes each new Convex release and suggests quiet windows from proxy load signals ([upkeep.md](upkeep.md)).
