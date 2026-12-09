// AWS facade - all SDK calls live here, invoked from the main process via IPC.

const {
  EC2Client,
  DescribeRegionsCommand,
  DescribeInstanceTypeOfferingsCommand,
  DescribeAvailabilityZonesCommand,
  DescribeInstanceTypesCommand,
  GetSpotPlacementScoresCommand,
  CreateCapacityReservationCommand,
  CancelCapacityReservationCommand,
} = require("@aws-sdk/client-ec2");
const { fromIni, fromEnv, fromNodeProviderChain } = require("@aws-sdk/credential-providers");

const SPS_CHUNK = 25;       // GetSpotPlacementScores caps InstanceTypes per call.
const SPS_CONCURRENCY = 4;  // Parallel chunk requests.

// GetSpotPlacementScores scores the *set* of instance types as one fleet request,
// not each type individually. Mixing unrelated families in a call would attribute
// a meaningless blended score to every type, so we request one family per call:
// the score then reads as "a Spot fleet of <family> sizes in this AZ".
function chunkByFamily(instanceTypes) {
  const byFamily = new Map();
  for (const t of instanceTypes) {
    const fam = t.split(".")[0];
    if (!byFamily.has(fam)) byFamily.set(fam, []);
    byFamily.get(fam).push(t);
  }
  const chunks = [];
  for (const types of byFamily.values()) {
    for (let i = 0; i < types.length; i += SPS_CHUNK) {
      chunks.push(types.slice(i, i + SPS_CHUNK));
    }
  }
  return chunks;
}

function makeClient(region, profile) {
  const cfg = {
    region,
    maxAttempts: 4,
  };
  if (profile && profile.trim() !== "") {
    cfg.credentials = fromIni({ profile: profile.trim() });
  } else {
    cfg.credentials = fromNodeProviderChain();
  }
  return new EC2Client(cfg);
}

// Returns [{ name, optIn }] for the regions enabled on the account. `optIn`
// comes from AWS itself (OptInStatus "opted-in"), so it is right even for
// regions newer than the built-in catalog.
async function listEnabledRegions(profile) {
  const ec2 = makeClient("us-east-1", profile);
  const resp = await ec2.send(new DescribeRegionsCommand({ AllRegions: false }));
  return (resp.Regions || [])
    .map((r) => ({ name: r.RegionName, optIn: r.OptInStatus === "opted-in" }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function getOfferingsForRegion(region, instanceTypes, profile) {
  const ec2 = makeClient(region, profile);
  const out = {}; // { az: Set<type> }
  let nextToken;
  do {
    const resp = await ec2.send(
      new DescribeInstanceTypeOfferingsCommand({
        LocationType: "availability-zone",
        Filters: [{ Name: "instance-type", Values: instanceTypes }],
        NextToken: nextToken,
      })
    );
    for (const o of resp.InstanceTypeOfferings || []) {
      if (!out[o.Location]) out[o.Location] = new Set();
      out[o.Location].add(o.InstanceType);
    }
    nextToken = resp.NextToken;
  } while (nextToken);
  // Convert sets to arrays for IPC serialization.
  const ser = {};
  for (const az of Object.keys(out)) ser[az] = Array.from(out[az]);
  return ser;
}

async function getOfferingsMultiRegion(regions, instanceTypes, profile, onProgress) {
  const out = {};
  let done = 0;
  // Bounded concurrency.
  const concurrency = 8;
  const queue = [...regions];
  async function worker() {
    while (queue.length) {
      const region = queue.shift();
      try {
        out[region] = await getOfferingsForRegion(region, instanceTypes, profile);
      } catch (e) {
        out[region] = { _error: e.message || String(e) };
      }
      done++;
      if (onProgress) onProgress(done, regions.length, region);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, regions.length) }, () => worker())
  );
  return out;
}

async function getSpotPlacementScores(instanceTypes, targetCapacity, regions, profile, onProgress) {
  const ec2 = makeClient("us-east-1", profile);
  const results = [];
  const errors = [];

  const chunks = chunkByFamily(instanceTypes);

  let done = 0;
  const queue = [...chunks];

  async function worker() {
    while (queue.length) {
      const chunk = queue.shift();
      let nextToken;
      do {
        try {
          const resp = await ec2.send(
            new GetSpotPlacementScoresCommand({
              InstanceTypes: chunk,
              TargetCapacity: targetCapacity,
              SingleAvailabilityZone: true,
              RegionNames: regions,
              NextToken: nextToken,
            })
          );
          for (const s of resp.SpotPlacementScores || []) {
            results.push({
              region: s.Region,
              azId: s.AvailabilityZoneId,
              score: s.Score,
              instanceTypes: chunk,
            });
          }
          nextToken = resp.NextToken;
        } catch (e) {
          errors.push({ chunk, message: e.message || String(e) });
          nextToken = undefined;
          break;
        }
      } while (nextToken);
      done++;
      if (onProgress) onProgress(done, chunks.length);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(SPS_CONCURRENCY, chunks.length || 1) }, () => worker())
  );

  return { results, errors };
}

async function getAzIdNameMap(regions, profile) {
  const out = {};
  await Promise.all(
    regions.map(async (region) => {
      try {
        const ec2 = makeClient(region, profile);
        const resp = await ec2.send(new DescribeAvailabilityZonesCommand({}));
        for (const az of resp.AvailabilityZones || []) {
          if (az.ZoneId && az.ZoneName) out[az.ZoneId] = az.ZoneName;
        }
      } catch {
        // skip - region may be disabled
      }
    })
  );
  return out;
}

// ---- live GPU type discovery --------------------------------------------

// Pure: DescribeInstanceTypes items → { family: meta } for every type with a GPU.
function familiesFromInstanceTypes(items) {
  const out = {};
  for (const it of items || []) {
    const gpus = it.GpuInfo?.Gpus;
    if (!it.InstanceType || !gpus?.length) continue;
    // Skip previous-generation types (p2, dl1, …): discovery is for picking up
    // hardware newer than the built-in catalog, not resurfacing retired lines.
    if (it.CurrentGeneration === false) continue;
    const fam = it.InstanceType.split(".")[0];
    const g = gpus[0];
    const meta = (out[fam] ||= {
      gpu: [g.Manufacturer, g.Name].filter(Boolean).join(" ") || "GPU",
      vramGb: g.MemoryInfo?.SizeInMiB ? Math.round(g.MemoryInfo.SizeInMiB / 1024) : null,
      arch: (it.ProcessorInfo?.SupportedArchitectures || []).includes("arm64") ? "arm64" : "x86_64",
      sizes: [],
      discovered: true,
    });
    if (!meta.sizes.includes(it.InstanceType)) meta.sizes.push(it.InstanceType);
  }
  for (const meta of Object.values(out)) meta.sizes.sort(compareAwsSizes);
  return out;
}

// Orders sizes the way AWS lists them: large < xlarge < 2xlarge < … < metal.
function compareAwsSizes(a, b) {
  const rank = (t) => {
    const s = t.split(".")[1] || "";
    if (s.startsWith("metal")) return 1e6 + (parseInt(s.split("-")[1], 10) || 0);
    if (s === "large") return 0.5;
    if (s === "xlarge") return 1;
    return parseFloat(s) || 1e5;
  };
  return rank(a) - rank(b) || a.localeCompare(b);
}

// Lists every GPU instance type AWS offers in `regions` (new types often launch
// in us-east-1 or us-west-2 first, so both are queried by default).
async function discoverGpuFamilies(profile, regions = ["us-east-1", "us-west-2"]) {
  const items = [];
  const errors = [];
  await Promise.all(
    regions.map(async (region) => {
      try {
        const ec2 = makeClient(region, profile);
        let NextToken;
        do {
          const resp = await ec2.send(new DescribeInstanceTypesCommand({ MaxResults: 100, NextToken }));
          items.push(...(resp.InstanceTypes || []));
          NextToken = resp.NextToken;
        } while (NextToken);
      } catch (e) {
        errors.push({ message: `AWS ${region}: ${e.message || e}` });
      }
    })
  );
  if (errors.length === regions.length) throw new Error(errors.map((e) => e.message).join("; "));
  return { families: familiesFromInstanceTypes(items), errors };
}

// Error codes that mean "the account is not allowed to have this many", as
// opposed to "AWS has no hardware free right now".
const QUOTA_CODES = new Set([
  "InstanceLimitExceeded",
  "VcpuLimitExceeded",
  "ReservationCapacityExceeded",
  "CapacityReservationLimitExceeded",
]);
const CAPACITY_CODES = new Set(["InsufficientInstanceCapacity", "InsufficientCapacityError"]);

// Hard capacity check: create a short On-Demand Capacity Reservation for
// `count` instances, then cancel it immediately.
//
// COST: Capacity Reservations bill per second at the On-Demand rate with a
// 60-second minimum, so each successful probe costs about
// (hourly On-Demand price ÷ 60) × count — cents for small types, ~$1 per
// instance for the largest GPU types. Failed probes (no capacity) cost nothing.
// The reservation also has a 2-minute end date as a safety net if the cancel
// call fails.
//
// Returns { success, reason, message }, reason ∈ ok | capacity | quota | not-offered | error.
async function probeCapacity({ region, az, instanceType, count = 1, profile }, deps = {}) {
  if (!Number.isInteger(count) || count < 1 || count > 64) {
    return { success: false, reason: "error", message: `Count must be an integer from 1 to 64 (got ${count}).` };
  }
  const ec2 = deps.client || makeClient(region, profile);
  // Min CR duration is 1 minute; use 2 for clock-skew safety.
  const end = new Date(Date.now() + 2 * 60 * 1000);
  let crId;
  try {
    const resp = await ec2.send(
      new CreateCapacityReservationCommand({
        InstanceType: instanceType,
        InstancePlatform: "Linux/UNIX",
        AvailabilityZone: az,
        InstanceCount: count,
        EndDateType: "limited",
        EndDate: end,
        InstanceMatchCriteria: "targeted",
        Tenancy: "default",
      })
    );
    crId = resp.CapacityReservation?.CapacityReservationId;
  } catch (e) {
    const code = e.name || e.Code || "";
    if (CAPACITY_CODES.has(code)) {
      return { success: false, reason: "capacity", message: `No capacity right now for ${count}× ${instanceType} in ${az} (${code}).` };
    }
    if (code === "Unsupported") {
      return {
        success: false,
        reason: "not-offered",
        message:
          `${instanceType} can't be reserved in ${az} — it isn't offered there, or AWS sells it only ` +
          `through Capacity Blocks (Unsupported).`,
      };
    }
    if (QUOTA_CODES.has(code)) {
      return {
        success: false,
        reason: "quota",
        message: `Account quota too low (${code}): ${e.message || e} Request an increase in Service Quotas.`,
      };
    }
    return { success: false, reason: "error", message: `${code || "Error"}: ${e.message || e}` };
  }
  try {
    await ec2.send(new CancelCapacityReservationCommand({ CapacityReservationId: crId }));
  } catch (e) {
    return {
      success: true,
      reason: "ok",
      message:
        `Available, but cancelling ${crId} failed — it is billed until it expires at ` +
        `${end.toISOString()}; cancel it in the EC2 console now. Details: ${e.message || e}`,
    };
  }
  return { success: true, reason: "ok", message: `Available (reserved ${count}× and cancelled ${crId}).` };
}

module.exports = {
  listEnabledRegions,
  getOfferingsMultiRegion,
  getSpotPlacementScores,
  getAzIdNameMap,
  probeCapacity,
  discoverGpuFamilies,
  familiesFromInstanceTypes, // exported for tests
  chunkByFamily, // exported for tests
};
