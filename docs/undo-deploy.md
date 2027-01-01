# Undo a deploy

The **Code** tab of an instance keeps the last versions of its functions and puts one back in seconds. It does not matter how the code was deployed: from the panel, with `npx convex deploy` or from CI. The panel does not need the app's repository.

Every five minutes, and when you open the tab, the panel asks the running backend whether it took a new push. If so, it saves the code that runs now. Of several deploys within five minutes it may see only the last. Code from before the panel first looked cannot be brought back.

## What going back does

**Undo last deploy** first shows what would change. Then the panel pushes the kept code the way the Convex CLI does. The backend checks it and switches in one step. If a check fails, the newer code keeps running and nothing is changed.

| | |
|---|---|
| Functions, HTTP routes, crons, sign-in providers | Go back. |
| Convex components | Go back to the version they had. Their data stays. |
| Node packages the backend installs (`externalPackages`) | Go back to the exact versions that were installed. |
| Schema and indexes | Stay as they are if the older code can work with them. Otherwise they go back too, and Convex checks all data first. |
| Data | Stays. What the newer code wrote or changed is not undone. Use a backup for that. |
| Environment variables | Stay. The panel says when the older code reads one that is no longer set. |

Keeping the present schema is what makes most undos possible. Once new code has stored a new field, Convex refuses the older schema, and with it a plain redeploy of the older commit.

Undoing is itself a new version, so you can go forward again the same way. Your repository still holds the newer code: fix it there before the next deploy. Jobs the newer code scheduled for a function that is gone will fail.

Only owners can put code back. Operators can see the list. A workflow can undo the deploy it made itself: see [Deploy from CI](ci-deploys.md).

## What is kept

Up to eight versions per instance. When there are more, versions that ran for less than an hour go first. They are in `/data/code-history/` on the panel's volume and are not part of a configuration backup. This is your app's code with its source maps, readable by anyone who can read that volume. Values of environment variables are not in it, but a secret written into the code would be.

`CODE_HISTORY=false` turns it off. It does not delete what is already kept.

## Limits

- A backend gives out the app's own code, but not that of its components or the list of its Node packages. The panel reads those from the bucket the instance keeps its modules in, so an app that uses them can only be undone when the instance uses S3 storage the panel can read. The list says so when a version cannot be put back.
- When the older schema has to come back and data no longer fits it, the undo is refused, with the table named.
