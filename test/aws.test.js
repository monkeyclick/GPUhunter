const test = require("node:test");
const assert = require("node:assert/strict");
const aws = require("../aws");

test("familiesFromInstanceTypes keeps only GPU types and orders sizes", () => {
  const gpu = (t, name, mib, arch = "x86_64") => ({
    InstanceType: t,
    GpuInfo: { Gpus: [{ Manufacturer: "NVIDIA", Name: name, Count: 1, MemoryInfo: { SizeInMiB: mib } }] },
    ProcessorInfo: { SupportedArchitectures: [arch] },
  });
  const fams = aws.familiesFromInstanceTypes([
    gpu("g9.48xlarge", "X200", 98304),
    gpu("g9.xlarge", "X200", 98304),
    gpu("g9.metal", "X200", 98304),
    gpu("g9.2xlarge", "X200", 98304),
    gpu("p9-gb.36xlarge", "GB900", 190000, "arm64"),
    { InstanceType: "m7i.large", ProcessorInfo: { SupportedArchitectures: ["x86_64"] } },
    { ...gpu("p2.xlarge", "K80", 12288), CurrentGeneration: false }, // retired line
  ]);
  assert.deepEqual(Object.keys(fams).sort(), ["g9", "p9-gb"]);
  assert.deepEqual(fams.g9.sizes, ["g9.xlarge", "g9.2xlarge", "g9.48xlarge", "g9.metal"]);
  assert.equal(fams.g9.gpu, "NVIDIA X200");
  assert.equal(fams.g9.vramGb, 96);
  assert.equal(fams["p9-gb"].arch, "arm64");
});

// Minimal EC2 client stand-in: answers by command class name.
function fakeEc2(handlers) {
  const sent = [];
  return {
    sent,
    send: async (cmd) => {
      const name = cmd.constructor.name;
      sent.push(name);
      const h = handlers[name];
      if (!h) throw new Error(`unexpected ${name}`);
      return h(cmd.input);
    },
  };
}
const awsError = (name, message = name) => Object.assign(new Error(message), { name });
const probeArgs = { region: "us-east-1", az: "us-east-1a", instanceType: "p5.48xlarge", count: 1 };

test("probeCapacity: reserves then cancels on success", async () => {
  const client = fakeEc2({
    CreateCapacityReservationCommand: () => ({ CapacityReservation: { CapacityReservationId: "cr-123" } }),
    CancelCapacityReservationCommand: (input) => {
      assert.equal(input.CapacityReservationId, "cr-123");
      return {};
    },
  });
  const res = await aws.probeCapacity(probeArgs, { client });
  assert.deepEqual([res.success, res.reason], [true, "ok"]);
  assert.deepEqual(client.sent, ["CreateCapacityReservationCommand", "CancelCapacityReservationCommand"]);
});

test("probeCapacity: distinguishes no-capacity, quota, and other errors", async () => {
  const cases = [
    ["InsufficientInstanceCapacity", "capacity"],
    ["VcpuLimitExceeded", "quota"],
    ["Unsupported", "not-offered"],
    ["UnauthorizedOperation", "error"],
  ];
  for (const [code, reason] of cases) {
    const client = fakeEc2({ CreateCapacityReservationCommand: () => { throw awsError(code); } });
    const res = await aws.probeCapacity(probeArgs, { client });
    assert.deepEqual([res.success, res.reason], [false, reason], code);
  }
});

test("probeCapacity: a failed cancel is reported loudly with the expiry time", async () => {
  const client = fakeEc2({
    CreateCapacityReservationCommand: () => ({ CapacityReservation: { CapacityReservationId: "cr-9" } }),
    CancelCapacityReservationCommand: () => { throw awsError("RequestLimitExceeded"); },
  });
  const res = await aws.probeCapacity(probeArgs, { client });
  assert.equal(res.success, true);
  assert.match(res.message, /cr-9.*cancel it in the EC2 console/);
});

test("probeCapacity: rejects out-of-range counts before calling AWS", async () => {
  const client = fakeEc2({});
  for (const count of [0, 65, 1.5]) {
    const res = await aws.probeCapacity({ ...probeArgs, count }, { client });
    assert.equal(res.reason, "error");
  }
  assert.equal(client.sent.length, 0);
});
