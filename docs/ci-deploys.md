# Deploy from CI

Your workflow keeps running `npx convex deploy`, but against the panel and with a deploy token. The admin key of the instance never leaves your server.

A deploy token works for one instance. It can deploy code and undo that deploy, and nothing else. It expires after 90 days unless you say otherwise, and you can revoke it at any time.

**It is still a powerful token.** Code you deploy can read and change everything in that instance, and so can anyone who can deploy. The Convex CLI also gets the environment variables of the instance in one of the backend's answers. What you gain over the admin key: it expires, it can be revoked alone, it cannot read or change data directly, and everything it does is listed and can be put back.

## Set it up

1. Turn on `API_TOKENS=true` on the panel.
2. Open the **Code** tab of the instance and choose **Create a deploy token**.
3. Store the two values it shows as repository secrets.
4. Add the steps to your workflow:

```yaml
- name: Deploy Convex functions
  id: deploy
  run: npx convex deploy
  env:
    CONVEX_SELF_HOSTED_URL: ${{ secrets.CONVEX_SELF_HOSTED_URL }}
    CONVEX_SELF_HOSTED_ADMIN_KEY: ${{ secrets.CONVEX_SELF_HOSTED_ADMIN_KEY }}

# Replace this with a check of your own app
- name: Check that it works
  run: curl -fsS https://your-app.example.com/version

- name: Undo the deploy
  if: failure() && steps.deploy.outcome == 'success'
  run: |
    curl -sS --fail-with-body -X POST "$PANEL/api/v1/undo-deploy" \
      -H "Authorization: Bearer $TOKEN"
  env:
    PANEL: ${{ secrets.CONVEX_SELF_HOSTED_URL }}
    TOKEN: ${{ secrets.CONVEX_SELF_HOSTED_ADMIN_KEY }}
```

`CONVEX_SELF_HOSTED_URL` is the address of the panel, not of the instance. Keep the `if` line as it is: without `steps.deploy.outcome`, a deploy that never started could undo the good one before it.

On the panel's host, this makes the same token:

```sh
docker exec -it <panel-container> bun server/cli/main.ts token create --name ci --scopes code:deploy --instance <uuid>
```

## What happens on a deploy

The panel keeps the code that runs, passes the deploy on with the real key, and keeps the new code with the commit and the token's name. It shows as a job. Backups, upgrades and other deploys of that instance wait until it is done.

If a check fails, the backend does not switch and the old code keeps running. A workflow that is cancelled halfway changes nothing. The panel lets go of the instance after five minutes, or at once when the same token deploys again.

## Undo

`POST /api/v1/undo-deploy` puts back what ran before the last deploy of that token. Data stays as it is.

| Answer | Meaning |
|---|---|
| `200` `undone` | The code from before runs again. |
| `200` `unchanged` | There was nothing to undo: the deploy changed no code, failed its checks, or is already undone. |
| `202` `running` | The backend is still checking the data after 80 seconds. Follow the job in the panel. |
| `409` | Not undone, and the message says why. Someone else deployed since, it was the first deploy, or the data no longer fits the older schema. |

The [limits of undoing a deploy](undo-deploy.md#limits) apply. Most often: a deploy that drops an index and stores a new field cannot be undone once such data is in.

## Behind Cloudflare Access

Access stops GitHub before it reaches the panel. Add an Access application with a **Bypass** policy for exactly these paths of the panel:

- `/api/deploy2/*`
- `/api/get_config_hashes`
- `/api/v1/undo-deploy`

The panel still requires a valid deploy token on every one of them.

## Good to know

- Only deploys go through. `npx convex run`, `env`, `data`, `export` and `import` need the admin key and the address of the instance. With a deploy token some of them wait forever instead of failing.
- With `npx convex deploy --cmd`, the CLI hands your build the address it deployed to, which is the panel's. Set the address of the instance for the build yourself.
- When the panel is down, CI cannot deploy. Deploy straight to the instance with its admin key in that case.
- Tested with the Convex CLI 1.37, 1.45 and 1.51.
