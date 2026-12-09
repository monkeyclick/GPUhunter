const test = require("node:test");
const assert = require("node:assert/strict");
const gcp = require("../gcp");

// Fake requester: routes by URL substring → { status, data }.
function fakeRequest(routes) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    for (const [needle, res] of routes) {
      const hit = needle instanceof RegExp ? needle.test(url) : url.includes(needle);
      if (hit) return typeof res === "function" ? res(url, calls.length) : res;
    }
    return { status: 404, data: { error: { message: "not found" } } };
  };
  fn.calls = calls;
  return fn;
}

const H100_8G = {
  name: "a3-highgpu-8g",
  accelerators: [{ guestAcceleratorType: "nvidia-h100-80gb", guestAcceleratorCount: 8 }],
};

test("getOfferingsAggregated filters server-side and keeps only requested types per zone", async () => {
  const request = fakeRequest([
    ["/aggregated/machineTypes", {
      status: 200,
      data: {
        items: {
          "zones/us-central1-a": { machineTypes: [{ name: "a3-highgpu-8g" }, { name: "n2-standard-4" }] },
          "zones/us-east4-b": { warning: { code: "NO_RESULTS_ON_PAGE" } },
          "regions/us-central1": { machineTypes: [{ name: "a3-highgpu-8g" }] },
        },
      },
    }],
  ]);
  const out = await gcp.getOfferingsAggregated("my-project", ["a3-highgpu-8g"], null, null, { request });
  assert.deepEqual(out, { "us-central1-a": ["a3-highgpu-8g"] });
  assert.match(decodeURIComponent(request.calls[0]), /filter=name eq '\(a3-highgpu-8g\)'/);
});

test("getOfferingsAggregated retries unfiltered if the API rejects the filter, and follows pages", async () => {
  const request = fakeRequest([
    ["filter=", { status: 400, data: { error: { message: "Invalid filter" } } }],
    ["pageToken=p2", { status: 200, data: { items: { "zones/europe-west4-a": { machineTypes: [{ name: "g2-standard-4" }] } } } }],
    ["/aggregated/machineTypes", {
      status: 200,
      data: { items: { "zones/us-central1-a": { machineTypes: [{ name: "g2-standard-4" }] } }, nextPageToken: "p2" },
    }],
  ]);
  const out = await gcp.getOfferingsAggregated("my-project", ["g2-standard-4"], null, null, { request });
  assert.deepEqual(Object.keys(out).sort(), ["europe-west4-a", "us-central1-a"]);
  assert.equal(request.calls.length, 3);
});

test("getOfferingsAggregated surfaces API errors", async () => {
  const request = fakeRequest([["/aggregated/", { status: 403, data: { error: { message: "Permission denied" } } }]]);
  await assert.rejects(
    gcp.getOfferingsAggregated("my-project", ["g2-standard-4"], null, null, { request }),
    /Permission denied \(HTTP 403\)/
  );
});

test("invalid project ids never reach the API", async () => {
  const request = fakeRequest([]);
  await assert.rejects(gcp.getOfferingsAggregated("../evil", ["x"], null, null, { request }), /Invalid GCP project/);
  const res = await gcp.checkAvailability({ projectId: "my-project", zone: "us-central1-a/../x", machineType: "a" }, { request });
  assert.equal(res.reason, "error");
  assert.equal(request.calls.length, 0);
});

test("checkAvailability: not offered in zone (zone exists, type 404s)", async () => {
  const request = fakeRequest([
    ["/machineTypes/", { status: 404, data: { error: { message: "not found" } } }],
    ["/zones/us-central1-a", { status: 200, data: { name: "us-central1-a" } }],
  ]);
  const res = await gcp.checkAvailability(
    { projectId: "my-project", zone: "us-central1-a", machineType: "a3-highgpu-8g" },
    { request }
  );
  assert.deepEqual([res.success, res.reason], [false, "not-offered"]);
});

test("checkAvailability: a mistyped project is an error, not 'not offered'", async () => {
  const request = fakeRequest([]); // everything 404s
  const res = await gcp.checkAvailability(
    { projectId: "my-projet", zone: "us-central1-a", machineType: "a3-highgpu-8g" },
    { request }
  );
  assert.deepEqual([res.success, res.reason], [false, "error"]);
  assert.match(res.message, /not found/);
});

const PROJECT_URL = /\/projects\/my-project$/;
const projectQuota = (limit, usage = 0) => ({
  status: 200,
  data: { quotas: [{ metric: "CPUS_ALL_REGIONS", limit: 1000, usage: 0 }, { metric: "GPUS_ALL_REGIONS", limit, usage }] },
});
const regionQuotas = {
  status: 200,
  data: { quotas: [
    { metric: "PREEMPTIBLE_NVIDIA_H100_GPUS", limit: 100, usage: 0 },
    { metric: "NVIDIA_H100_MEGA_GPUS", limit: 100, usage: 0 },
    { metric: "NVIDIA_H100_GPUS", limit: 16, usage: 4 },
  ] },
};
const base = { projectId: "my-project", zone: "us-central1-a", machineType: "a3-highgpu-8g" };

test("checkAvailability: quota math uses GPUs per VM × count", async () => {
  const request = fakeRequest([
    ["/machineTypes/a3-highgpu-8g", { status: 200, data: H100_8G }],
    ["/regions/us-central1", regionQuotas],
    [PROJECT_URL, projectQuota(64)],
  ]);
  const one = await gcp.checkAvailability({ ...base, count: 1 }, { request });
  assert.deepEqual([one.success, one.reason], [true, "ok"]);
  assert.match(one.message, /NVIDIA_H100_GPUS: 12\/16 free/);
  assert.match(one.message, /GPUS_ALL_REGIONS: 64\/64 free/);

  const two = await gcp.checkAvailability({ ...base, count: 2 }, { request });
  assert.deepEqual([two.success, two.reason], [false, "quota"]);
  assert.match(two.message, /needs 16 GPUs/);
});

test("checkAvailability: project-wide GPUS_ALL_REGIONS blocks even when the regional quota fits", async () => {
  const request = fakeRequest([
    ["/machineTypes/", { status: 200, data: H100_8G }],
    ["/regions/", regionQuotas],
    [PROJECT_URL, projectQuota(0)], // the default on many new projects
  ]);
  const res = await gcp.checkAvailability(base, { request });
  assert.deepEqual([res.success, res.reason], [false, "quota"]);
  assert.match(res.message, /GPUS_ALL_REGIONS has 0 of 0/);
});

test("checkAvailability: unreadable or unmatched quotas are 'unverified', never a pass", async () => {
  const forbidden = { status: 403, data: { error: { message: "Required 'compute.regions.get' permission" } } };
  const cases = {
    "regional read fails": [["/regions/", forbidden], [PROJECT_URL, projectQuota(64)]],
    "project read fails": [["/regions/", regionQuotas], [PROJECT_URL, forbidden]],
    "no matching metric": [
      ["/regions/", { status: 200, data: { quotas: [{ metric: "CPUS", limit: 24, usage: 0 }] } }],
      [PROJECT_URL, projectQuota(64)],
    ],
  };
  for (const [name, routes] of Object.entries(cases)) {
    const request = fakeRequest([["/machineTypes/", { status: 200, data: H100_8G }], ...routes]);
    const res = await gcp.checkAvailability(base, { request });
    assert.deepEqual([res.success, res.reason], [false, "unverified"], name);
    assert.match(res.message, /Quotas/, name);
  }
});

test("checkAvailability: a too-low quota wins over an unverifiable one", async () => {
  const request = fakeRequest([
    ["/machineTypes/", { status: 200, data: H100_8G }],
    ["/regions/", { status: 503, data: {} }],
    [PROJECT_URL, projectQuota(0)],
  ]);
  const res = await gcp.checkAvailability(base, { request });
  assert.equal(res.reason, "quota");
});

test("checkAvailability: rejects bad counts instead of silently using 1", async () => {
  const request = fakeRequest([]);
  for (const count of ["8", 0, 2.5, 65]) {
    const res = await gcp.checkAvailability({ ...base, count }, { request });
    assert.deepEqual([res.success, res.reason], [false, "error"], String(count));
  }
  assert.equal(request.calls.length, 0);
});

test("findGpuQuota: exact table first, then a heuristic that skips preemptible variants", () => {
  const quotas = [
    { metric: "PREEMPTIBLE_NVIDIA_H200_GPUS" },
    { metric: "NVIDIA_H200_GPUS" },
    { metric: "NVIDIA_A100_80GB_GPUS" },
    { metric: "NVIDIA_A100_GPUS" },
  ];
  assert.equal(gcp.findGpuQuota(quotas, "nvidia-tesla-a100").metric, "NVIDIA_A100_GPUS");
  assert.equal(gcp.findGpuQuota(quotas, "nvidia-a100-80gb").metric, "NVIDIA_A100_80GB_GPUS");
  assert.equal(gcp.findGpuQuota(quotas, "nvidia-h200-141gb").metric, "NVIDIA_H200_GPUS");
  assert.equal(gcp.findGpuQuota(quotas, "nvidia-l4"), null);
});

test("findGpuQuota never substitutes a different GPU variant's quota", () => {
  const plainOnly = [{ metric: "NVIDIA_H100_GPUS" }];
  const megaOnly = [{ metric: "NVIDIA_H100_MEGA_GPUS" }];
  // MEGA quota missing → unknown, not the plain H100 quota
  assert.equal(gcp.findGpuQuota(plainOnly, "nvidia-h100-mega-80gb"), null);
  // plain H100 quota missing → unknown, not the MEGA quota
  assert.equal(gcp.findGpuQuota(megaOnly, "nvidia-h100-80gb"), null);
  // heuristic for types not in the table
  assert.equal(gcp.findGpuQuota([{ metric: "NVIDIA_GB200_GPUS" }], "nvidia-gb200").metric, "NVIDIA_GB200_GPUS");
  assert.equal(
    gcp.findGpuQuota([{ metric: "NVIDIA_RTX_PRO_6000_GPUS" }, { metric: "NVIDIA_RTX_GPUS" }], "nvidia-rtx-pro-6000").metric,
    "NVIDIA_RTX_PRO_6000_GPUS"
  );
});

test("familiesFromMachineTypes groups GPU machine types into families", () => {
  const fams = gcp.familiesFromMachineTypes([
    H100_8G,
    { name: "a3-highgpu-1g", accelerators: [{ guestAcceleratorType: "nvidia-h100-80gb", guestAcceleratorCount: 1 }] },
    { name: "a4x-maxgpu-4g-metal", accelerators: [{ guestAcceleratorType: "nvidia-gb300", guestAcceleratorCount: 4 }] },
    { name: "n2-standard-4" },
  ]);
  assert.deepEqual(Object.keys(fams).sort(), ["a3-highgpu", "a4x-maxgpu"]);
  assert.deepEqual(fams["a3-highgpu"].sizes, ["a3-highgpu-1g", "a3-highgpu-8g"]);
  assert.equal(fams["a3-highgpu"].vramGb, 80);
  assert.equal(fams["a3-highgpu"].cloud, "gcp");
  assert.equal(fams["a4x-maxgpu"].arch, "arm64");
});
