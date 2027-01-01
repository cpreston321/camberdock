# First-run setup and demo mode

## Setup wizard

When the panel starts without the settings it needs (a Coolify address, a Coolify token and a way to sign in), it serves a setup wizard on its usual port instead of exiting. An install whose environment is already complete never sees the wizard.

With the [installer](installation.md), open the link it prints. The link carries the setup code and Coolify is already connected, so one screen is left: how people sign in.

Without the installer:

1. Deploy the panel with no variables set, or with only some of them.
2. Read the panel's log. In Coolify, open the application and then **Logs**. It prints a line like `Setup code: K7QF-2MXA-9RTD`.
3. Open the panel's address and enter the code. The code proves you run the server. After ten wrong codes in a minute the wizard waits a minute.
4. **Coolify**: the API address and a token. **Test connection** shows the Coolify version, the Convex services found and whether the token can read sensitive values. With several servers, pick the one new instances go on. This step is skipped when both are set in the environment and work.
5. **Sign-in**: a generated panel password, your own password of at least 16 characters, or Cloudflare Access. Access starts with a generated password and goes on to [a page that makes everything in Cloudflare](access-control.md). With an application of your own, enter its team domain and audience tag instead. **Start Camberdock** saves the settings and starts the panel on the same port, without a container restart. A generated password is shown once, on that screen.

**DNS and storage options** on the sign-in step leads to the optional settings:

- **Cloudflare DNS**: a token from the *Edit zone DNS* template. **Test token** lists the zones it can see and, given an address, checks that a zone covers it. Without a token, new instances get free addresses under sslip.io.
- **Storage**: where new instances keep files.
- **Review**: every problem that would stop the panel from starting.

Every check is read-only. Nothing is created in Coolify or Cloudflare.

### Where settings are saved

The wizard writes `setup.env` to the data directory (`/data` in the provided compose files) with mode 0600. It writes only these keys: `COOLIFY_API_URL`, `COOLIFY_TOKEN`, `COOLIFY_SERVER_UUID`, `PANEL_PASSWORD`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_PROXIED`, `SERVER_IP` and `INSTANCE_STORAGE`.

A variable set in the deployment's environment always wins over `setup.env`. The wizard shows such variables as fixed and does not change them. To move a value into your deployment's environment later, set it there and delete the line from `setup.env`.

The data volume already holds backups, so protect it as you would the database. A token you type is never sent back to the browser. The wizard only reports whether one is set.

### Options

| Variable | Effect |
| --- | --- |
| `SETUP_WIZARD=off` | Exit with the configuration error instead of serving the wizard, as before. |
| `SETUP_CODE` | Use this code, at least 12 characters, instead of a random one. The log then does not print the code. |

The panel's own `/health` answers `{"ok":true,"setup":true}` during setup, so Coolify routes traffic to the wizard.

## Demo mode

Demo mode runs the panel against a simulated fleet of six instances. It never calls Coolify, Cloudflare, Docker, S3, GitHub or any other service. It reads no configuration and writes nothing to disk.

- **From the wizard**: choose **Explore a demo**. A banner marks every page, and **Back to setup** returns to the wizard.
- **As its own process**: `CAMBERDOCK_DEMO=true bun server.ts` serves the demo on `PORT` (default 3000) with no sign-in. Only use this on a trusted network. Its data is fake, but anyone who can reach it can use it.
- **Locally**: `bun run build`, then `bun scripts/demo.ts` serves it at http://127.0.0.1:43989. Set `DEMO_PORT` to change the port.

What it simulates: every page in the sidebar, with instance pages, logs, metrics, backups and deploy history. A scheduled run can be skipped or moved. Restarts, backups, upgrades, resizes, creating and deleting instances run as jobs with simulated logs. Other changes show a job that says nothing was changed. A detail that is not simulated, such as the release changelog, says so. Admin keys and addresses are fake (`*.demo.invalid`).
