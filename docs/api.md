# API, CLI and MCP

Camberdock has a small token API under `/api/v1` for scripts, CI and agents. The browser panel keeps using its own routes and sign-in. Tokens work only under `/api/v1`, and only for the scopes they carry. The one exception is a deploy token, which also reaches the calls `npx convex deploy` makes.

The API is off by default. Turn it on with:

```sh
API_TOKENS=true
```

## What tokens can never do

No scope reaches these: admin keys, Convex environment variables, single-use dashboard links, backup downloads and restores, deleting or rebuilding instances, storage deletion, automation policy, git deploys, domains, limits, cloning or creating instances. Those stay in the panel, for owners.

Responses are built field by field, not copied from the panel's internal state. Every string leaving the API also passes through the panel's redactor (Coolify, GitHub and Cloudflare tokens, the panel password, S3 secrets, `Bearer …`, `admin_key=…` and database URLs).

## Scopes

| Scope | Allows |
| --- | --- |
| `fleet:read` | List instances and read one: name, URLs, tag, version, health, latency, usage, open issues |
| `events:read` | Recent fleet activity |
| `jobs:read` | The five most recent jobs, with their logs |
| `metrics:read` | Latency, memory, CPU and database size samples, 24 hours or 7 days |
| `logs:read` | Backend log lines (redacted) |
| `backups:read` | List an instance's backups (names, times, sizes) |
| `backups:create` | Start a backup |
| `instances:operate` | Restart, stop or start an instance |
| `instances:upgrade` | Upgrade one instance to an image tag. A backup always runs first |
| `code:deploy` | Deploy code to one instance and undo that deploy. Cannot be combined with other scopes. See [Deploy from CI](ci-deploys.md) |

Run `bun scripts/camberdock.ts scopes` for the list and which role may grant each.

## Create a token

With API_TOKENS enabled, open Setup → API tokens as an owner. Choose a name, expiry and permissions. Copy the token to a secure store immediately. Revoke unused credentials from the same section.

Tokens look like `sbk_<id>_<secret>`. The panel stores only a SHA-256 hash, in `$DATA_DIR/api-tokens.json` (mode 0600). Every token expires: 90 days by default, a year at most. The token is printed once.

On the panel host, inside the container:

```sh
docker exec -it <panel-container> bun server/cli/main.ts token create --name ci --scopes fleet:read,jobs:read --expires 30d
docker exec -it <panel-container> bun server/cli/main.ts token list
docker exec -it <panel-container> bun server/cli/main.ts token revoke ci
docker exec -it <panel-container> bun server/cli/main.ts token revoke 3f9a0c1d2e4b --by id
```

From a checkout, `bun scripts/camberdock.ts token …` does the same against `--data-dir` (default `$DATA_DIR`, then `./data`).

`token revoke` takes a token id or name. Add `--by id` or `--by name` to say which. Without it, a value that is one token's id and another token's name is refused rather than guessed. New names cannot be 12 hex characters, so this only happens with older token files.

The CLI and the panel can change tokens at the same time. Each change takes `api-tokens.json.lock` in the data directory, re-reads the token file, and replaces it atomically, so a revoke from one side never brings back or drops a token from the other. A change waits up to 10 seconds for the lock and then fails with `503`. A lock older than 30 seconds is treated as left by a crashed process and removed. If a write fails, nothing changes and the command or request reports the error. A token file that is not valid JSON is never overwritten: every token is refused until it is fixed.

An owner can also manage tokens over the panel's own API, signed in as usual:

```http
GET    /api/tokens
POST   /api/tokens        {"name": "ci", "scopes": ["fleet:read"], "expires": "30d"}
DELETE /api/tokens/<id or name>[?by=id|name]
```

`DELETE` returns `409` when the value is one token's id and another's name and `by` is not given.

A token never carries more than its creator's role allows (see [Team roles](access-control.md)). Only owners manage tokens.

## Endpoints

Send the token as `Authorization: Bearer sbk_…`.

| Method | Path | Scope |
| --- | --- | --- |
| GET | `/api/v1/whoami` | any |
| GET | `/api/v1/instances` | `fleet:read` |
| GET | `/api/v1/instances/{uuid}` | `fleet:read` |
| GET | `/api/v1/events?limit=60` | `events:read` |
| GET | `/api/v1/jobs` | `jobs:read` |
| GET | `/api/v1/jobs/{id}` | `jobs:read` |
| GET | `/api/v1/instances/{uuid}/metrics?range=24h\|7d` | `metrics:read` |
| GET | `/api/v1/instances/{uuid}/logs?lines=200` | `logs:read` |
| GET | `/api/v1/instances/{uuid}/functions?range=24h\|7d` | `logs:read` |
| GET | `/api/v1/instances/{uuid}/backups` | `backups:read` |
| POST | `/api/v1/instances/{uuid}/backups` | `backups:create` |
| POST | `/api/v1/instances/{uuid}/restart`, `/stop`, `/start` | `instances:operate` |
| POST | `/api/v1/instances/{uuid}/upgrade` `{"tag": "latest"}` | `instances:upgrade` |
| POST | `/api/v1/undo-deploy` | `code:deploy` |

Status codes: `401` for a missing, wrong, expired or revoked token; `403` for a missing scope; `404` when `API_TOKENS` is off or the route does not exist; `409` when a running job is in the way: one on the same instance, one that needs the whole fleet, or three already running. Actions show up in Activity and job logs as `by token <name>`.

```sh
curl -H "Authorization: Bearer $CAMBERDOCK_TOKEN" https://panel.example.com/api/v1/instances
```

## CLI

```sh
export CAMBERDOCK_URL=https://panel.example.com
export CAMBERDOCK_TOKEN=sbk_...
bun scripts/camberdock.ts instances
bun scripts/camberdock.ts logs <uuid> --lines 100
bun scripts/camberdock.ts restart <uuid>
bun scripts/camberdock.ts upgrade <uuid> --tag latest
bun scripts/camberdock.ts --help
```

Add `--json` for raw output. The CLI refuses plain `http://` except for `localhost`, so a token is not sent unencrypted by mistake. Set `CAMBERDOCK_ALLOW_HTTP=true` to override on a trusted network.

## MCP server

`scripts/mcp.ts` is an MCP server over stdio. It uses the same token API, so an agent gets exactly the token's scopes and nothing else. Tools outside the token's scopes are not listed.

It is read-only unless you set `CAMBERDOCK_MCP_ALLOW_WRITES=true`. Even then, write tools appear only if the token has their scope.

```json
{
  "mcpServers": {
    "camberdock": {
      "command": "bun",
      "args": ["/path/to/camberdock/scripts/mcp.ts"],
      "env": { "CAMBERDOCK_URL": "https://panel.example.com", "CAMBERDOCK_TOKEN": "sbk_..." }
    }
  }
}
```

Tools: `list_instances`, `get_instance`, `list_events`, `list_jobs`, `get_job`, `get_metrics`, `get_logs`, `get_function_insights`, `list_backups`, and with writes on, `create_backup`, `restart_instance`, `stop_instance`, `start_instance`, `upgrade_instance`.

Give an agent its own token with the fewest scopes it needs, and a short expiry.

## Behind Cloudflare Access

Access sits in front of the panel and will stop token requests before they reach it. Either give the client an Access service token as well, or add an Access **Bypass** policy for `/api/v1/*` only. The CLI and the MCP server send a service token when `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are set; other clients send it as the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers. The panel still requires a valid Camberdock token on every `/api/v1` request.
