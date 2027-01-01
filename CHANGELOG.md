# Changelog

## 0.3.0-beta.1

The first public beta.

- **Install with one command** on a fresh Linux server, or one that already runs Coolify. It installs Coolify if it is missing, gives the panel an HTTPS address without a domain and prints a link that opens setup. The same command updates, checks and uninstalls it, and your Convex instances keep running through all three. See [docs/installation.md](docs/installation.md).
- **See every Convex instance in one place**: health, response time, memory, backups, updates and what needs attention. Restarts, stops and running work show where they happen, and who started them.
- **Create, clone, resize, upgrade, stop and delete** instances. A new one needs only a name. Files stay on the server's disk, or go to S3 or R2.
- **Backups** that are read back in full and checked, nightly or as often as every hour, with optional off-site copies. Every restore takes a checked safety backup first and compares every table afterwards. See [docs/backups.md](docs/backups.md).
- **Rehearsals**: try a restore, a deploy or a Convex upgrade on a throwaway copy of real data first. See [docs/rehearsals.md](docs/rehearsals.md).
- **Undo a deploy** in seconds, however it was made. See [docs/undo-deploy.md](docs/undo-deploy.md).
- **Deploy from CI without the admin key** (new, not yet used in many projects): a token that only deploys code to one instance, and a step that undoes the deploy when your check fails. See [docs/ci-deploys.md](docs/ci-deploys.md).
- **Function insights**: which Convex functions are slow, failing or reading too much, and why, with the file and line. See [docs/functions.md](docs/functions.md).
- **Applications** group production, development and pull request previews. Development can sleep while nobody uses it. See [docs/applications.md](docs/applications.md).
- **Upgrades** roll out from a tested canary in batches, and roll back when an instance goes over a limit. See [docs/automation.md](docs/automation.md).
- **More than one server**: capacity, growth, and moving an instance from one server to another. See [docs/servers.md](docs/servers.md).
- **Sign-in** with a password, or with Cloudflare Access that the panel sets up from one pasted token. Team roles, an audit log and scoped API tokens. See [docs/access-control.md](docs/access-control.md).
- **The panel updates itself** in a quiet hour, and puts the version before it back if the new one does not start.
- Alerts, daily reports, a public status page, a command line and an MCP server.
