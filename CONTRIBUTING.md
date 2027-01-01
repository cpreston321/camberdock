# Contributing

Use Bun 1.5.0 with zip, unzip, tar and Docker. Run from the repository root.

```sh
bun install --frozen-lockfile
bun run check
bun run build
bun test tests --parallel
bun run benchmark
docker build -t camberdock:review .
scripts/smoke.sh
```

The web build creates the assets used by integration tests. Tests start loopback services with synthetic credentials. Never connect tests to production. The demo script serves the panel against a simulated fleet that makes no outbound requests. See [demo mode](docs/first-run.md#demo-mode).

The maintainer's own panel follows the `live` branch. When Verify passes on `main`, `live.yml` moves `live` to that commit. Do not commit to `live`.

Keep provider code in server/providers, shared types in shared and UI features in web/src. Add tests for permission failures and opt-in behavior. Include migration instructions for settings or persisted state changes. Use synthetic examples in issues and screenshots. See SECURITY.md for sensitive reports.
