# Releasing

## Cut a release

1. Give the version a `## <version>` section in CHANGELOG.md. Its notes travel in the image, because panels show them before they download anything. Put anything people must do first under `### Before you update` there: such a release never installs itself.
2. Set the same version in package.json, merge, and push a tag such as `v0.3.0-beta.1`. The tag runs Verify, checks the tag against package.json, and builds and smoke-tests the image. It uploads nothing.
3. Select the tag in the **Build versioned image** workflow and turn on **Publish the verified tag to GHCR**. It builds for x86-64 and ARM, then moves the version and `latest` to them.

`install.sh` downloads `latest`, so the package has to be public for it to work. Panels that follow `latest` install a release by themselves, so publish only what you would run yourself.

The smoke test runs the image without a network on a disposable volume: a fresh start, then restarts with settings from earlier versions. It covers the panel's settings only.

## Test on a blank server

Do this before a release that touches the installer, updates, backups or rebuilds. Use a disposable Linux server or virtual machine.

1. Run `install.sh`, open the link it prints and finish setup. `sudo camberdock check` should have no errors.
2. Create an instance, deploy functions, and store documents and files.
3. Back it up, change the data, restore, and compare the documents and files.
4. On an instance that uses a bucket: rebuild and undo, then rebuild, deploy and finish. Stop the panel in the middle of another rebuild and check that the old copy comes back.
5. Update from the previous release. Then point it at an image that does not start, and check that the version before it returns.
6. Uninstall and keep the data, install again, and check that settings and backups are still there. Uninstall again and delete the data. The instances have to keep running throughout.

Features that need outside accounts have to be tested with them: Cloudflare Access and DNS, an OIDC proxy, pull request previews, moves between two servers, and each alert channel. Use disposable accounts and data.

## Design limits

- One panel per data volume. State is kept in JSON files that one process writes, so do not run several replicas.
- The panel needs Coolify to find, start and stop instances. It does not manage Docker projects without it.
- `bun run benchmark` measures against a loopback server with 10 ms of added delay. It says nothing about the speed of a real Coolify.
