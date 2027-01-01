# Camberdock

Run your own [Convex](https://www.convex.dev) backends without babysitting them. Camberdock is a panel on top of [Coolify](https://coolify.io) that creates, watches, backs up and upgrades self-hosted Convex instances.

**Public beta** · [Installation](docs/installation.md) · [Configuration](docs/configuration.md) · [Operations](docs/operations.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)

![Camberdock overview with six simulated instances](docs/overview.png)

## Install

You need a Linux server on x86-64 or ARM with 2 GB of memory (4 GB is comfortable), and ports 80 and 443 open. It can be blank or already run Coolify.

```sh
curl -fsSL https://raw.githubusercontent.com/cpreston321/camberdock/main/install.sh | sudo bash
```

It installs Coolify if it is missing, connects the panel to it and prints a link. Open the link, choose how you sign in, and create your first Convex. No domain is needed. See [Installation](docs/installation.md) for the options and for other ways to deploy it.

`sudo camberdock update` updates it, `sudo camberdock check` says what works, and `sudo camberdock uninstall` removes it. Your Convex instances keep running through all of them.

## What to expect

- It is a beta. Keep a backup somewhere other than the server, and practice a restore before you rely on it.
- It watches and suggests by default. It restarts, resizes or upgrades instances by itself only after you turn that on.
- The panel updates itself in a quiet hour. One switch turns that off.
- Everyone who signs in is an owner until you set up [team roles](docs/access-control.md).
- Cloudflare, GitHub and object storage are optional.

Something wrong? [Open an issue](https://github.com/cpreston321/camberdock/issues). For a security problem, [report it privately](SECURITY.md).

## Choose a workflow

- [Run the panel with standalone Docker](docs/installation.md) against an existing Coolify API.
- [Configure local storage, S3, R2, DNS and sign-in](docs/configuration.md).
- [Back up and restore an instance](docs/backups.md).
- [Back up the panel's own settings and recover the fleet on a replacement server](docs/config-backup.md).
- [Check server capacity and move instances](docs/servers.md).
- [Order servers from Hostinger or Hetzner and see what each instance costs](docs/provisioning.md).
- [Schedule maintenance, canary rollouts and queued jobs](docs/automation.md).
- [Rehearse restores, deploys and upgrades on a throwaway copy of real data](docs/rehearsals.md).
- [See which Convex functions are slow, failing or reading too much](docs/functions.md).
- [Deploy from GitHub Actions without handing out the admin key](docs/ci-deploys.md), and let the workflow undo a bad deploy.
- [Undo a deploy in seconds, however it was made](docs/undo-deploy.md).
- [Read Convex release summaries, pick upgrade windows and clean up unused Docker images](docs/upkeep.md).
- [Configure monitoring, incident notifications and daily reports](docs/monitoring.md).
- [Use the command palette, instance shortcuts and operator audit log](docs/operator-tools.md).
- [Group production, development and preview instances into applications](docs/applications.md): one-click provisioning, drift, promotion and pull request previews.
- [Plan upgrades and rollback](docs/upgrading.md) or [diagnose setup issues](docs/troubleshooting.md).
- [Script the fleet with scoped API tokens, the CLI or an MCP server](docs/api.md), [limit people with team roles](docs/access-control.md), or [publish a status page](docs/status-page.md).
- [Develop and test locally](CONTRIBUTING.md). Run `bun scripts/demo.ts` after building to try the panel against a simulated fleet at http://127.0.0.1:43989. See [demo mode](docs/first-run.md#demo-mode).

Camberdock needs Coolify to find, start and stop instances. Run one panel per data volume.

Camberdock is an independent project. It is not made or endorsed by Convex or Coolify. Its source is licensed under [Apache 2.0](LICENSE). See [third-party notices](THIRD_PARTY.md) for what the image contains.
