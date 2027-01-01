# Rehearsals

A rehearsal tries something on a copy before it is done for real. On an instance's **Code** tab:

- **Test a restore** loads the newest checked backup into an empty backend and compares every table. The result is recorded on the backup as its restore test.
- **Rehearse the upgrade** does that, then starts the newer Convex on the same files and compares every table again.
- **Rehearse a deploy** does that, then deploys the head of the linked branch onto the copy and compares the new code with what the instance runs now.

The instance keeps running. The panel only reads from it: its backup, its functions, its indexes and the names of its settings.

## What a deploy rehearsal tells you

- **Blocks it**: the code does not deploy, or a document does not fit the new schema. The table and field are named. The document is not shown.
- **Look first**: public functions that would be gone, arguments that would become required or stop being accepted, settings the new code reads and the instance does not have, and indexes that would be deleted.
- **Notes**: new functions, indexes and tables.

Through the API, `checks` can name functions to run on the copy after the deploy, with the documents each read: `{ "kind": "deploy", "checks": [{ "name": "stats:recount", "kind": "mutation" }] }`. `as` runs one as the user with that subject.

## Where it runs

The `sandbox` service in `docker-compose.yaml` uses the panel's own image and holds one Convex backend at a time.

- It has **no network** (`network_mode: none`). The panel reaches it through sockets in a folder both share. Crons and actions in the copied app can start, but no email, push or request can leave.
- Its environment is emptied when it starts, because Coolify gives every container the application's variables. The app's settings are replaced with stand-ins of the same kind (an address becomes `https://rehearsal.invalid`), never the real values.
- The copy is deleted after each run, when the panel starts, when the sandbox stops, and after 45 minutes without word from the panel.
- It has its own limits, 2 CPUs and 2 GB, so a rehearsal cannot starve the instances.

The backend program is taken from the published Convex image of exactly the version needed and checked against its digest. The last two versions are kept in the sandbox.

The app's dependencies are installed and its code is bundled in the `builder` container, as for a real deploy ([Operations](operations.md)), so a deploy rehearsal also needs `ALLOW_GIT_DEPLOYS=true`.

## What it cannot tell you

- The copy uses SQLite and local files, not the instance's Postgres and buckets. Speed is only a rough guide.
- Files are only copied when the backup includes them.
- Anything that needs another service fails in the copy, by design. Node packages that Convex installs while deploying (`externalPackages`) need the network, so such a deploy cannot be rehearsed.
- An upgrade rehearsal does not run the app's functions.
