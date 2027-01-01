# Ordering servers and instance costs

The Servers page can buy a server from Hostinger or Hetzner Cloud, wait for it to boot, add it to
Coolify and have Coolify validate it. It also estimates what each instance costs from the CPU and
memory it actually used. The rules live in `server/provisioning/`: `hostinger.ts` and `hetzner.ts`
(the provider APIs), `service.ts` (quotes, orders and their steps), `costs.ts` (the estimate) and
`routes.ts` (HTTP).

Ordering spends money on your provider account. It is off until you turn it on, and every order
needs a person to type the server name and confirm the exact amount.

## Set up

| Variable | What it is |
|---|---|
| `PROVISION_PAID` | `true` allows orders that cost money. Without it the panel quotes plans but refuses to order. |
| `HOSTINGER_API_TOKEN` | Hostinger API token (hPanel, Account, API). Turns on Hostinger. |
| `HOSTINGER_PAYMENT_METHOD_ID` | Optional. The payment method to charge; Hostinger uses the account default when unset. |
| `HETZNER_API_TOKEN` | Hetzner Cloud project token with read and write. Turns on Hetzner. |
| `PROVISION_COOLIFY_KEY_UUID` | The Coolify private key (Keys & Tokens, Private Keys) that opens new servers. Its public half is installed on each server at order time, and Coolify connects as `root` with it. |
| `PROVISION_SSH_PUBLIC_KEY` | Optional. The public half of that key, when the Coolify token cannot read it. |
| `PROVISION_MAX_CHARGE` | Largest first charge an order may make, in the provider's currency. Defaults to 100; `0` turns the cap off. |
| `PROVISION_WAIT_MINUTES` | How long each step waits (booting, validation) before it stops for a person. Defaults to 20. |
| `PROVISION_POLL_SECONDS` | How often a waiting step checks again. Defaults to 15. |
| `HOSTINGER_API_URL`, `HETZNER_API_URL` | Override the API addresses, for tests. |

The Coolify token needs `write` to add servers. Reading the key's public half may need
`read:sensitive`; set `PROVISION_SSH_PUBLIC_KEY` if you would rather not grant it.

## Order a server

1. **Order a server** on the Servers page shows the providers you set up. Pick a plan, region,
   image (Ubuntu 24.04 is recommended, since Coolify installs Docker on it during validation) and a
   server name.
2. **Get quote** reads the provider's live catalog and runs the checks: ordering is allowed, the
   plan is sold in that region, the name is free at the provider, in Coolify and among earlier
   orders, the Coolify key is readable, the charge is under `PROVISION_MAX_CHARGE`, and Coolify's
   server list can be read. Nothing is bought.
3. The quote shows what is charged when the order is placed and the monthly equivalent:
   - **Hostinger** charges the whole billing term up front. A 12-month plan charges 12 months now.
     The first term often has a lower price than renewals; both are shown.
   - **Hetzner** bills by the hour, capped at the monthly price, in euros, until you delete the
     server. The amount shown is the most the first month can cost.
4. Tick the charge, type the server name and press **Order**. The quote is valid for 15 minutes.

The order then runs on its own, outside the job queue so other jobs are not held up for the
minutes a server takes to boot. Its progress shows under **Server orders**:

| State | What happens |
|---|---|
| Ordering | The order is written to disk, then sent. |
| Booting | Waits until the provider reports the server running with a public IPv4 address. |
| Adding to Coolify | `POST /servers` in Coolify with the address, port 22, user `root` and the key. If Coolify already has a server with that address, that one is used. |
| Validating | Asks Coolify to validate (again every 2 minutes) until it reports the server reachable and usable. Coolify installs Docker during the first validation. |
| Ready | The server's cores, memory, public address and a note are saved in its settings, so placement can use it straight away. |
| Needs you | A step could not finish. The banner says what to check. |
| Not ordered | The provider refused the order, so nothing was bought. |

Camberdock never deletes or cancels a server at the provider. Stop the billing in the provider's
control panel when you no longer need one. **Dismiss** hides an order from the list and changes
nothing at the provider or in Coolify.

## Never ordering twice

- The page sends an idempotency key with each order. Sending the same key again returns the first
  order and buys nothing, even after the quote has expired.
- The order is written to `provisioning.json` in the data volume before the provider is called, and
  marked as sent. If the panel restarts mid-order, it carries on: it first looks for the server at
  the provider (Hetzner by a `camberdock-request` label, Hostinger by host name) and adopts it.
- When the provider gave no clear answer (a timeout or a 5xx), the order stops at **Needs you**
  instead of guessing. **Retry** looks for the server again first, and orders only if none exists
  and you confirm the charge a second time. A clear refusal (such as a declined card) is
  **Not ordered**, and a retry asks for the charge again.
- **Adopt by ID** takes a server you can see in the provider's control panel, for example one
  Hostinger bought but left for you to set up in hPanel because the payment was still being
  processed. Nothing is bought.

## Costs

The **Costs** panel prices each running instance from the metric history the panel already keeps
(one reading every `METRIC_EVERY_SECONDS`, default 300, for 7 days): the average CPU in cores and
the average memory in use, for the Convex backend and Postgres together.

- **At rates**: average cores × the CPU rate + average GB × the memory rate, per month. The rates
  default to 2.00 a core and 1.00 a GB (`COST_CPU_CORE_MONTH`, `COST_MEMORY_GB_MONTH`, currency
  `COST_CURRENCY`, default USD). They are placeholders: set them to what your servers cost you.
- **Bill share**: when a server's monthly bill is known, each instance gets the part of it that
  matches its share of the server's cores and memory. The two shares are weighted by what the rates
  say each resource is worth on that server, so on a memory-heavy server memory decides more. What
  no instance used shows as "not used by instances" on the server. A server the panel ordered uses
  its order price; for any other server, press **Enter bill**. A bill in another currency than the
  cost currency is not split.
- **Coverage** is the share of the window with readings of both CPU and memory. Below
  `COST_MIN_COVERAGE` (default 0.6) the figure is marked: it is extrapolated from fewer readings,
  as happens for a new instance or after the panel was down. `COST_WINDOW_DAYS` (default 7, at most
  7) sets the window.

**Rates** on the panel changes the currency, rates, window and coverage; the panel keeps them in
`costs.json` over the environment defaults. Stopped instances are not measured and cost nothing
here, though their memory limits still count for placement.

These are estimates of use, not invoices. Disk, traffic, backups and object storage are not
included.

## API

Every route needs the owner role (none is listed in `server/access/roles.ts`, so they fail closed
under `TEAM_ROLES`). Amounts are in cents of the named currency.

| Route | |
|---|---|
| `GET /api/provisioning` | providers, whether ordering is on, the cap, and orders |
| `GET /api/provisioning/catalog/{provider}` | plans with prices, regions and images. `?fresh=1` skips the 10-minute cache |
| `POST /api/provisioning/plan` | `{ provider, plan, region, image, hostname }`: checks and a quote, buys nothing |
| `POST /api/provisioning` | `{ quote, idempotencyKey, confirm: hostname, acknowledgeCents: firstChargeCents }`: places the order (202), or returns the earlier one for a known key (200) |
| `GET /api/provisioning/{id}` | one order, with its log |
| `POST /api/provisioning/{id}/retry` | `{ confirm, acknowledgeCents? }`: the charge is needed when no server is known yet |
| `POST /api/provisioning/{id}/adopt` | `{ confirm, machineId }` |
| `POST /api/provisioning/{id}/dismiss` | hide a stopped or ready order |
| `GET /api/costs` | the estimate |
| `PATCH /api/costs/settings` | `{ currency?, cpuCoreMonth?, memoryGbMonth?, windowDays?, minCoverage? }`, rates in major units |
| `PATCH /api/costs/servers/{uuid}` | `{ monthly, currency? }` in major units, or `{ monthly: null }` to forget it |

## Limits

- Hostinger's catalog does not always say a plan's size. For the KVM 1, 2, 4 and 8 plans the
  published sizes are used and marked as such; other plans show "size unknown" until set on the
  server.
- Only IPv4 is used for Coolify and DNS.
- Ordering has been tested against simulated provider and Coolify APIs, not against live accounts.
  Run a first order with the smallest monthly plan and watch it through.
