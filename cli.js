#!/usr/bin/env node
// GPU Hunter CLI — a terminal front-end over the same scan/probe logic the
// Electron app uses. Zero runtime deps beyond the cloud SDKs already in the project.

const readline = require("readline");
const { runScan } = require("./core/scan");
const { discoverCatalog } = require("./core/discover");
const aws = require("./aws");
const gcp = require("./gcp");
const {
  INSTANCE_FAMILIES,
  REGIONS,
  GCP_REGIONS,
  cloudOf,
  mergeFamilies,
} = require("./renderer/catalog");
const { version: VERSION } = require("./package.json");
const { toCsv, odLabel } = require("./renderer/format");

// ---- tiny arg parser ------------------------------------------------------
// Supports: --flag value, --flag=value, and boolean --flag.
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      let key = a.slice(2);
      let val;
      const eq = key.indexOf("=");
      if (eq !== -1) {
        val = key.slice(eq + 1);
        key = key.slice(0, eq);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        val = argv[++i];
      } else {
        val = true; // boolean flag
      }
      out[key] = val;
    } else {
      out._.push(a);
    }
  }
  return out;
}

const list = (v) => (v ? String(v).split(",").map((s) => s.trim()).filter(Boolean) : []);
const err = (msg) => {
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(1);
};

function oneOf(args, key, allowed, fallback) {
  const v = args[key] ?? fallback;
  if (!allowed.includes(v)) err(`--${key} must be one of: ${allowed.join(", ")} (got "${v}").`);
  return v;
}

function positiveInt(args, key, fallback, max = Infinity) {
  if (args[key] == null) return fallback;
  // A flag given without a value parses as `true` — that's a mistake, not 1.
  const n = typeof args[key] === "string" && args[key].trim() !== "" ? Number(args[key]) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > max) {
    err(`--${key} must be a whole number from 1 to ${max === Infinity ? "∞" : max} (got "${args[key]}").`);
  }
  return n;
}

// Static catalog, plus live-discovered GPU types when --live is given.
async function loadFamilies(args) {
  if (!args.live) return INSTANCE_FAMILIES;
  const cloud = oneOf(args, "cloud", ["aws", "gcp", "both"], args["gcp-project"] ? "both" : "aws");
  process.stderr.write("Discovering GPU instance types from the cloud APIs…\n");
  const found = await discoverCatalog({
    cloud,
    profile: args.profile || null,
    gcpProjectId: args["gcp-project"] || null,
    gcpKeyFile: args["gcp-key"] || null,
  });
  for (const e of found.errors) process.stderr.write(`warn: ${e.message}\n`);
  const { families, added } = mergeFamilies(INSTANCE_FAMILIES, found.families);
  if (added.length) process.stderr.write(`Found ${added.length} type(s) not in the built-in catalog: ${added.join(", ")}\n`);
  return families;
}

const SORT_KEYS = ["spotScore", "region", "az", "instanceType", "family", "cloud", "ondemandOffered"];

// ---- output helpers -------------------------------------------------------
function renderTable(rows, columns) {
  const widths = columns.map((c) =>
    Math.max(c.label.length, ...rows.map((r) => String(c.get(r) ?? "").length), 0)
  );
  const pad = (s, w) => String(s ?? "").padEnd(w);
  const line = (cells) => cells.map((c, i) => pad(c, widths[i])).join("  ").trimEnd();
  const out = [line(columns.map((c) => c.label))];
  out.push(line(widths.map((w) => "-".repeat(w))));
  for (const r of rows) out.push(line(columns.map((c) => c.get(r))));
  return out.join("\n");
}

// ---- commands -------------------------------------------------------------
async function cmdScan(args) {
  const cloud = oneOf(args, "cloud", ["aws", "gcp", "both"], "both");
  const mode = oneOf(args, "mode", ["ondemand", "spot", "both"], "both");
  const sortKey = oneOf(args, "sort", SORT_KEYS, "spotScore");
  const targetCapacity = positiveInt(args, "target-capacity", 1, 2000);
  const minScore = positiveInt(args, "min-score", null, 10); // validated before any API call
  const catalog = await loadFamilies(args);
  let types = list(args.types);
  const families = list(args.families);
  if (args["all-gpus"]) {
    for (const [fam, meta] of Object.entries(catalog)) {
      if (meta.gpu && (cloud === "both" || cloudOf(meta) === cloud)) families.push(fam);
    }
  }
  if (families.length) {
    for (const f of families) {
      const meta = catalog[f];
      if (!meta) err(`Unknown family "${f}". Run "gpuhunter list-types" to see options.`);
      types.push(...meta.sizes);
    }
  }
  if (!types.length) {
    err('Select instance types with --types or --families (e.g. --families g5,p5). See "gpuhunter list-types".');
  }
  types = [...new Set(types)];

  // A typo'd type silently matches nothing in the cloud APIs — warn up front.
  const known = new Set(Object.values(catalog).flatMap((m) => m.sizes));
  const unknown = types.filter((t) => !known.has(t));
  if (unknown.length) {
    process.stderr.write(
      `warn: unknown instance type(s): ${unknown.join(", ")} — not in the catalog; they will still be sent to the cloud APIs.\n`
    );
  }

  // Live progress only on a terminal — "\r" redraws would garble logs and pipes.
  const tty = process.stderr.isTTY;
  const onProgress = (phase, done, total, label) => {
    if (!tty) return;
    const t = total ? `${done}/${total}` : `${done}`;
    process.stderr.write(`\r${phase}: ${t}${label ? ` (${label})` : ""}`.padEnd(70));
  };

  let result;
  try {
    result = await runScan({
      cloud,
      mode,
      instanceTypes: types,
      targetCapacity,
      profile: args.profile || null,
      gcpProjectId: args["gcp-project"] || null,
      gcpKeyFile: args["gcp-key"] || null,
      preferredRegions: list(args.regions),
      includeOptIn: !!args["include-opt-in"],
      onProgress,
    });
  } catch (e) {
    process.stderr.write("\n");
    err(e.message || String(e));
  }
  if (tty) process.stderr.write("\r" + " ".repeat(70) + "\r"); // clear progress line

  // ---- client-side filters (mirror the GUI detail table) ----
  let rows = result.rows;
  if (minScore != null) rows = rows.filter((r) => (r.spotScore ?? -1) >= minScore);
  if (args.region) rows = rows.filter((r) => r.region.includes(String(args.region)));
  if (args.family) rows = rows.filter((r) => r.family === args.family);

  // ---- sort ----
  const dir = args.asc ? 1 : -1;
  rows.sort((a, b) => {
    const av = a[sortKey], bv = b[sortKey];
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
    return String(av).localeCompare(String(bv)) * dir;
  });

  // ---- output ----
  if (args.json) {
    process.stdout.write(JSON.stringify({ rows, errors: result.errors }, null, 2) + "\n");
    return;
  }
  if (args.csv != null) {
    const csv = toCsv(rows);
    if (typeof args.csv === "string") {
      require("fs").writeFileSync(args.csv, csv);
      process.stderr.write(`Wrote ${rows.length} rows to ${args.csv}\n`);
    } else {
      process.stdout.write(csv + "\n");
    }
    return;
  }

  if (!rows.length) {
    process.stderr.write("No matching capacity found.\n");
  } else {
    const columns = [
      { label: "CLOUD", get: (r) => r.cloud || "aws" },
      { label: "REGION", get: (r) => r.region },
      { label: "AZ", get: (r) => r.az || "" },
      { label: "TYPE", get: (r) => r.instanceType },
      { label: "FAMILY", get: (r) => r.family },
      { label: "SPOT", get: (r) => (r.spotScore ?? "–") },
      { label: "OD", get: (r) => odLabel(r.ondemandOffered) || "?" },
    ];
    process.stdout.write(renderTable(rows, columns) + "\n");
  }
  let summary = `\n${rows.length} (region, AZ, type) rows`;
  if (result.errors.length) summary += ` · ${result.errors.length} warnings`;
  process.stderr.write(summary + "\n");
  if (result.errors.length && args.verbose) {
    for (const e of result.errors) process.stderr.write(`  warn: ${e.message || JSON.stringify(e)}\n`);
  }
}

// us-east-1a → us-east-1. Only for standard AZs: Local Zones and Wavelength
// zones (us-west-2-lax-1a, us-east-1-wl1-bos-wlz-1) don't map this way.
function regionFromAz(az) {
  return /^[a-z]{2}(-[a-z]+)+-\d[a-z]$/.test(az) ? az.slice(0, -1) : null;
}

// Exit codes: 0 available / checks pass · 2 no capacity / not offered / quota · 1 error
const probeExit = (res) => (res.success ? 0 : res.reason === "error" ? 1 : 2);

async function cmdProbe(args) {
  const cloud = oneOf(args, "cloud", ["aws", "gcp"], args.zone ? "gcp" : "aws");
  const type = args.type;
  const count = positiveInt(args, "count", 1, 64);
  if (!type || type === true) err("--type is required.");

  if (cloud === "gcp") {
    const zone = args.zone;
    if (!zone) err("--zone is required for GCP probes (e.g. us-central1-a).");
    if (!args["gcp-project"]) err("--gcp-project is required for GCP probes.");
    process.stderr.write(`Checking GCP (read-only, free): ${count}× ${type} in ${zone}…\n`);
    const res = await gcp.checkAvailability({
      projectId: args["gcp-project"],
      zone,
      machineType: type,
      count,
      keyFile: args["gcp-key"] || null,
    });
    process.stdout.write((res.success ? "✓ " : "✗ ") + res.message + "\n");
    process.exit(probeExit(res));
  }

  // AWS — creates a short-lived capacity reservation, then cancels it.
  const az = args.az;
  if (!az || az === true) err("--az is required for AWS probes (e.g. us-east-1a).");
  const region = args.region || regionFromAz(String(az));
  if (!region) err(`--region is required for AZ "${az}" (it can only be inferred from standard AZs like us-east-1a).`);

  if (!args.yes) {
    if (!process.stdin.isTTY) err("Refusing to create a billable reservation without a terminal — pass --yes to confirm.");
    const ok = await confirm(
      `This creates an AWS capacity reservation for ${count}× ${type} in ${az} and cancels it at once.\n` +
        `If capacity exists it is billed at the On-Demand rate for AWS's 60-second minimum\n` +
        `(≈ 1/60 of the hourly price × ${count}). Continue? [y/N] `
    );
    if (!ok) {
      process.stderr.write("Aborted.\n");
      process.exit(1);
    }
  }
  process.stderr.write(`Probing AWS: ${count}× ${type} in ${az}…\n`);
  const res = await aws.probeCapacity({ region, az, instanceType: type, count, profile: args.profile || null });
  process.stdout.write((res.success ? "✓ " : "✗ ") + res.message + "\n");
  process.exit(probeExit(res));
}

function confirm(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question, (ans) => {
      rl.close();
      resolve(/^y(es)?$/i.test(ans.trim()));
    });
  });
}

async function cmdListTypes(args) {
  const catalog = await loadFamilies(args);
  if (args.json) {
    process.stdout.write(JSON.stringify(catalog, null, 2) + "\n");
    return;
  }
  const rows = Object.entries(catalog).map(([fam, m]) => ({
    family: m.discovered ? `${fam} *` : fam,
    cloud: cloudOf(m),
    gpu: m.gpu || m.spec || "",
    vram: m.vramGb ? `${m.vramGb} GB` : "",
    sizes: m.sizes.join(", "),
  }));
  const columns = [
    { label: "FAMILY", get: (r) => r.family },
    { label: "CLOUD", get: (r) => r.cloud },
    { label: "GPU / SPEC", get: (r) => r.gpu },
    { label: "VRAM", get: (r) => r.vram },
    { label: "SIZES", get: (r) => r.sizes },
  ];
  process.stdout.write(renderTable(rows, columns) + "\n");
  const nTypes = Object.values(catalog).reduce((n, m) => n + m.sizes.length, 0);
  process.stderr.write(`\n${rows.length} families · ${nTypes} instance types${args.live ? " (* = found by live discovery)" : ""}\n`);
}

function cmdListRegions(args) {
  if (args.json) {
    process.stdout.write(JSON.stringify(REGIONS, null, 2) + "\n");
    return;
  }
  const rows = Object.entries(REGIONS).map(([code, [lat, lon, name, optIn]]) => ({
    code,
    cloud: GCP_REGIONS.has(code) ? "gcp" : "aws",
    name,
    optIn: optIn ? "yes" : "",
  }));
  const columns = [
    { label: "REGION", get: (r) => r.code },
    { label: "CLOUD", get: (r) => r.cloud },
    { label: "NAME", get: (r) => r.name },
    { label: "OPT-IN", get: (r) => r.optIn },
  ];
  process.stdout.write(renderTable(rows, columns) + "\n");
  process.stderr.write(`\n${rows.length} regions\n`);
}

const HELP = `GPU Hunter — find GPU instance capacity across AWS & GCP

Usage: gpuhunter <command> [options]

Commands:
  scan           Scan for on-demand offerings and Spot placement scores
  probe          Verify capacity for one (zone, type): AWS creates & cancels a
                 capacity reservation (billed ≥60 s if capacity exists); GCP runs a
                 free read-only offering + quota check
  list-types     List known instance families and sizes (--live to ask the clouds)
  list-regions   List known AWS & GCP regions

scan options:
  --cloud aws|gcp|both         (default both)
  --mode ondemand|spot|both    (default both)
  --types t1,t2                AWS use ".", GCP use "-" (e.g. g5.xlarge,a3-highgpu-8g)
  --families f1,f2             expand a whole family (e.g. --families g5,p5)
  --all-gpus                   every GPU family for the chosen --cloud
  --live                       also discover GPU types from the cloud APIs, so
                               brand-new instance types work without an update
  --target-capacity N          target for Spot placement scores (default 1)
  --profile NAME               AWS named profile (else default credential chain)
  --gcp-project ID             GCP project id (required for GCP)
  --gcp-key PATH               GCP service-account key file (else ADC)
  --regions r1,r2              restrict AWS scan to these regions
  --include-opt-in             include AWS opt-in regions
  --min-score N                filter rows to Spot score >= N
  --region SUBSTR              filter rows whose region contains SUBSTR
  --family F                   filter rows to one family
  --sort KEY [--asc]           spotScore|region|az|instanceType|family|cloud|
                               ondemandOffered (default spotScore, descending)
  --json                       emit JSON to stdout
  --csv [FILE]                 emit CSV (to FILE, or stdout if omitted)
  --verbose                    print scan warnings

probe options:
  --cloud aws|gcp              (inferred from --az / --zone if omitted)
  --region R --az AZ           AWS target (e.g. --region us-east-1 --az us-east-1a)
  --zone Z                     GCP target (e.g. --zone us-central1-a)
  --type T --count N           instance type and count (default 1, max 64)
  --profile / --gcp-project / --gcp-key   credentials, as for scan
  --yes                        skip the AWS cost-confirmation prompt
  exit code: 0 available / checks pass · 2 no capacity, quota too low or
             unverified, not offered · 1 error

global options:
  --help, --version

Examples:
  gpuhunter scan --families p5,g5 --cloud both --gcp-project my-proj
  gpuhunter scan --families p5 --json | jq '.rows[] | select(.spotScore>7)'
  gpuhunter scan --all-gpus --live --cloud aws --min-score 7
  gpuhunter probe --az us-east-1a --type p5.48xlarge --yes
`;

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  const cmd = args._[0];

  if (args.version || cmd === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (!cmd || args.help || cmd === "help") {
    process.stdout.write(HELP);
    return;
  }
  switch (cmd) {
    case "scan": return cmdScan(args);
    case "probe": return cmdProbe(args);
    case "list-types": return cmdListTypes(args);
    case "list-regions": return cmdListRegions(args);
    default:
      err(`Unknown command "${cmd}". Run "gpuhunter --help".`);
  }
}

if (require.main === module) {
  main().catch((e) => err(e.stack || e.message || String(e)));
}

module.exports = { parseArgs, regionFromAz };
