# Applications

An application groups the instances of one project: one production, one development and any number of
pull request previews. The panel provisions them from a template, watches them for drift, compares them,
promotes exact commits between them and removes previews when they are no longer needed.

An application is bookkeeping in the panel (`DATA_DIR/applications.json`). Removing one, or detaching an
environment, never deletes an instance. Only previews are ever deleted, and only by the rules below.

## Defaults that keep production safe

- Every environment is its own Coolify service with its own `INSTANCE_SECRET`, database password,
  database and addresses. Nothing is shared with production except the storage keys every instance reads
  from Coolify team variables.
- No production data or Convex environment variables are copied anywhere unless you name them.
- Templates refuse variables whose names look like secrets (`*_KEY`, `*_KEY_BASE64`, `*_KEY_PEM`, `*APIKey*`,
  `*StripeKey*` and other well known key names, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*SESSION*`, `*AUTH*` but
  not `author`, `*DSN*`, `*WEBHOOK*` and similar), because templates are stored in plain text.
- Copies never go into production.
- Comparisons send variable names and whether they match. Values never leave the server.
- Every change goes through the audit log, like other panel actions.

## Templates

Open **Applications → Templates**. A template sets, for each of production, development and preview:

| Setting | Notes |
|---|---|
| Backend and Postgres CPU and memory | Same format as the New instance form: `2`, `0.5`, `4G`, `512M`. |
| API and site address | Patterns using `{app}`, `{domain}`, `{stage}` (`prod`, `dev`, `pr`) and `{pr}`. Preview patterns must contain `{pr}`. |
| Image tag | `latest` or a pinned tag. |
| Branch and auto-deploy | Production and development only. Previews follow their pull request. |
| First backup | Takes a backup at the end of provisioning, which also proves exports work. |
| Plain variables | Set on every new environment as Convex environment variables. No secrets. |

`Standard` and `Small` are built in. You can edit them (your copy then replaces the built-in one) but not
delete them. A template in use cannot be deleted.

Editing a template does not change existing environments. Each environment shows **The template changed
since this was provisioned** with the differences. **Adopt the template** makes the template its new
baseline. Any difference from what runs then shows as drift you can restore.

## Provisioning in one click

**Applications → New application** asks for a name, the domain the addresses go under, a Coolify project, a
template, and optionally a GitHub repository and the folder holding `convex/`.

**Review plan** checks everything without changing anything: addresses already used by another instance,
Coolify project, storage keys, whether repository deploys are allowed, and whether the chosen server (or
any server, for **Best fit**) can take each environment. With several servers, each environment has its
own **server** choice. See [Servers](servers.md#where-a-new-instance-is-created). It lists each step per
environment, and why any step will be skipped.

**Provision** runs one job with these steps for each chosen environment:

1. **Create**: choose the server again from fresh Coolify data, DNS records pointing at that server (when `CLOUDFLARE_API_TOKEN` is set), the Coolify service on that server and destination, fresh secrets, start, wait until it answers.
2. **Source**: link the repository, branch and folder, with auto-deploy as the template says.
3. **Variables**: set the template's plain variables.
4. **Deploy**: deploy the branch head, with the usual dry run and index deletion guard.
5. **Backup**: take a first backup when the template asks for one.
6. **Verify**: the backend answers, both addresses are HTTPS, the admin key is accepted, DNS points at this
   server (when DNS is managed) and the deployed commit is the one asked for.

The application page shows each step as it runs. If a step fails, fix the cause and press **Run again**.
Steps already done are not repeated: an existing instance is not created twice, and a deploy is skipped if
the instance already runs that commit.

The new service's UUID is saved the moment Coolify creates it, before it is started, and the service is marked
in its Coolify description (`[camberdock:<application>/<stage>]`). If the start fails or the panel stops part
way, **Run again** finishes starting that same service on the server it was created on, and keeps the secrets it already has. If Coolify no
longer has it, it is created again. If the recorded UUID now carries another mark, or two marked services
exist for one environment, the run stops without changing anything and names the services to check. Before an
address is handed out, Coolify's own service list is checked as well as the fleet, so a service that never
started still counts as using its addresses.

Deploy steps need `ALLOW_GIT_DEPLOYS=true` (see [Operations](operations.md)). Without it, leave the
repository empty: the instances are still created, verified and backed up.

### Grouping instances you already run

On an application's **Environments** tab, **Group it** attaches an existing instance as production or
development. Its baseline is what it runs today, so it starts with no drift. Nothing about the instance is
changed.

### Development from production

When an application has production and no development, the **Environments** tab shows **Development from
production** with the plan already worked out. **Create development** starts one job; nothing else is asked.

The new development uses the template's development stage (addresses, branch, auto-deploy, variables) with
these defaults:

- **Size**: the template's development limits, each lowered to production's where production runs smaller.
  Development is never larger than production.
- **Image tag**: the one production runs, so both run the same Convex backend.
- **Code**: the commit production runs, when production has a deploy from the panel. Pick **Head of** the
  development branch to deploy that instead. With auto-deploy on, the next push to that branch replaces it.
- **Backups**: none, since it holds no production data.
- **Server**: best fit, or the one picked.

Nothing that lives in production is carried over:

- **Data**: development starts with empty tables. Use [one-click sync](#one-click-sync) to copy allowed
  fields afterwards.
- **Variables**: none of production's are copied, secret or not. Only the template's plain variables are set,
  and any whose name looks like a credential is left out even if a template file was edited by hand. The plan
  lists production's variable *names* (never values) so you can set development values yourself.
- **Admin key**: development gets its own. Production's is not read.
- **File storage and backups**: nothing is copied.

The plan is checked like any other (addresses, Coolify project, server fit). It also refuses while Coolify
still holds a service marked as this application's development, for example one detached earlier: a new run
would take it over with its old data. Delete it in Coolify, or group it again. If the start stops part way,
the same panel shows **Finish development**, which resumes the recorded service with what it recorded.

## Drift

Each environment is compared with the baseline it was provisioned with:

| Drift | Fix |
|---|---|
| CPU or memory limits | **Restore limits** applies the baseline limits (restarts the instance). |
| Repository, branch, folder or auto-deploy | **Restore repository link**. |
| Image tag or addresses | Change them from the instance page, or accept them. |

`2G` and `2048M` count as equal. **Accept what runs now** makes the running configuration the new baseline.

## Comparing environments

**Compare** shows health, backend version, image tag, deployed commit, branch, limits and last backup side by
side. **Include variables** also lists each Convex environment variable as set, missing or different. Values
are compared on the server and never sent to the browser. A variable Convex marks as secret cannot be read,
so it shows as "set, cannot be compared", and a copy that names it is refused.

## Promoting an exact commit

**Promote** deploys the commit the source environment runs, not its branch head, so the target gets exactly
what was tested. The panel refuses when:

- the commit never deployed successfully to the source,
- the target is a preview, or is not linked to the same repository and folder,
- the target already runs it,
- the target auto-deploys its branch. The branch poller would replace the promoted commit on its next round,
  so turn auto-deploy off for the target first.

A promotion into production takes a backup first unless you untick it. Afterwards the target must answer,
accept its admin key and run the promoted commit. A failed promotion names the commit that ran before; promote
that one to go back. Data and variables are never touched by a promotion. Every promotion is listed under
**History**.

## Development copies

**Copy to dev** copies into a development or preview environment, never production:

- **Tables**: list the source's tables and tick the ones to copy. Each replaces the same table on the target.
  The source is exported without file storage, and only the chosen tables are imported. System tables
  (names starting with `_`) cannot be chosen.
- **Variables**: name them. Names that look like secrets are refused unless you tick the secrets box.

Nothing is selected by default. A copy from production is recorded as a warning in Activity.

A copy runs in this order, and stops at the first problem:

1. **Check**: every chosen table and variable must exist on the source, or nothing starts. The source is then
   exported, the export is read back in full, and every chosen table must be in it.
2. **Back up the target**: a full safety backup of the target, read back before any table is replaced. If it
   cannot be taken, nothing is changed. Skipped when only variables are copied.
3. **Replace tables**, one at a time.
4. **Check the target**: each replaced table must hold the same number of documents as the export.
5. **Variables**, last. If setting them fails, the previous values are put back and new ones removed.

If a step fails, the run names what was already replaced, what was not touched, and the safety backup to
restore on the target to undo it. The failure is also recorded in Activity. The export is a temporary file,
deleted when the copy ends; it is not one of the source's backups.

## Pull request previews

Previews are off until you turn them on in an application's **Previews** tab. Each matching pull request gets
its own instance from the template's preview stage, with an empty database and only the template's plain
variables. It is deployed at the pull request's head commit and redeployed on each new commit. Index
deletions are allowed on previews, because they hold no data worth keeping.

A pull request gets a preview when it is open, comes from a branch of the application's own repository, and
carries the label (default `preview`; empty means every pull request). Pull requests from forks never get a
preview, because their code would run on this server with the preview's admin key. The panel also stops at
**Most previews at once** and lists the pull requests it skipped.

A preview is removed when its pull request closes, loses the label or moves to a fork, or when it sees no new
commit for **Remove after idle hours** (default 72). **Keep 24 hours longer** postpones idle removal. Before
deleting, the panel checks the instance is recorded as a preview of this application; production and
development are never removed by expiry or by **Remove now**.

Removal needs GitHub to say so directly. Each round the panel reads every page of open pull requests, then reads
each previewed pull request on its own. Only that direct read can remove a preview: a pull request missing from
the list is not treated as closed. The panel holds a preview, and changes nothing, when:

- GitHub fails, rate limits, or returns an entry without a number, state, head commit, branch or labels. The
  whole round stops and the **Previews** tab shows the error.
- GitHub does not say which repository the branch is in (for example, a deleted fork).
- The repository has more than 3,000 open pull requests.
- The instance is in a maintenance window.
- Previews are turned off. Existing previews stay until you remove them by hand or turn previews on again.

The **Previews** tab lists every held preview with the reason. A removal is checked again just before it runs,
so a label put back, a new commit, an extension or a new maintenance window in the meantime keeps the preview.

A preview removed for being idle, or by **Remove now**, is not recreated for the same commit. The pull request
gets a preview again after its next commit, or after `POST /applications/:id/previews/resume` with `{ pr }`.
This survives restarts.

A preview's recorded commit changes only after that commit is deployed and passes verification (health, admin
key, addresses and the running commit). A failed deploy is retried after 5, 10 and then 20 minutes, three
attempts in all, then left until the next commit and logged as a warning. The preview keeps serving the last
good commit meanwhile. A preview whose newest commit failed every attempt still counts as idle.

The panel checks pull requests every `GIT_POLL_SECONDS` (default 120) and runs at most one preview job per
round, removals first. Previews need `ALLOW_GIT_DEPLOYS=true` and a `GITHUB_TOKEN` that can read pull
requests on private repositories.

Anyone who can push a branch to the repository and add the label can run code on this server through a
preview. Restrict who can apply the label if that is a concern.

### Status checks and link comments

Both are off until turned on under **Previews → Settings → Post to pull requests**, per application. They
need `GITHUB_TOKEN` with write access to **Commit statuses** and **Pull requests** on the repository (a
fine-grained token, in addition to Contents and Pull requests read).

- **Status check on each commit**: a commit status named `camberdock/preview` on the commit being deployed.
  `pending` while it deploys, then `success` (linking to the preview's HTTP actions address) once it passes
  verification, or `failure` with a prompt to check Camberdock. Deployment errors stay in the panel.
- **Comment with the preview's addresses**: one comment per pull request with the Convex API and HTTP actions
  addresses, the commit it runs and when it is removed if idle. Each deploy edits the same comment. When the
  preview is removed, the comment says so and why. If someone deletes the comment, the next update posts a
  new one.

Comments carry addresses and commits only, never variables or keys. The panel writes to commit statuses and
pull request comments and nothing else; any other GitHub path is refused before a request is made. If GitHub
refuses a post, the deploy carries on: the refusal shows on the preview row and in Activity, and the next
update tries again.

## Sleeping idle development

Off until you turn it on in an application's **Sleep** tab. When on, the panel stops the development
environment once it has been idle for **Idle hours** (default 4), and starts it again when someone presses
**Wake**. Production is never put to sleep, and neither are previews (they expire instead).

Idle means every metric sample the panel took in the window (one every `METRIC_EVERY_SECONDS`, default 300)
has a backend CPU reading at or below **Idle below CPU** (default 5% of one core). CPU is a proxy: a Convex
backend serving requests, running crons or scheduled functions uses CPU, an unused one sits near zero.
Raise the threshold if health checks alone keep it above 5%, lower it if light use goes unnoticed.

CPU is the only signal. Requests, open connections and logins are not counted, so light use (one person
clicking around, an occasional webhook, a client holding a connection open) can stay under the threshold.
Development is then stopped while still in use, and its clients get errors. A sleeping environment does not
start when a request arrives: an owner has to press **Wake**, or start it from the instance page, unless
[auto-wake](auto-wake.md) is set up. Turning sleep on in the **Sleep** tab asks you to confirm this.

The panel keeps it awake, and changes nothing, when:

- any sample in the window is missing, has no CPU reading, or the samples have a gap (for example right after
  a panel restart, a wake, or when the panel cannot read Docker stats),
- code was deployed to it, or it was woken, within the window,
- it is not answering, still provisioning, or Coolify does not say whether it runs,
- it is in a maintenance window or a move, or another job is running,
- Coolify cannot confirm the service carries this environment's mark
  (`[camberdock:<application>/development]`). A grouped instance the panel did not create has no mark, so
  it never sleeps automatically or by **Sleep now**. The same applies when Coolify does not answer, or
  when the instance is recorded in two places.

The **Sleep** tab shows why development is awake after each check.

While asleep or waking, automatic restarts, image pinning on restart, auto-deploys and rollouts leave it
alone, and limits, presets and detaching are refused until it is awake. **Wake** starts the service, waits
until it answers and then lifts the hold. Before starting anything, when it is pressed and again inside the
job, **Wake** checks that Coolify still carries this environment's mark and that the instance is not in a
maintenance window, a move or a waiting rebuild. If any check fails, nothing is started, it stays asleep and
the reason is shown; fix that and press **Wake** again. The panel's own sleep hold never blocks a wake. If the start fails, it stays held and shows why; press **Wake**
again or start it from the instance page. An instance started outside the panel (the instance page or
Coolify) is treated as awake once it answers, at least 10 minutes after it was put to sleep.

Waking needs the same sign-in as every other application route (owners, under `TEAM_ROLES`).

**Estimated savings** adds up, for the last 30 days, the hours asleep and the CPU and memory limits a sleeping
environment no longer reserves. Give a price per CPU hour and per GB hour to see a cost estimate. It is an
estimate of reserved capacity freed, not of a bill: a provider that charges per server saves nothing until
the freed room lets you run more on fewer servers.

## Resource presets

Presets are named CPU and memory limits for the backend and Postgres. **Applications → Templates** lists
them under **Resource presets**, where you can add and edit them. The built-in ones are:

| Preset | Backend | Postgres |
|---|---|---|
| Dev tiny | 0.25 CPU, 512M | 0.25 CPU, 256M |
| Dev small | 0.5 CPU, 1G | 0.5 CPU, 512M |
| Dev standard | 1 CPU, 2G | 0.5 CPU, 1G |
| Production small | 1 CPU, 2G | 0.5 CPU, 1G |
| Production standard | 2 CPU, 4G | 1 CPU, 2G |
| Production large | 4 CPU, 8G | 2 CPU, 4G |

Editing a built-in one keeps your copy; built-ins cannot be deleted. A development preset fits development
and previews, a production preset fits production only. **Apply resource preset** on an environment's menu
applies the limits (which restarts the instance) and makes them its baseline, so they do not show as drift.
Applying one to production asks you to type its name.

## Scheduled refresh from production

Off until you turn it on in an application's **Refresh** tab. It replaces chosen tables on development with
a sanitized copy of production, every **Every hours** (6 to 720, default 24), or when you press
**Sync now** ([one-click sync](#one-click-sync)). The first scheduled run is one interval after you turn it on.

Nothing is kept unless named. List each table with the top-level fields to keep:

```
orders: total, status, items
products: title, price
```

`_id` and `_creationTime` are always kept, so references between refreshed tables still resolve. Every
other field is dropped from each document before it is written anywhere outside the export. A kept field
must hold text, a number, true/false or null. If any document holds an object or a list in a kept field
(for example a `profile` object that contains an email or a token), the refresh stops before the backup and
before anything is replaced, and names the table, line, document and field. Remove that field from the list,
or store the parts you need as top-level fields. Every document must also have a valid `_id` and
`_creationTime`. Tables not listed, file storage and variables are never touched. The panel refuses:

- system tables (names starting with `_`),
- field names that look like credentials (`*TOKEN*`, `*SECRET*`, `*PASSWORD*` and the rest of the list
  above), always,
- field names that look like personal data (email, phone, names, addresses, birth dates, card and account
  numbers, IP addresses, locations and similar), unless you tick **Development may hold personal data**.

Saved settings are checked again with the same rules before every refresh, so a settings file edited by hand
cannot skip them.

Saving the settings confirms them for the production and development shown at that moment, and only those.
Detaching either one, attaching a different instance (or the same one again), or any other change to which
records are production and development turns the schedule off, clears **Development may hold personal data**
and says why on the **Refresh** tab and in Activity. Neither a scheduled nor a manual refresh runs until you
check the settings and save them again. A save from a page opened before the change is refused, so reload
first. A move to another server keeps the confirmation, because it is the same environment.

A refresh runs in this order and stops at the first problem:

1. **Check**: production and development must both answer and be outside maintenance windows, development must
   be awake, and Coolify must confirm development carries its own mark. Production is exported, each listed
   table is read line by line and rewritten with only the allowed fields, and the counts must match the
   export. A line that is not a document, a missing or invalid system field, or an object or list in a kept
   field stops the refresh. The unsanitized export is deleted here.
2. **Back up development**: a full safety backup, read back before anything is replaced.
3. **Replace tables**, one at a time, from the sanitized files.
4. **Check development**: each table must hold the same number of documents, no document may carry a
   field that was not allowed, and every kept value must still be text, a number, true/false or null.

Production is only ever read. The result, and the safety backup to restore when a step fails, show on the
**Refresh** tab and in Activity. A scheduled refresh that cannot start (development asleep, another job,
an unanswered check) is skipped until the next interval and logged as a warning.

### One-click sync

The **Refresh** tab's button runs the same refresh with the saved table and field lists, without a schedule.
It shows why it cannot run (no lists saved, development asleep or not answering, a maintenance window) before
you press it.

After development is replaced (for example by [Development from production](#development-from-production)),
the lists stay but the confirmation does not. The button then reads **Confirm and sync** and names the
production and development it applies to. Pressing it confirms the saved lists for that pair, exactly as
saving the settings would, and starts the refresh. Personal-looking fields need the **may hold personal
data** box ticked first. The schedule is not turned back on. If production or development changed since the
page loaded, the sync is refused with `409` and nothing runs.

## API

All routes are under `/api` and need the same sign-in as the rest of the panel.

| Method and path | What it does |
|---|---|
| `GET /applications` | Applications with environments, drift, runs, sleep and refresh state, plus templates, presets and features. |
| `POST /applications/plan` | Checks a new application and returns its plan. Changes nothing. |
| `POST /applications` | Creates and provisions an application. `202` with `job`. |
| `GET`, `PATCH`, `DELETE /applications/:id` | Read; change `previews` (including `github: { status, comment }`) or `templateId`; remove the grouping (`confirm` = name). |
| `POST /applications/:id/provision` | Runs provisioning again for `stages`. |
| `POST /applications/:id/environments` | Groups an existing instance: `{ uuid, stage }`. |
| `DELETE /applications/:id/environments/:uuid` | Detaches it. The instance is kept. |
| `POST /applications/:id/environments/:uuid/reconcile` | `{ fix: 'limits' \| 'source' }`. |
| `POST /applications/:id/environments/:uuid/adopt` | `{ what: 'template' \| 'observed' }`. |
| `GET /applications/:id/environments/:uuid/tables` | The environment's tables. |
| `GET /applications/:id/compare?left=&right=&env=1` | Side-by-side comparison. |
| `POST /applications/:id/promote` | `{ from, to, sha?, backup?, allowIndexDeletes? }`. |
| `POST /applications/:id/copy` | `{ from, to, tables, env, includeSecrets }`. |
| `PATCH /applications/:id` with `sleep` | `{ enabled, idleHours, cpuPercent, pricePerCpuHour, pricePerGbHour }`. |
| `PATCH /applications/:id` with `refresh` | `{ enabled, everyHours, tables: { table: [fields] }, allowPersonal }`. Confirms them for the current production and development. `409` when either changed since they were last confirmed. |
| `POST /applications/:id/refresh` | Refreshes development from production now. `202` with `job`. |
| `GET /applications/:id/refresh/plan` | Whether a sync can run now and why not, the pair, the saved lists, personal-looking fields and whether they are confirmed for this pair. |
| `POST /applications/:id/refresh/sync` | `{ expectedPair, allowPersonal? }`. Confirms the saved lists for that pair if needed, then refreshes. `409` when the pair changed. `202` with `job`. |
| `POST /applications/:id/development/plan` | `{ code?: 'production' \| 'branch', serverUuid? }`. The plan for development from production: spec, commit, what is not copied, production's variable names and any problems. Changes nothing. |
| `POST /applications/:id/development` | Same body. Creates development from production. `202` with `job`. |
| `POST /applications/:id/environments/:uuid/sleep` | Puts development to sleep now. Same ownership checks. |
| `POST /applications/:id/environments/:uuid/wake` | Wakes a sleeping environment. `400` with the reason, and nothing started, when ownership cannot be confirmed or it is in a maintenance window, a move or a rebuild. `202` with `job`. |
| `GET`, `PUT /applications/:id/auto-wake` | Opt-in to waking development on request: `{ enabled, hosts? }`. See [auto-wake](auto-wake.md). |
| `POST /applications/:id/environments/:uuid/preset` | `{ presetId, confirm? }`. `confirm` is the name, for production. |
| `GET`, `POST /app-presets`, `PUT`, `DELETE /app-presets/:id` | Manage resource presets. |
| `POST /applications/:id/previews/poll` | Checks pull requests now. |
| `POST /applications/:id/previews/:uuid/extend` | `{ hours }`. |
| `POST /applications/:id/previews/resume` | `{ pr }`. Lets a held-back pull request get a preview again at the same commit. |
| `DELETE /applications/:id/previews/:uuid` | Removes a preview: `{ confirm }` = its name. |
| `GET`, `POST /app-templates`, `PUT`, `DELETE /app-templates/:id` | Manage templates. |
