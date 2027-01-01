# Signing in

## Cloudflare Access, set up by the panel

Open **Setup**, **Sign in as yourself**. You need a domain whose DNS is on Cloudflare. A free sslip.io address cannot use Access.

1. **Make the token** opens Cloudflare with the permissions chosen: edit Access applications, Access organizations and DNS, and read zones. Paste the token. The panel uses it for these requests and never saves it. Delete it in Cloudflare afterwards.
2. Pick an address and enter the email of everyone who may sign in.
3. Sign in at the new address.

The panel makes an Access application with a rule for those emails, a second one that leaves `/.well-known/acme-challenge` open so certificates can renew, a proxied DNS record, and emailed sign-in codes if your team has none. Running it again updates what it made. It refuses an address that already points elsewhere or has another Access application.

**The password works until an owner has signed in through Access once.** From then on only Access counts, at every address of the panel. The choice is kept in `access.json` in the data directory.

To go back to the password, for example after a mistake in Cloudflare:

```sh
sudo camberdock password
```

Without the installer, delete `access.json` from the data volume and restart the panel. Then remove the application in Cloudflare.

A panel started by the installer can add the new address itself, through one file it shares with Coolify's proxy (`camberdock.yaml`). On any other deployment, or with Caddy, add the address in Coolify first and open the panel there.

`CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD`, or the `OIDC_*` variables, always take precedence.

# Team roles

By default every signed-in person is an owner with full panel access. To give people less, sign in with Cloudflare Access or OIDC and set `TEAM_ROLES`:

```sh
TEAM_ROLES=alice@example.com=owner,bob@example.com=operator,*=viewer
```

- Each entry is `identity=role`. The identity is the Access email, or the OIDC subject.
- Access emails match ignoring case. OIDC subjects match exactly, case included, because providers treat `abc` and `ABC` as different subjects. Copy them as they appear in `OIDC_SUBJECTS`.
- Each identity may appear once. Listing it twice is an error, even with the same role. For emails, `Alice@example.com` and `alice@example.com` count as the same identity.
- `*` on its own sets a role for anyone else who gets through sign-in. Leave it out to refuse everyone not listed (they get `403`). `*` cannot be owner: name each owner. Patterns such as `*@example.com` are not supported and are refused.
- At least one named owner is required. A bad entry stops the panel at startup.
- With the shared `PANEL_PASSWORD`, roles cannot apply: one password cannot tell people apart, so it is always owner. The panel logs a warning if `TEAM_ROLES` is set without Access or OIDC.

## What each role can do

| | viewer | operator | owner |
| --- | --- | --- | --- |
| Fleet summary, job summaries, metrics, deploy history, automation settings (read) | yes | yes | yes |
| Logs, Setup check, storage view, linked repository (read), backup list | | yes | yes |
| Restart, stop, start, take a backup, apply a sizing suggestion, fix DNS, R2 fix, check for updates | | yes | yes |
| Admin keys, dashboard sign-in links, environment variables | | | yes |
| Backup download and restore, rollback, rebuild, delete, clone, create | | | yes |
| Upgrades, automation policy, storage cleanup and deletion, domains, limits, git deploys | | | yes |
| API tokens | | | yes |

Any panel route not in this table needs an owner, so a route added later is closed until someone decides otherwise.

`GET /api/me` returns the signed-in identity, role, and the token scopes that role could grant.

Viewers and operators see a compact fleet summary and recent job outcomes. Operators can also start, stop, restart and back up instances there. The table describes authorization at the HTTP layer. Owners get the full workspace, including Activity and token management in Setup.

## Roles and tokens

A token's scopes are capped by its creator's role: an operator's scopes are `fleet:read`, `events:read`, `jobs:read`, `metrics:read`, `logs:read`, `backups:read`, `backups:create` and `instances:operate`; a viewer's are the first four. Only owners manage tokens today, so in practice the cap is the owner set. Tokens made with the CLI on the host are owner-level, since that shell already controls the panel. See [API, CLI and MCP](api.md).
