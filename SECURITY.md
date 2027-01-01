# Security

## Report a vulnerability

Use [private vulnerability reporting](https://github.com/cpreston321/camberdock/security/advisories/new) on GitHub. Please do not open a public issue. Include the version, what an attacker gains and the smallest steps that show it, with made-up data. Never send real logs, environment files, backups or screenshots with real data.

During the beta only the newest release gets fixes.

## What the panel can do

Treat it like root access to your Convex fleet. By default everyone who can sign in is an owner. Owners can read admin keys, deploy code, and replace or delete data. Set up [team roles](docs/access-control.md) before you invite anyone.

- Keep it behind HTTPS and a strong sign-in, such as Cloudflare Access. Never expose the Docker socket, its proxy or the Convex dashboard port directly.
- The Docker proxy allows reading containers and managing images, and those reads can reveal secrets. The optional database override also allows commands in matching Postgres containers, and the proxy cannot limit which commands. The standalone deployment has neither.
- Code from linked repositories is installed and bundled in a separate container without a network, secrets or rights, and that container is thrown away afterwards. The code can still read and change the instance it is deployed to. Only link repositories you trust with that data.
- The data volume and the backups hold credentials and your data. Protect them like production secrets.
- Hiding secrets in logs is best effort. If you log requests in front of the panel, leave out the query string of dashboard tickets.
