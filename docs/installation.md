# Installation

Use a dedicated Coolify team containing only trusted services. Start with a fresh volume. A previously used data directory may contain active schedules or interrupted rebuilds that trigger recovery at startup.

## With the installer

```sh
curl -fsSL https://raw.githubusercontent.com/cpreston321/camberdock/main/install.sh | sudo bash
```

The server needs Linux on x86-64 or ARM, 2 GB of memory (4 GB is comfortable) and ports 80 and 443 open to the internet. The installer

1. checks memory, disk, ports and that the image can be downloaded, before it changes anything;
2. installs Coolify with its official installer if it is missing, and makes its first user so nobody else can claim it;
3. turns on the Coolify API and makes a token called `Camberdock installer` with `read`, `read:sensitive`, `write` and `deploy`. It has no `delete`, so the panel cannot delete or rebuild instances until you [give it a token that can](#let-the-panel-delete);
4. starts the panel in `/data/camberdock` behind Coolify's proxy, with nightly backups at 03:00 UTC;
5. waits for the HTTPS certificate and prints a link that signs you in to setup.

| Option | Effect |
| --- | --- |
| `--domain panel.example.com` | Use your own address. Point it at the server first. Without it the panel gets a free name under [sslip.io](https://sslip.io), which holds the server's IP address. |
| `--email you@example.com` | The login for a new Coolify. Asked for when missing. |
| `--version 0.4.0` | Install that release and stay on it until you name another. |
| `--yes` | Ask nothing. |

Pass options after `bash -s --`:

```sh
curl -fsSL https://raw.githubusercontent.com/cpreston321/camberdock/main/install.sh | sudo bash -s -- --domain panel.example.com
```

The installer leaves a command on the server:

| Command | Effect |
| --- | --- |
| `sudo camberdock update` | Install the newest release. Takes the options above. |
| `sudo camberdock check` | Change nothing. Say what works and what does not. |
| `sudo camberdock password` | Turn off the Cloudflare sign-in the panel set up, and go back to its password. |
| `sudo camberdock uninstall` | Remove Camberdock. See below. |

Settings live in `/data/camberdock/.env` and are kept by an update. After editing that file, run `docker compose up -d` in the same folder. If the certificate cannot be issued, the installer says why and prints an SSH tunnel that works meanwhile.

### Let the panel delete

Deleting an instance, and rebuilding one onto fresh storage, need a Coolify token with one more permission.

1. In Coolify, open **Keys & Tokens**, then **API Tokens**. Make a token with `read`, `read:sensitive`, `write`, `deploy` and `delete`.
2. Put it after `COOLIFY_TOKEN=` in `/data/camberdock/.env`.
3. Run `docker compose up -d` in `/data/camberdock`.

### Updating

The panel looks for a new release every 6 hours and shows it in the sidebar with its notes. It downloads the release ahead of time and installs it in the quiet hour (Automation, 04:00 UTC unless changed) when no job is running. **Update now** in the same place does it at once, and **Update by itself** there turns the automatic part off.

- Convex instances keep running. The panel itself is away for a few seconds. An open page stays as it is, reconnects and loads the new version, but waits while a dialog is open or something was typed.
- The panel's settings are saved first. If the new version does not start, the version before it and those settings come back, and that release is not tried again by itself. The log of the failed start is in `/data/camberdock/failed`.
- A release that needs something from you says so under "Before you update" and never installs itself.
- With `--version` the panel stays on that release and looks for nothing.

A container cannot replace itself, so the installer adds a systemd unit, `camberdock-update.path`, that waits for the panel's request. The panel can only ask for the release the installer follows. It cannot name another image or run anything else on the server. Without systemd, or for a panel deployed another way, update it where you deployed it. The panel then only shows what is new after an update.

### Removing it

```sh
sudo camberdock uninstall
```

Your Convex instances and Coolify keep running. It removes the panel, its address, its image, its Coolify token and the command, and turns the Coolify API off again if the installer turned it on and nothing else has a token. Then it asks about the two things only you can decide:

- **Backups and settings.** Kept unless you say yes. Kept data is picked up when you install again.
- **Cloudflare.** If the panel set up Cloudflare Access, paste a token to delete that application and DNS record too, or press Enter to leave them.

It looks in the panel's data even when the panel is stopped. If it cannot look, it says so, and the data is kept unless you say yes.

With `--yes` it asks nothing and keeps both. Add `--delete-data` to delete the backups and settings.

## As a Coolify application

Deploy the root Docker Compose file as an application. Set the variables listed under [Deploy](operations.md#deploy-on-the-coolify-server). The default API address is http://coolify:8080. Bind only the panel to a public HTTPS hostname. Never publish the Docker proxy. Port 3001 needs its own protected hostname only if you enable the dashboard.

## Standalone Docker Compose

Run `sh scripts/setup.sh` for an interactive setup or follow the manual steps below. Use this option to run the panel on another host. It manages existing Coolify services via HTTPS. Docker metrics, image management and database queries are unavailable.

```sh
umask 077
cp .env.example .env
openssl rand -hex 32
```

Put the generated password in PANEL_PASSWORD, replace COOLIFY_API_URL with the HTTPS base URL without /api/v1, and fill in COOLIFY_TOKEN. Then run

```sh
docker compose -f compose.standalone.yml up -d --build
curl -fsS http://127.0.0.1:3000/health
```

Open http://127.0.0.1:3000 or use an authenticated TLS reverse proxy. The health endpoint only proves the process answers. Check Setup for actual access.

## First run

If the panel starts without a Coolify address, a Coolify token or a sign-in method, it serves the [setup wizard](first-run.md) instead of exiting. Enter the setup code from the panel's log, test the Coolify and optional Cloudflare tokens, and save. Installs configured through the environment are unaffected.

Open Setup and work through Finish setup. Confirm service names, storage and DNS before creating an instance. Add write and deploy permissions for management. Grant delete only for deletion, rebuilds or operations that need to remove failed copies. Confirm a backup and practice restoring into a disposable instance before enabling any schedules.
