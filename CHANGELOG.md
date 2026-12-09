# Changelog

## 0.2.0 — 2026-12-09

### Fixed
- **World map works again.** The map tile service started requiring an API key, which blanked the
  map. The map is now bundled (Natural Earth outlines) — no key, no network, follows the theme.
- **GCP probe no longer calls an API option that doesn't exist.** Compute Engine has no dry-run
  mode for creating VMs. The GCP probe is now a free, read-only check: is the type offered in the
  zone, and do the regional and project-wide (`GPUS_ALL_REGIONS`) GPU quotas have room?
- **AWS probe cost is stated correctly.** Capacity Reservations bill a 60-second minimum, so a
  successful probe costs about 1/60 of the hourly price per instance — not "< $0.01".
- Probe results now say *why*: no capacity, quota too low, quota unverified, not offered, or error
  (previously every failure read "no capacity").
- AWS regions newer than the built-in catalog are scanned instead of skipped, and opt-in status
  comes from AWS itself.
- Scanning "Both" clouds without a GCP project ID now warns instead of silently skipping GCP.

### Added
- **Automatic discovery of new GPU instance types** from the AWS and GCP APIs — daily in the app
  (plus a **↻ Discover** button), `--live` in the CLI. No more waiting for a release when new
  hardware launches.
- Built-in catalog updated: AWS G6f, Gr6f, G7, p5.4xlarge, P6-B200, P6-B300, P6e-GB200, P7;
  GCP A3 Edge, A4, A4X, A4X Max, A5X, G4; 19 more regions (71 total).
- CLI: `--all-gpus`, `--live`, `--version`, input validation, and probe exit codes for scripts
  (`0` available · `2` no capacity / quota / not offered · `1` error).
- `npm run smoke`: boots the desktop app and fails on any renderer error (also runs in CI).

### Changed
- Dependencies updated to current releases (Electron 45, AWS SDK v3 latest, google-auth-library 11).
  `@google-cloud/compute` was replaced by direct REST calls, removing the gRPC/protobuf stack —
  production dependencies now have no known vulnerabilities.
- CI tests on Node 22 and 24; releases use GitHub's built-in token.
- macOS releases are code-signed and notarized (no more right-click → Open) and include the `.zip`
  that the auto-updater needs. Releases are published only after all three platforms build.
- The CLI is published to npm as `gpu-hunter` (`npx gpu-hunter`).
