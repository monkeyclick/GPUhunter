# GPU Hunter

[![CI](https://github.com/monkeyclick/GPUhunter/actions/workflows/ci.yml/badge.svg)](https://github.com/monkeyclick/GPUhunter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Find where GPU capacity actually exists — across **AWS and Google Cloud**, every region and zone, before
you try to launch. A desktop app and a scriptable CLI, using your own cloud credentials.

![GPU Hunter logo](renderer/gpulogo.png)

## Quick start

```bash
git clone https://github.com/monkeyclick/GPUhunter.git && cd GPUhunter
npm install
npm start                                   # desktop app
node cli.js scan --families g6e,p5 --cloud aws   # or the CLI
```

Or grab the desktop app from [Releases](../../releases), or run the CLI straight from npm:
`npx gpu-hunter scan --families g6e --cloud aws`.

Needs Node.js 22.12+ (source / CLI) and working AWS and/or GCP credentials (see [Prerequisites](#prerequisites)).

## What it does

GPU Hunter queries your cloud accounts in real time and shows:

- **On-Demand availability** — which AZs / GCP zones actually offer a given instance type
- **Spot Placement Scores** (1–10, AWS only) — AWS's signal for how likely a Spot request will succeed.
  Scores are requested **per family** (the API scores a *set* of types as one fleet, so a score reads
  as "a Spot fleet of this family's sizes in this AZ", not a per-size guarantee)
- **Live capacity probing** — checks availability without launching an instance
  - AWS: a Capacity Reservation that is created and cancelled at once — a hard, real-time capacity
    check. Billed only if capacity exists, at the On-Demand rate for AWS's 60-second minimum
    (≈ 1/60 of the hourly price per instance)
  - GCP: free, read-only check that the machine type is offered in the zone and that both your
    regional GPU quota and project-wide `GPUS_ALL_REGIONS` quota have room. GCP has no way to test
    the capacity pool without creating a VM, so this catches quota/offering problems but is not a
    capacity guarantee
- **Always-current instance list** — new GPU instance types are discovered from the AWS and GCP
  APIs automatically (daily in the app, `--live` in the CLI), so new hardware shows up without
  waiting for an app update
- **Interactive world map** — built in and works offline; AWS circles sized and colored by best
  Spot score, GCP circles blue when the region offers requested types; click for per-AZ/zone details
- **Sortable/filterable detail table** — filter by family, region, Spot score floor, OD availability, and free text
- **CSV export** — all results with cloud, region, AZ, family, Spot score, and OD status
- **Scan cache** — last scan results are persisted and restored on relaunch
- **Auto-update** — new releases download and install automatically (packaged builds only)

---

## Getting started

### Prerequisites

#### AWS
- AWS credentials configured (any of: `~/.aws/credentials` profiles, environment variables, SSO, or instance role)
- IAM permissions (read-only): `ec2:DescribeRegions`, `ec2:DescribeInstanceTypeOfferings`,
  `ec2:DescribeInstanceTypes`, `ec2:DescribeAvailabilityZones`, `ec2:GetSpotPlacementScores`
- For probing (optional): `ec2:CreateCapacityReservation`, `ec2:CancelCapacityReservation`

<details>
<summary>Minimal IAM policy</summary>

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "GpuHunterScan",
      "Effect": "Allow",
      "Action": [
        "ec2:DescribeRegions",
        "ec2:DescribeInstanceTypeOfferings",
        "ec2:DescribeInstanceTypes",
        "ec2:DescribeAvailabilityZones",
        "ec2:GetSpotPlacementScores"
      ],
      "Resource": "*"
    },
    {
      "Sid": "GpuHunterProbe",
      "Effect": "Allow",
      "Action": ["ec2:CreateCapacityReservation", "ec2:CancelCapacityReservation"],
      "Resource": "*"
    }
  ]
}
```

Drop the second statement if you never want GPU Hunter to create (billable) reservations.
</details>

#### GCP
- A GCP Project ID
- Either Application Default Credentials (`gcloud auth application-default login`) or a service account key file
- IAM role: `roles/compute.viewer` — covers scanning, type discovery, and the probe check
  (machine types, regional quotas, and the project-wide `GPUS_ALL_REGIONS` quota).
  GPU Hunter never creates resources on GCP

#### Runtime
- [Node.js](https://nodejs.org/) 22.12 or later
- (Or download a pre-built release — no Node required)

### Installation

#### From source

```bash
git clone https://github.com/monkeyclick/GPUhunter.git
cd GPUhunter
npm install
npm start
```

#### Pre-built releases

Download the latest `.dmg` (macOS), `.exe` (Windows), or `.AppImage` (Linux) from the
[Releases page](../../releases) — CI builds them for every version tag. Installed apps update
themselves when a new version is published.

> **macOS:** releases are signed with an Apple Developer ID and notarized, so they open normally
> and update themselves. **Windows:** builds aren't code-signed yet, so SmartScreen may warn on
> first run — choose *More info → Run anyway*.

---

## Supported instance families

### Automatic discovery of new instance types

You don't have to wait for a GPU Hunter release when AWS or Google launches new GPU hardware.
GPU Hunter asks the clouds which GPU types exist and adds any it doesn't know about:

- **Desktop app:** runs in the background once a day (with your sidebar credentials) and caches the
  result. Click **↻ Discover** to run it on demand. New families get a **NEW** badge.
  Previous-generation types are skipped.
- **CLI:** add `--live` to `scan` or `list-types`.

AWS discovery uses `DescribeInstanceTypes` (every type with `GpuInfo`). GCP discovery lists
accelerator-optimized machine types (any with attached `accelerators`). The built-in catalog below
supplies friendly names and is used offline; discovery only adds to it.

### AWS — built-in catalog

| Family | GPU | VRAM / GPU | Notes |
|--------|-----|------|-------|
| g3, g3s | NVIDIA M60 | 8 GB | Previous generation |
| g4ad | AMD Radeon Pro V520 | 8 GB | |
| g4dn | NVIDIA T4 | 16 GB | |
| g5 | NVIDIA A10G | 24 GB | |
| g5g | NVIDIA T4G | 16 GB | Graviton2 (arm64) |
| g6 | NVIDIA L4 | 24 GB | |
| g6f | NVIDIA L4 (fractional) | 3–12 GB | GPU slices |
| gr6, gr6f | NVIDIA L4 | 24 / 12 GB | Memory-optimized |
| g6e | NVIDIA L40S | 48 GB | |
| g7 | NVIDIA RTX PRO 4500 Blackwell | 32 GB | |
| g7e | NVIDIA RTX PRO 6000 Blackwell | 96 GB | |
| p3, p3dn | NVIDIA V100 | 16 / 32 GB | Previous generation |
| p4d, p4de | NVIDIA A100 | 40 / 80 GB | |
| p5 | NVIDIA H100 | 80 GB | incl. single-GPU p5.4xlarge |
| p5e, p5en | NVIDIA H200 | 141 GB | |
| p6-b200 | NVIDIA B200 | 179 GB | |
| p6-b300 | NVIDIA B300 | 268 GB | |
| p6e-gb200 | NVIDIA GB200 | 185 GB | UltraServer |
| p7-rubin, p7-verarubin, p7n-verarubin | NVIDIA Rubin | 252–288 GB | |

Also includes I-series NVMe storage families (i3, i4i, i4g, i7i, i7ie) for reference.

> Some of the newest P-families are sold mainly through Capacity Blocks or UltraServers, so
> On-Demand offerings and Spot scores may be empty for them.

### GCP — built-in catalog

| Family | GPU | VRAM / GPU |
|--------|-----|------|
| g2-standard | NVIDIA L4 | 24 GB |
| g4-standard | NVIDIA RTX PRO 6000 Blackwell | 96 GB |
| a2-highgpu, a2-megagpu | NVIDIA A100 | 40 GB |
| a2-ultragpu | NVIDIA A100 | 80 GB |
| a3-highgpu, a3-megagpu, a3-edgegpu | NVIDIA H100 | 80 GB |
| a3-ultragpu | NVIDIA H200 | 141 GB |
| a4-highgpu | NVIDIA B200 | 180 GB |
| a4x-highgpu | NVIDIA GB200 | 186 GB |
| a4x-maxgpu | NVIDIA GB300 | 279 GB |
| a5x-highgpu | NVIDIA Vera Rubin | 288 GB |

**44 families, 159 instance types, and 71 regions (34 AWS + 37 GCP) built in, plus whatever live discovery finds.**
N1 VMs with attached GPUs (T4/V100/P4) are not yet covered.

---

## Command-line (CLI)

A headless CLI ships alongside the desktop app — same scan and probe logic, no window. Useful for scripting, CI, and remote shells. Requires **Node 22.12+**.

```bash
npx gpu-hunter --help            # run without installing
npm install -g gpu-hunter        # or install the `gpuhunter` command
gpuhunter --help
node cli.js --help               # from a source checkout
```

The npm package contains only the CLI and the cloud SDKs (about 31 kB of GPU Hunter code), not Electron.

It uses the **same credentials** as the GUI: AWS via `--profile` or the default credential chain, GCP via `--gcp-project` plus Application Default Credentials or `--gcp-key`.

### Commands

| Command | Purpose |
| --- | --- |
| `scan` | Scan for on-demand offerings and Spot placement scores |
| `probe` | Check one (zone, type, count). AWS: creates and immediately cancels a capacity reservation (billed ≥ 60 s only if capacity exists). GCP: free read-only offering + quota check |
| `list-types` | List instance families and sizes (`--live` to include newly discovered ones) |
| `list-regions` | List known AWS & GCP regions |

### Examples

```bash
# Scan both clouds for p5 + g5 capacity
gpuhunter scan --families p5,g5 --cloud both --profile prod --gcp-project my-proj

# Spot scores only, filter to score >= 7, in us regions
gpuhunter scan --families g5 --mode spot --min-score 7 --region us

# Machine-readable output for scripting
gpuhunter scan --families p5 --json | jq '.rows[] | select(.spotScore > 7)'
gpuhunter scan --families g5 --csv results.csv

# Every GPU family AWS offers today — including ones newer than this release
gpuhunter scan --all-gpus --live --cloud aws --min-score 7

# Verify real capacity (AWS: reservation created and cancelled; billed ≥60 s if capacity exists)
gpuhunter probe --az us-east-1a --type p5.48xlarge --yes
# GCP: free offering + quota check for 2 VMs
gpuhunter probe --zone us-central1-a --type a3-highgpu-8g --count 2 --gcp-project my-proj
```

By default `scan` prints an aligned table. Live progress appears on stderr only in an interactive
terminal, so piped output and CI logs stay clean. Useful flags: `--all-gpus` (every GPU family for
the chosen cloud), `--live` (include types discovered from the cloud APIs), `--regions`,
`--include-opt-in`, `--target-capacity`, `--sort`/`--asc`, `--json`, `--csv`. See `gpuhunter --help`
for the full list.

`probe` exit codes, for scripts: `0` available / checks pass · `2` no capacity, quota too low or unverified, or not offered · `1` error.

---

## Usage

### Cloud selector
Pick **AWS**, **GCP**, or **Both** in the sidebar before scanning. The selected cloud determines which instance families are shown and which credentials are used.

### AWS scan
1. Enter a named profile from `~/.aws/credentials`, or leave blank for environment variables / SSO.
2. Check the instance families and sizes to scan.
3. Set target capacity and pricing mode (On-Demand, Spot, or Both).
4. Click **Scan for capacity**.

### GCP scan
1. Enter your **GCP Project ID** in the sidebar.
2. Optionally provide a path to a service account key file (leave blank to use ADC).
3. Select GCP instance families.
4. Click **Scan for capacity**.

### Both clouds
Select **Both** to scan AWS and GCP simultaneously. Results are merged into a single map and detail table with a **Cloud** column (AWS / GCP) for context.

---

### Map tab

The world map is built into the app (no map service, API key, or internet connection needed). Circles represent regions. AWS circles are colored and sized by the best Spot score found; GCP circles are blue when the region offers any of the requested types (GCP has no Spot score signal) and sized by how many types are offered. Click a circle for a popup with per-AZ/zone details. The **Region summary** panel lets you filter and sort; clicking a row jumps to the Detail table.

### Detail table tab

Full row-level data. Filters: family, region, Spot score floor, OD availability, and free text. Select rows and click **Send to Probe** to queue them for capacity probing. Export all results as CSV.

### Probe tab

Checks capacity without launching an instance:

| Cloud | Method | Cost | Strength |
|-------|--------|------|----------|
| AWS | On-Demand Capacity Reservation for the requested count, cancelled immediately | Free if there's no capacity. Otherwise the On-Demand rate × count for AWS's **60-second minimum** (≈ 1/60 of the hourly price, e.g. about $1 for one p5.48xlarge) | Hard real-time capacity check |
| GCP | Read-only: machine type offered in the zone, plus room in both the regional GPU quota and the project-wide `GPUS_ALL_REGIONS` quota for the count | Free | Catches the common failures (quota, not offered); **not** a capacity guarantee |

Result labels:
- **available** (AWS) — capacity confirmed right now.
- **checks pass** (GCP) — the type is offered and both quotas fit; actual capacity can still be exhausted.
- **quota unverified** (GCP) — the type is offered, but a quota couldn't be read or matched. Treated as
  a failure (CLI exit 2) — check IAM & Admin → Quotas yourself.
- **no capacity** — AWS returned `InsufficientInstanceCapacity`.
- **quota too low** — your account/project limit is the blocker; request an increase.
- **not offered** — the type doesn't exist in that zone.
- **error** — anything else (permissions, credentials, invalid input); hover for details.

If AWS creates a reservation but the cancel call fails, GPU Hunter tells you the reservation ID. It also
expires on its own after 2 minutes.

Tick the confirmation checkbox before running probes.

### Defaults & Preferences

Click the ⚙ icon to open the Defaults modal:
- AWS profile, GCP project ID and key file
- Default cloud selector (AWS / GCP / Both)
- Default GPU types pre-checked on launch
- Preferred regions, pricing mode, target capacity
- Probe defaults

---

## Notes

- Spot Placement Scores are AWS-only. GPU Hunter requests them **one family per call** (the API scores the supplied type set as a single fleet, so mixing families would produce meaningless blended scores), parallelized across 4 concurrent workers.
- Offerings data is fetched in parallel across up to 8 regions concurrently.
- GCP uses `aggregatedList`, filtered server-side to the requested machine types, for a single multi-zone pass.
- AWS regions enabled on your account but newer than the built-in catalog are still scanned; they just
  can't be drawn on the map until the catalog has their coordinates (you'll see a warning).
- Scan results are cached locally and restored on next launch.

---

## Privacy & safety

- **Your credentials stay on your machine.** GPU Hunter uses the standard AWS / Google credential
  chains; it stores only the profile name, project ID, and key-file *path* you type in.
- **No telemetry, no third-party services.** The only network calls are to the AWS and Google Cloud
  APIs with your credentials, plus GitHub Releases for app updates (packaged builds only). The map
  is bundled; the app's Content-Security-Policy blocks every other connection.
- **Read-only by default.** Scanning, discovery, and the GCP check only read. The one action that
  creates anything is the AWS probe, which asks for confirmation (checkbox in the app, prompt or
  `--yes` in the CLI) and cancels the reservation immediately. A least-privilege IAM policy is
  [above](#aws) — drop the probe statement to make GPU Hunter strictly read-only.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Failed to list AWS regions. Check credentials.` | Run `aws sts get-caller-identity` with the same profile. For SSO profiles run `aws sso login --profile NAME` first. |
| Spot scores are all empty | The account needs `ec2:GetSpotPlacementScores`. Also check you picked **Spot** or **Both** mode. |
| `Could not load the default credentials` (GCP) | Run `gcloud auth application-default login`, or point the key-file field / `--gcp-key` at a service-account JSON. |
| `Permission denied (HTTP 403)` (GCP) | Give the account `roles/compute.viewer` on the project and make sure the Compute Engine API is enabled. |
| A brand-new instance type is missing | Click **↻ Discover** (app) or add `--live` (CLI). |
| macOS says the app is damaged / unidentified | Use a release from 0.2.0 on (signed and notarized). Older builds: right-click → **Open** the first time. |

---

## Development

```bash
npm install
npm test          # unit tests (no cloud credentials needed — APIs are mocked)
npm run smoke     # launches the desktop app headlessly-ish and fails on any renderer error
npm start         # run the app
```

The world map is bundled (`renderer/vendor/world.js`, Natural Earth 1:50m country outlines, public
domain), so the app needs no map tiles, API key, or network for the map. To regenerate it:

```bash
curl -LO https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_50m_admin_0_countries.geojson
python3 scripts/build-world-map.py ne_50m_admin_0_countries.geojson renderer/vendor/world.js
```

CI runs the tests on Node 22 and 24, audits production dependencies, and boots the Electron app
under Xvfb on every push.

### Contributing

Issues and pull requests are welcome. Some pointers:

- **Code layout:** `aws.js` / `gcp.js` are the only modules that talk to the clouds. `core/` holds
  logic shared by the app and the CLI. `renderer/` is the UI; `renderer/catalog.js` is the built-in
  instance and region catalog.
- **Missing a GPU family?** Live discovery usually picks it up on its own. To give it a friendly
  name and VRAM figure, add it to `INSTANCE_FAMILIES` in `renderer/catalog.js`.
- **Missing a region on the map?** Add its coordinates to `REGIONS` in the same file.
- **Before opening a PR:** run `npm test && npm run smoke`. New cloud logic should come with a test
  that mocks the API (see `test/aws.test.js` and `test/gcp.test.js`).

See [CHANGELOG.md](CHANGELOG.md) for what changed between versions.

---

## Building a release

```bash
npm run dist:mac    # macOS .dmg
npm run dist:win    # Windows .exe
npm run dist:linux  # Linux .AppImage
npm run release     # all platforms + publish to GitHub Releases
```

Pushing a `v*` tag (matching `version` in `package.json`) builds all three platforms in CI, uploads
them to a draft GitHub Release, and publishes the release once every platform succeeded — which
triggers the in-app auto-updater for existing installs.

macOS signing and notarization use these repository secrets (the build is unsigned if they're absent):

| Secret | What |
|---|---|
| `CSC_LINK` | Developer ID Application certificate, exported as `.p12`, base64-encoded |
| `CSC_KEY_PASSWORD` | The `.p12` export password |
| `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` | App Store Connect API key (contents of the `.p8`), its Key ID, and Issuer ID |
| *or* `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | Apple ID notarization instead of an API key |

The CLI is published to npm separately: `npm publish` from a clean checkout of the release tag.

---

## License

MIT

---

[![Buy Me A Coffee](https://img.shields.io/badge/Buy%20Me%20A%20Coffee-support-yellow?logo=buymeacoffee)](https://buymeacoffee.com/monkeydooz)
