// GCP Compute API facade — mirrors the structure of aws.js.
// All functions are invoked from the main process via IPC (or from the CLI).
//
// Talks to the Compute Engine REST API directly through google-auth-library
// (which handles ADC / service-account keys and token refresh). This avoids the
// much heavier gRPC client (@google-cloud/compute) for the two endpoints we use.
//
// Everything here is READ-ONLY: GCP has no free "try to reserve and cancel"
// primitive like AWS Capacity Reservations, and Compute Engine's
// instances.insert has no dry-run mode, so GPU Hunter never creates resources
// on GCP.

const { GoogleAuth } = require("google-auth-library");
const { familyOf } = require("./renderer/catalog");

const API = "https://compute.googleapis.com/compute/v1";
const SCOPES = ["https://www.googleapis.com/auth/compute.readonly"];

// ---- input validation -----------------------------------------------------
// Values are interpolated into URL paths, so reject anything unexpected rather
// than relying on encoding alone.
const RE_PROJECT = /^(?:[a-z0-9.-]+:)?[a-z][a-z0-9-]{4,61}[a-z0-9]$/; // incl. domain-scoped "example.com:proj"
const RE_ZONE = /^[a-z]+-[a-z]+\d+-[a-z]$/;                           // us-central1-a
const RE_MACHINE_TYPE = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;

function assertProject(projectId) {
  if (!projectId || !RE_PROJECT.test(projectId)) {
    throw new Error(`Invalid GCP project id "${projectId ?? ""}".`);
  }
}

// ---- HTTP -----------------------------------------------------------------

// Returns an async (url) => { status, data } function bound to the given
// credentials. Never throws for HTTP errors — callers inspect `status`.
function makeRequester(keyFile) {
  const auth = new GoogleAuth({
    ...(keyFile ? { keyFilename: keyFile } : {}),
    scopes: SCOPES,
  });
  return async (url) => {
    const client = await auth.getClient();
    try {
      const res = await client.request({ url, retry: true });
      return { status: res.status, data: res.data };
    } catch (e) {
      const status = e.status ?? e.response?.status;
      if (status == null) throw e; // network / credential failure
      return { status, data: e.response?.data };
    }
  };
}

function apiErrorMessage(res) {
  const err = res.data?.error;
  const msg = err?.message || err?.errors?.[0]?.message;
  return msg ? `${msg} (HTTP ${res.status})` : `HTTP ${res.status}`;
}

// ---- offerings scan -------------------------------------------------------

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Pages through machineTypes.aggregatedList, calling onItem(zone, machineType)
// for each entry. `nameRegex` (RE2, whole-name match) is applied server-side;
// if the API rejects the filter we retry unfiltered — callers must still
// filter client-side.
async function forEachMachineType(projectId, nameRegex, request, onItem, onPage) {
  const filter = nameRegex ? `name eq '${nameRegex}'` : null;
  let useFilter = !!filter;
  let pageToken;
  let pages = 0;
  for (;;) {
    const params = new URLSearchParams({ maxResults: "500", returnPartialSuccess: "true" });
    if (useFilter) params.set("filter", filter);
    if (pageToken) params.set("pageToken", pageToken);
    const qs = params.toString().replace(/\+/g, "%20"); // literal "+" is already %2B
    const url = `${API}/projects/${encodeURIComponent(projectId)}/aggregated/machineTypes?${qs}`;

    const res = await request(url);
    if (res.status === 400 && useFilter && !pageToken) {
      useFilter = false; // filter syntax rejected — retry unfiltered
      continue;
    }
    if (res.status < 200 || res.status >= 300) throw new Error(apiErrorMessage(res));

    for (const [key, scoped] of Object.entries(res.data?.items || {})) {
      if (!key.startsWith("zones/")) continue;
      const zone = key.slice("zones/".length);
      for (const mt of scoped.machineTypes || []) onItem(zone, mt);
    }
    pages++;
    if (onPage) onPage(pages);
    pageToken = res.data?.nextPageToken;
    if (!pageToken) break;
  }
}

// Returns { zone: string[] } — which of the requested machine types are offered
// in each zone, in a single multi-zone pass.
async function getOfferingsAggregated(projectId, machineTypes, keyFile, onProgress, deps = {}) {
  assertProject(projectId);
  const request = deps.request || makeRequester(keyFile);
  const wantSet = new Set(machineTypes);
  const out = {};
  let lastZone = "";
  await forEachMachineType(
    projectId,
    `(${machineTypes.map(escapeRe).join("|")})`,
    request,
    (zone, mt) => {
      if (!wantSet.has(mt.name)) return;
      (out[zone] ||= []).includes(mt.name) || out[zone].push(mt.name);
      lastZone = zone;
    },
    () => onProgress && onProgress(Object.keys(out).length, null, lastZone)
  );
  return out;
}

// ---- live GPU type discovery ----------------------------------------------

// "nvidia-h100-mega-80gb" → "NVIDIA H100 MEGA 80GB"
const prettyAccelerator = (t) =>
  t.replace(/^nvidia-(tesla-)?/, "NVIDIA ").replace(/-/g, " ").replace(/\b([a-z0-9]+)\b/g, (w) => w.toUpperCase());

// Pure: [{ name, accelerators }] → { family: meta } for machine types with GPUs.
function familiesFromMachineTypes(machineTypes) {
  const out = {};
  for (const mt of machineTypes || []) {
    const acc = mt.accelerators?.[0];
    if (!mt.name || !acc?.guestAcceleratorType) continue;
    const fam = familyOf(mt.name); // a3-highgpu-8g → a3-highgpu
    const vram = /(\d+)gb\b/.exec(acc.guestAcceleratorType);
    const meta = (out[fam] ||= {
      gpu: prettyAccelerator(acc.guestAcceleratorType),
      vramGb: vram ? Number(vram[1]) : null,
      arch: /^(a4x|a5x)/.test(fam) ? "arm64" : "x86_64",
      cloud: "gcp",
      sizes: [],
      discovered: true,
    });
    if (!meta.sizes.includes(mt.name)) meta.sizes.push(mt.name);
  }
  const n = (s) => parseInt(/-(\d+)g?(-metal)?$/.exec(s)?.[1], 10) || 0;
  for (const meta of Object.values(out)) meta.sizes.sort((a, b) => n(a) - n(b) || a.localeCompare(b));
  return out;
}

// Lists every GPU machine type (accelerator-optimized series: a2, a3, a4, g2,
// g4, …) visible to the project, across all zones.
async function discoverGpuFamilies(projectId, keyFile, deps = {}) {
  assertProject(projectId);
  const request = deps.request || makeRequester(keyFile);
  const seen = new Map();
  await forEachMachineType(projectId, "[ag][0-9]+[a-z]*-.*", request, (_zone, mt) => {
    if (mt.accelerators?.length && !seen.has(mt.name)) seen.set(mt.name, mt);
  });
  return { families: familiesFromMachineTypes([...seen.values()]), errors: [] };
}

// ---- availability check ---------------------------------------------------

// Known GPU accelerator type → regional Compute quota metric.
const GPU_QUOTA_METRICS = {
  "nvidia-tesla-a100": "NVIDIA_A100_GPUS",
  "nvidia-a100-80gb": "NVIDIA_A100_80GB_GPUS",
  "nvidia-l4": "NVIDIA_L4_GPUS",
  "nvidia-h100-80gb": "NVIDIA_H100_GPUS",
  "nvidia-h100-mega-80gb": "NVIDIA_H100_MEGA_GPUS",
  "nvidia-h200-141gb": "NVIDIA_H200_GPUS",
  "nvidia-b200": "NVIDIA_B200_GPUS",
  "nvidia-tesla-t4": "NVIDIA_T4_GPUS",
  "nvidia-tesla-v100": "NVIDIA_V100_GPUS",
  "nvidia-tesla-p4": "NVIDIA_P4_GPUS",
};

// Finds the on-demand regional quota entry for an accelerator type.
// Exact mapping first, then a conservative name heuristic (e.g. nvidia-gb200 →
// NVIDIA_GB200_GPUS). Preemptible/committed variants never match (they don't
// start with NVIDIA_). Returns the quota object, or null rather than a guess.
function findGpuQuota(quotas, acceleratorType) {
  if (!acceleratorType || !Array.isArray(quotas)) return null;
  const exact = GPU_QUOTA_METRICS[acceleratorType];
  if (exact) {
    const q = quotas.find((x) => x.metric === exact);
    if (q) return q;
  }
  // nvidia-h100-mega-80gb → [H100, MEGA, 80GB]. A metric qualifies only if it
  // names every non-memory token (so H100 MEGA never falls back to the plain
  // H100 quota) and names nothing the accelerator doesn't (so plain H100 never
  // picks the MEGA quota). Memory sizes are optional in metric names.
  const accTokens = acceleratorType.replace(/^nvidia-(tesla-)?/, "").toUpperCase().split("-").filter(Boolean);
  const required = accTokens.filter((t) => !/^\d+GB$/.test(t));
  if (!required.length) return null;
  const accSet = new Set(accTokens);
  const candidates = quotas.filter((x) => {
    if (typeof x.metric !== "string" || !/^NVIDIA_.+_GPUS$/.test(x.metric)) return false;
    const parts = x.metric.slice("NVIDIA_".length, -"_GPUS".length).split("_");
    return required.every((t) => parts.includes(t)) && parts.every((t) => accSet.has(t));
  });
  candidates.sort((a, b) => b.metric.length - a.metric.length); // most specific first
  return candidates[0] || null;
}

// Read-only availability check for `count` VMs of `machineType` in `zone`:
//   1. Is the machine type offered in that zone?                (machineTypes.get)
//   2. Does the regional GPU quota have room for count × GPUs?   (regions.get)
//   3. Does the project-wide GPUS_ALL_REGIONS quota have room?   (projects.get)
//      — often 0 on new projects, and enforced on top of the regional quota.
// These catch the common reasons a GPU VM request fails before it ever reaches
// the capacity pool. It is NOT a capacity guarantee — GCP offers no free way to
// test the zonal pool short of creating the VM.
//
// Returns { success, reason, message }, reason ∈
//   ok           offered, and both quotas have room
//   not-offered  the type doesn't exist in that zone
//   quota        a quota is too low (message says which)
//   unverified   offered, but a quota couldn't be read or matched — NOT a pass
//   error        bad input, credentials, permissions, unknown project/zone, …
async function checkAvailability({ projectId, zone, machineType, count = 1, keyFile }, deps = {}) {
  try {
    assertProject(projectId);
    if (!RE_ZONE.test(zone || "")) throw new Error(`Invalid GCP zone "${zone ?? ""}".`);
    if (!RE_MACHINE_TYPE.test(machineType || "")) {
      throw new Error(`Invalid machine type "${machineType ?? ""}".`);
    }
    if (!Number.isInteger(count) || count < 1 || count > 64) {
      throw new Error(`Count must be an integer from 1 to 64 (got ${JSON.stringify(count)}).`);
    }
    const request = deps.request || makeRequester(keyFile);
    const region = zone.replace(/-[a-z]$/, "");
    const p = encodeURIComponent(projectId);

    const mt = await request(`${API}/projects/${p}/zones/${zone}/machineTypes/${machineType}`);
    if (mt.status === 404) {
      // 404 also means "no such project/zone" — only call it "not offered"
      // once we know the zone itself is reachable in this project.
      const z = await request(`${API}/projects/${p}/zones/${zone}`);
      if (z.status >= 200 && z.status < 300) {
        return { success: false, reason: "not-offered", message: `${machineType} is not offered in ${zone}.` };
      }
      return {
        success: false,
        reason: "error",
        message:
          z.status === 404
            ? `Project "${projectId}" or zone "${zone}" not found (or not visible to these credentials).`
            : apiErrorMessage(z),
      };
    }
    if (mt.status < 200 || mt.status >= 300) {
      return { success: false, reason: "error", message: apiErrorMessage(mt) };
    }

    const acc = mt.data?.accelerators?.[0];
    if (!acc) {
      return { success: true, reason: "ok", message: `${machineType} is offered in ${zone} (no GPU quota to check).` };
    }
    const need = (Number(acc.guestAcceleratorCount) || 1) * count;
    const ok2xx = (r) => r.status >= 200 && r.status < 300;
    const freeOf = (q) => Math.max(0, (q.limit ?? 0) - (q.usage ?? 0));

    const [reg, proj] = await Promise.all([
      request(`${API}/projects/${p}/regions/${region}`),
      request(`${API}/projects/${p}`),
    ]);

    const tooLow = [];     // quota failures
    const unknown = [];    // quotas we could not verify
    const okParts = [];    // quotas that passed

    // Regional, per-GPU-model quota.
    if (!ok2xx(reg)) {
      unknown.push(`could not read ${region} quotas (${apiErrorMessage(reg)})`);
    } else {
      const q = findGpuQuota(reg.data?.quotas, acc.guestAcceleratorType);
      if (!q) {
        unknown.push(`no ${region} quota metric for ${acc.guestAcceleratorType} is exposed by the Compute API`);
      } else if (freeOf(q) < need) {
        tooLow.push(`${q.metric} in ${region} has ${freeOf(q)} of ${q.limit} GPUs free`);
      } else {
        okParts.push(`${q.metric}: ${freeOf(q)}/${q.limit} free`);
      }
    }

    // Project-wide GPU quota.
    if (!ok2xx(proj)) {
      unknown.push(`could not read project quotas (${apiErrorMessage(proj)})`);
    } else {
      const g = (proj.data?.quotas || []).find((q) => q.metric === "GPUS_ALL_REGIONS");
      if (g && freeOf(g) < need) {
        tooLow.push(`GPUS_ALL_REGIONS has ${freeOf(g)} of ${g.limit} GPUs free`);
      } else if (g) {
        okParts.push(`GPUS_ALL_REGIONS: ${freeOf(g)}/${g.limit} free`);
      }
    }

    if (tooLow.length) {
      return {
        success: false,
        reason: "quota",
        message: `Quota too low for ${count}× ${machineType} (needs ${need} GPUs): ${tooLow.join("; ")}. Request a quota increase.`,
      };
    }
    if (unknown.length) {
      return {
        success: false,
        reason: "unverified",
        message:
          `${machineType} is offered in ${zone}, but quota is unverified: ${unknown.join("; ")}. ` +
          `Check IAM & Admin → Quotas before launching.`,
      };
    }
    return {
      success: true,
      reason: "ok",
      message: `Offered in ${zone}; quota OK (${okParts.join(", ")}; need ${need}). Not a capacity guarantee.`,
    };
  } catch (e) {
    return { success: false, reason: "error", message: e.message || String(e) };
  }
}

module.exports = {
  getOfferingsAggregated,
  checkAvailability,
  discoverGpuFamilies,
  familiesFromMachineTypes, // exported for tests
  findGpuQuota, // exported for tests
};
