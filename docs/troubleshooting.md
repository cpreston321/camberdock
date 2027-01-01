# Troubleshooting

- **Setup wizard instead of the panel**: a required setting is missing or invalid. The log lists each one. Enter the setup code from the log, or set the variables and restart. Set `SETUP_WIZARD=off` to exit with the error instead.
- **Setting ignored after the wizard**: a variable in the deployment's environment wins over `setup.env` in the data volume. Remove it from one of them.
- **Panel unhealthy**: inspect startup logs for missing authentication, a missing token or a volume unwritable by UID 1000.
- **Empty fleet**: check the API base address, token team and service image names. Standalone installs cannot resolve the internal Coolify hostname.
- **No admin key**: check sensitive-read permissions and the instance secret. Never paste secrets into an issue.
- **No metrics**: check the private proxy network. Database metrics also require the optional exec rules.
- **Storage mismatch**: revert to the original storage configuration. Preserve the existing database. Migrate with a new instance and a verified export.
- **Repeated sign-in**: verify issuer, audience, allowlist and proxy forwarding. A private window helps distinguish an old session from a configuration issue.
