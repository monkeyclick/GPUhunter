const test = require("node:test");
const assert = require("node:assert/strict");
const { parseArgs } = require("../cli");
const { toCsv, odLabel, CSV_HEADER } = require("../renderer/format");
const { chunkByFamily } = require("../aws");

test("parseArgs handles --flag value, --flag=value, boolean flags, and positionals", () => {
  const args = parseArgs(["scan", "--families", "g5,p5", "--min-score=7", "--json", "--csv"]);
  assert.deepEqual(args._, ["scan"]);
  assert.equal(args.families, "g5,p5");
  assert.equal(args["min-score"], "7");
  assert.equal(args.json, true);
  assert.equal(args.csv, true);
});

test("parseArgs: a value starting with '--' is not swallowed as the previous flag's value", () => {
  const args = parseArgs(["--verbose", "--sort", "region"]);
  assert.equal(args.verbose, true);
  assert.equal(args.sort, "region");
});

test("toCsv escapes quotes and renders OD tri-state", () => {
  const rows = [
    { cloud: "aws", region: "us-east-1", az: 'a"b', instanceType: "g5.xlarge", family: "g5", spotScore: 7, ondemandOffered: true },
    { region: "us-west-2", az: null, instanceType: "p5.48xlarge", family: "p5", spotScore: null, ondemandOffered: null },
  ];
  const lines = toCsv(rows).split("\n");
  assert.equal(lines[0], CSV_HEADER.map((h) => `"${h}"`).join(","));
  assert.equal(lines[1], '"aws","us-east-1","a""b","g5.xlarge","g5","7","yes"');
  assert.equal(lines[2], '"aws","us-west-2","","p5.48xlarge","p5","",""');
});

test("odLabel tri-state", () => {
  assert.equal(odLabel(true), "yes");
  assert.equal(odLabel(false), "no");
  assert.equal(odLabel(null), "");
});

test("chunkByFamily never mixes families in one Spot score request", () => {
  const chunks = chunkByFamily(["g5.xlarge", "p5.48xlarge", "g5.2xlarge", "g6.xlarge"]);
  for (const chunk of chunks) {
    const fams = new Set(chunk.map((t) => t.split(".")[0]));
    assert.equal(fams.size, 1, `mixed chunk: ${chunk}`);
  }
  assert.equal(chunks.flat().length, 4);
  assert.equal(chunks.length, 3); // g5 (2 types), p5, g6
});

test("chunkByFamily splits an oversized family at the 25-type API cap", () => {
  const big = Array.from({ length: 30 }, (_, i) => `fake.${i}xlarge`);
  const chunks = chunkByFamily(big);
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every((c) => c.length <= 25));
  assert.equal(chunks.flat().length, 30);
});

const { regionFromAz } = require("../cli");

test("regionFromAz infers the region only for standard AZs", () => {
  assert.equal(regionFromAz("us-east-1a"), "us-east-1");
  assert.equal(regionFromAz("ap-southeast-2c"), "ap-southeast-2");
  assert.equal(regionFromAz("us-west-2-lax-1a"), null);
  assert.equal(regionFromAz("us-east-1-wl1-bos-wlz-1"), null);
});

test("discoverCatalog says when GCP was skipped instead of reporting 'up to date'", async () => {
  const { discoverCatalog } = require("../core/discover");
  const res = await discoverCatalog({ cloud: "gcp", gcpProjectId: null });
  assert.deepEqual(res.families, {});
  assert.match(res.errors.map((e) => e.message).join(), /GCP skipped/);
});

// Input checks that must fail fast — before any cloud API call.
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const runCli = (...args) =>
  spawnSync(process.execPath, [path.join(__dirname, "..", "cli.js"), ...args], {
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, AWS_PROFILE: "gpu-hunter-test-nonexistent" },
  });

test("CLI: number flags given without a value are rejected, not treated as 1", () => {
  for (const args of [
    ["probe", "--az", "us-east-1a", "--type", "g5.xlarge", "--count", "--yes"],
    ["scan", "--families", "g5", "--min-score"],
    ["scan", "--families", "g5", "--target-capacity", "--json"],
  ]) {
    const r = runCli(...args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /must be a whole number/, args.join(" "));
  }
});

test("CLI: a mistyped --cloud is rejected for list-types --live too", () => {
  const r = runCli("list-types", "--live", "--cloud", "gpc");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--cloud must be one of/);
});

test("CLI: --help lists every accepted sort key", () => {
  const help = runCli("--help").stdout;
  for (const k of ["spotScore", "region", "az", "instanceType", "family", "cloud", "ondemandOffered"]) {
    assert.ok(help.includes(k), k);
  }
});
