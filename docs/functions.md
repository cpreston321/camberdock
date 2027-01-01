# Function insights

The Functions page, and the Functions tab on an instance, show what each Convex function costs and which are worth fixing.

Every minute the panel asks each running backend for the runs that finished since it last asked, using that instance's admin key, and adds them to totals per function and hour. Hours are folded into days after 48 hours, and days are dropped after 30. The totals live in `/data/functions/` and are not part of a configuration backup.

## What is kept

Counts, times, documents and bytes read, and the first line of each function's latest error (up to 240 characters, with known secrets removed). The backend's answer also holds the app's log lines and request ids. The panel reads past them and never stores them. An error's text can quote the app's data, so these views need the operator role, like the logs.

## What counts as worth fixing

| Finding | When |
|---|---|
| Worse | See [Across deploys](#across-deploys). |
| Near a limit | One query or mutation read at least half of what Convex allows in a run (32,000 documents or 16 MB), or is growing towards it. |
| Failing | At least 3 failed runs, and 5% of runs that were not cached. 20% shows as urgent. |
| Write conflicts | At least 5, and 5% of runs. |
| Reads a lot | A query or mutation reads 1,000 documents or more per run on average. |
| Slow | The slowest 5% of a query's or mutation's runs take 1 second or longer. |
| Runs for nothing | A cron or the scheduler starts a mutation or action more than once a minute, and in at least 90% of those runs it wrote nothing and read at most two documents. |

For an action, "nothing" covers the functions it called. What it asked of other services is not on record, so an action that called no function is not judged. An action that polls another service on purpose can show up here.

Functions inside a Convex component, such as a workpool, are raised only when they fail. **Components** shows the rest.

## Finding the cause

When a query or mutation is slow, reads a lot, is near a limit or got worse, the panel asks the backend for the code it runs and follows that function and the helpers it calls to every table read. It then names the cause, with the file and line in your own source:

- counting rows by reading each one
- reading a whole table, or reading rows and then dropping them
- one query per row of another list
- no limit, very large pages or very large `.take()`

It knows which indexes exist and, from the newest backup, how many rows each table has. When the rows it points at add up to what was measured, it says so. No language model is involved. For this, source code is read into memory, not stored, and never leaves the server. Undoing a deploy does keep code: see [Undo a deploy](undo-deploy.md). A cause is found once per build.

It cannot see a table name held in a variable, or helpers more than four calls deep.

## Across deploys

Every 5 minutes the panel checks whether the backend runs new code, whoever deployed it. Each function's runs from then on are compared with those of the day before:

- **Worse**: twice the documents (and 200 more), twice the time (and 100 ms more), or 10 points more failures. It is shown first and sent as a warning.
- **Better**: half the documents or time, for a function that was heavy. It is recorded, so you know a fix worked.

Both need at least 5 uncached runs on each side. With four or more days of history the panel also warns when a function's largest run is growing towards a limit, and roughly when it gets there.

When a deploy made something worse, **Undo that deploy** leads to the version before it. See [Undo a deploy](undo-deploy.md).

Warnings go to Activity and, when set up, to your alert channels. Each is sent once until the problem has gone away.

## Fixing it

**Copy prompt** gives a coding agent, such as Claude Code, what it needs to fix a function in your local copy of the app: the numbers, the cause and line, the latest error, the indexes that exist and how to work. It is on every row worth fixing. The one above the list covers all of an instance's functions at once. The prompt tells the agent not to run `npx convex dev` or `npx convex deploy`, because both push to the backend in `.env.local`. It quotes the latest error, which can hold your app's data. An agent can also fetch it itself through the [MCP server](api.md) with `get_function_insights`, given a token with `logs:read`, and call it again after the deploy to see whether the fix worked. The panel never changes your code.

## Limits

- A backend remembers its last 1,000 runs. If more than that finish between two reads, the panel cannot count them all and says so. Lower `FUNCTION_POLL_SECONDS` if you see it.
- The first read brings in whatever the backend still remembers, so a new panel has some history at once.
- A function that calls others includes their time.
- The 95th percentile is read from a histogram, so it is an estimate.

## Settings

| Variable | Default | |
|---|---|---|
| `FUNCTION_INSIGHTS` | `true` | `false` turns collecting off. |
| `FUNCTION_POLL_SECONDS` | `60` | Seconds between reads. |
