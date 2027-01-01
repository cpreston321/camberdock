# Waking development on request

A sleeping development environment (see [Sleeping idle development](applications.md#sleeping-idle-development))
normally stays asleep until an owner presses **Wake**. Auto-wake starts it when traffic arrives instead. It
is off by default, and it needs three things turned on: the panel setting, the application's opt-in, and a
Cloudflare Worker in front of the development addresses.

Production is never woken this way, and neither are previews. Only an environment the panel itself put to
sleep is woken; an instance someone stopped by hand stays stopped.

## How it works

```
client ──▶ Cloudflare (dev hostname) ──▶ auto-wake Worker ──▶ origin (Coolify proxy ▶ Convex backend)
                                              │
                                              └─ only when the origin looks down:
                                                 POST https://panel/api/wake/v1  (HMAC signed: host only)
```

1. The Worker forwards every request to the origin unchanged. A healthy answer goes straight back; the
   panel is never asked.
2. When the origin looks down (a network error, `502`, `503`, `504`, a Cloudflare `52x` or `530`, or the
   proxy's plain `404 page not found` that Coolify's proxy returns once the container is stopped), the
   Worker sends the panel a signed request that names the hostname and nothing else.
3. The panel decides. If that hostname belongs to an opted-in development environment the panel put to
   sleep, and every check below passes, it starts the same **Wake** job the button runs. Otherwise it
   answers `awake` or `refused`, and the Worker returns the origin's own answer unchanged.

### What clients see

| Request | While it wakes |
|---|---|
| `GET`, `HEAD`, `OPTIONS` (pages, `/version`, HTTP action GETs) | Held for up to `HOLD_SECONDS` (default 25), polling the panel every 3 seconds, then sent again once it answers. If it is still starting, `503` with `Retry-After`. A browser asking for HTML gets a short page that reloads itself. |
| WebSocket handshakes (the Convex client's `/api/<version>/sync`) | Held like a `GET`, then forwarded. The handshake carries no function calls. If the hold runs out, `503`; the Convex client reconnects with its own backoff. |
| `POST`, `PUT`, `PATCH`, `DELETE` (Convex `/api/mutation`, `/api/action`, `/api/query`, `/api/run/...`, HTTP actions and webhooks on the site address) | Sent to the origin once, never again. While it wakes: `503`, `Retry-After`, and `{"code":"EnvironmentWaking","retryAfter":15}`. |

The Worker never replays a request that has a body or side effects. Retrying is the client's decision:
`ConvexHttpClient` callers see an error they can retry, most webhook senders retry on `503`, and the Convex
browser client resends unconfirmed mutations over its own reconnected socket under its own protocol, not
through the Worker.

A `GET` HTTP action with side effects would be sent twice only if the first attempt reached the backend
and the second also did. The first attempt is retried only when the origin looked down, which for a
stopped service means it never reached the backend. Still, keep side effects out of `GET` handlers.

## Checks before anything starts

The panel refuses (and the environment stays asleep) unless all of these hold:

- `AUTO_WAKE=true` on the panel, and the request carries a valid HMAC signature made with
  `AUTO_WAKE_SECRET`, at most 60 seconds old, with a nonce not seen before.
- The hostname maps to exactly one recorded environment, through the addresses the fleet sees now.
- That environment is development, has finished provisioning, and its application has auto-wake on with
  this hostname on its list. The list can only hold that development environment's own addresses.
- The opt-in was given for this very development record (its service UUID and creation time). A move to
  another server, a replaced instance or a detach and re-attach turns auto-wake off in effect: the tab
  says so and you turn it on again.
- The same checks as **Wake**, when the request arrives and again inside the job: Coolify still carries
  this environment's mark (`[camberdock:<application>/development]`), the instance is recorded once, and
  it is not in a maintenance window, a move or a waiting rebuild.

### Rate limits

| Limit | Value | Over it |
|---|---|---|
| Wake requests to the panel, all hosts | 240 a minute | `429` |
| Wake requests per hostname | 60 a minute | `429`; the Worker answers `503` with `Retry-After` |
| Refused signatures | 30 a minute | `429` |
| Wake starts per environment | one every 2 minutes, at most 6 an hour | `limited`; it stays asleep and Activity says why. Press **Wake** to start it by hand. |

If another job is running, the wake is queued and started by the next automation round (within
`CHECK_INTERVAL_SECONDS`), for up to 10 minutes. Refusals are written to Activity at most once every 10
minutes per hostname and reason. Unknown hostnames are not logged.

## Setup

### 1. Turn it on in the panel

```sh
AUTO_WAKE=true
AUTO_WAKE_SECRET=$(openssl rand -hex 32)
```

The secret needs at least 32 characters. Restart the panel. With `AUTO_WAKE` unset or `false`,
`/api/wake/v1` answers `404`.

### 2. Opt the application in

Turn it on per application, as an owner:

```sh
curl -X PUT https://panel.example.com/api/applications/<id>/auto-wake \
  -H 'content-type: application/json' \
  -d '{"enabled": true, "hosts": ["shop-dev.example.com", "shop-dev-site.example.com"]}'
```

Leave `hosts` out to allow both development addresses. `{"enabled": false}` turns it off.

### 3. Deploy the Worker

The Worker is in [`integrations/cloudflare-auto-wake`](../integrations/cloudflare-auto-wake). The
development hostnames must be proxied by Cloudflare (orange cloud), which is the default when the panel
manages DNS (`CLOUDFLARE_PROXIED=true`).

```sh
cd integrations/cloudflare-auto-wake
# Edit wrangler.jsonc: routes, ALLOWED_HOSTS and PANEL_WAKE_URL.
npx wrangler@4 secret put WAKE_SECRET      # the same value as AUTO_WAKE_SECRET
npx wrangler@4 deploy
```

| Setting | Kind | Meaning |
|---|---|---|
| `PANEL_WAKE_URL` | var | `https://<panel>/api/wake/v1`. Must be `https`. |
| `ALLOWED_HOSTS` | var | Comma-separated development hostnames. Requests for any other host pass through untouched and never reach the panel. |
| `HOLD_SECONDS` | var | How long safe requests and WebSocket handshakes wait, 0 to 90. Default 25. |
| `WAKE_SECRET` | secret | Equals the panel's `AUTO_WAKE_SECRET`. Without it (or shorter than 32 characters) the Worker only forwards. |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | secrets | Only when Cloudflare Access protects the panel; see below. |

Route only development hostnames to the Worker. Never put production behind it.

### 4. If Cloudflare Access protects the panel

Access stops the Worker before the panel sees the signature. Either:

- create an Access **service token**, add a **Service Auth** policy for it on the panel's application,
  limited to the path `/api/wake/v1` if you use a separate Access application for that path, and set
  `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` on the Worker (recommended); or
- add a **Bypass** policy for exactly `/api/wake/v1`. The HMAC signature still guards it.

The panel does not accept a panel password, Access identity or API token on this path, and the secret
grants nothing else: it can only ask for a wake of a hostname that is already opted in.

### 5. Check it

Put development to sleep with **Sleep now**, then open the development address in a browser. You see
"This development environment is starting", Activity shows `Auto-wake: a request to ... started a wake`,
and the page loads once it answers. A wake usually takes 30 to 90 seconds; raise `HOLD_SECONDS` toward 90
if clients should wait it out rather than get a `503`.

## Rotating the secret

Set the new value on the Worker (`wrangler secret put WAKE_SECRET`) and on the panel, then restart the
panel. Requests signed with the old secret are refused in between and logged as `signature bad`; nothing
wakes during that window.

## API

| Method and path | What it does |
|---|---|
| `GET /api/applications/:id/auto-wake` | `{ available, path, settings: { enabled, hosts, bound, updatedAt, updatedBy }, candidates, problem, recent }`. `candidates` are the development addresses that may be listed; `problem` says why nothing would wake; `recent` holds the last 10 answers. |
| `PUT /api/applications/:id/auto-wake` | `{ enabled, hosts? }`. `400` when a host is not one of the development environment's addresses or there is no development. Owners. |
| `POST /api/wake/v1` | For the Worker only. Body `{ host, kind }`, header `X-Camberdock-Wake: t=<unix seconds>,n=<nonce>,s=<hex HMAC-SHA256 of "t.n.body">`. Answers `{ state: "awake" }`, `{ state: "starting" \| "waking" \| "queued" \| "limited", retryAfter }` or `{ state: "refused", code }`. |

Refusal codes: `unknown-host`, `ambiguous-host`, `not-development`, `provisioning`, `not-enabled`,
`host-not-allowed`, `consent-stale`, `blocked` (ownership, move, rebuild or maintenance), `failed`.
