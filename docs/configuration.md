# Configuration

Environment variables set deployment defaults. Settings saved by the [first-run wizard](first-run.md) fill in only what the environment leaves unset. Saved automation settings in /data persist across restarts. See the [full variable reference](operations.md) and [.env.example](../.env.example).

## Identity

Choose one method. Passwords are stored for the current browser tab. For Cloudflare Access set CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD. For OIDC use a login proxy that strips incoming X-Camberdock-ID-Token headers and injects a signed ID token on every panel request, including the event stream. Block direct access to the origin. Configure OIDC_ISSUER, OIDC_JWKS_URL, OIDC_AUDIENCE and a comma-separated OIDC_SUBJECTS allowlist of exact subject IDs. Use HTTPS endpoints. RS256 and ES256 are accepted. The proxy owns login, refresh and logout. Provider modes disable password fallback. Protect the separate dashboard hostname at the proxy too.

With Access or OIDC, set TEAM_ROLES to give people viewer, operator or owner access. See [team roles](access-control.md). API_TOKENS=true turns on the scoped token API, CLI and MCP server described in [API, CLI and MCP](api.md). PUBLIC_STATUS=true with PUBLIC_STATUS_INSTANCES serves a sanitized [status page](status-page.md). All three are off by default.

## Storage

Choose INSTANCE_STORAGE before creating a database. Changing this default never migrates existing data.

- local uses a dedicated convex-data volume alongside Postgres.
- r2 and s3 use the object storage template. Create the five buckets named in compose.template.yaml. Customize those names and AWS_REGION for your provider. Use a separate bucket set for each independently managed fleet.
- For either object mode add Coolify team variables R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_ENDPOINT_URL. The names are shared for compatibility. Use the provider's S3 endpoint and credentials. Setup checks the key names. Test actual bucket access before storing production data.
- With CLOUDFLARE_API_TOKEN unset, point API and site DNS names to your server yourself.

## Optional capabilities

FUNCTION_INSIGHTS (default true) collects totals per Convex function every FUNCTION_POLL_SECONDS (default 60) ([functions.md](functions.md)). CODE_HISTORY (default true) keeps the last versions of each instance's own functions on the panel's volume, so a deploy can be undone ([undo-deploy.md](undo-deploy.md)). CHECK_CONCURRENCY limits parallel discovery and checks to 1–64 workers, default 6. AUTO_PIN enables image tagging and pinning during discovery. AUTOFIX enables recovery restarts and initially enables known fixes. DASHBOARD_AUTO_UPDATE enables background dashboard downloads. ALLOW_GIT_DEPLOYS permits running trusted repository code in the builder container. Leave these off unless required. UPKEEP_CLEANUP=execute allows confirmed removal of unused Convex images and stopped backend containers; any other value keeps it preview only, and UPKEEP_MIN_AGE_DAYS (default 14) keeps anything younger ([upkeep.md](upkeep.md)).

For database size and storage cleanup, set DATABASE_QUERIES=true and apply the optional proxy rules. With Docker Compose from a source checkout, run `docker compose -f docker-compose.yaml -f compose.database.yml up -d`. For a Coolify application, which cannot apply an override file, set its Docker Compose location to `/compose.coolify-database.yaml`: the same file with those proxy rules merged in. A panel installed with `install.sh` cannot use these rules yet: the installer does not ship them, and every update rewrites its Compose files. This grants command execution in matching Postgres containers. Enable cleanup separately in Automation.
