# Public status page

Camberdock can serve a status page that needs no sign-in, at `/status` (HTML) and `/status.json`. It is off by default.

```sh
PUBLIC_STATUS=true
PUBLIC_STATUS_INSTANCES=3f2a…=API,9b1c…=Background jobs
PUBLIC_STATUS_TITLE=Acme status
```

`PUBLIC_STATUS_INSTANCES` lists each instance to show as `uuid=Label`. The page shows only these labels. Find uuids in the panel address (`#/i/<uuid>`) or with `bun scripts/camberdock.ts instances`. Turning the page on without this list stops the panel at startup.

## What it shows

Per listed instance: the label, one of **Operational**, **Degraded** (answering, but a recent check failed), **Down**, **Maintenance** (stopped on purpose) or **Unknown**, and the share of recent checks that passed. Plus one overall state and the minute it was built.

It never shows uuids, instance names, hostnames, versions, latencies, issue or error text, or how many other instances exist.

## Load and caching

The page is built from the panel's state at most every 30 seconds however often it is requested, and is sent with `cache-control: public, max-age=30`. The HTML has a strict Content-Security-Policy, no scripts, and refreshes itself every minute. `/status.json` allows any origin, so another site can embed the state.

## Exposing it

The page is served by the panel itself. Behind Cloudflare Access, add a **Bypass** policy for exactly `/status` and `/status.json`. A separate hostname routed to the panel works too: everything else on that hostname still needs sign-in.
