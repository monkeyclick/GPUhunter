// Live instance-type discovery — asks the clouds which GPU types exist so the
// catalog never has to be maintained by hand. Shared by the GUI and the CLI.

const aws = require("../aws");
const gcp = require("../gcp");

// Returns { families, errors, ts }. `families` uses the same shape as
// INSTANCE_FAMILIES in renderer/catalog.js; merge it with mergeFamilies().
// Never throws: a cloud that fails just contributes an error message.
async function discoverCatalog({ cloud = "both", profile = null, gcpProjectId = null, gcpKeyFile = null } = {}) {
  const families = {};
  const errors = [];
  const tasks = [];

  if (cloud === "aws" || cloud === "both") {
    tasks.push(
      aws
        .discoverGpuFamilies(profile)
        .then((r) => {
          Object.assign(families, r.families);
          errors.push(...r.errors);
        })
        .catch((e) => errors.push({ message: `AWS type discovery failed: ${e.message || e}` }))
    );
  }
  if ((cloud === "gcp" || cloud === "both") && !gcpProjectId) {
    errors.push({ message: "GCP skipped: enter a GCP project ID to discover GCP types." });
  }
  if ((cloud === "gcp" || cloud === "both") && gcpProjectId) {
    tasks.push(
      gcp
        .discoverGpuFamilies(gcpProjectId, gcpKeyFile)
        .then((r) => Object.assign(families, r.families))
        .catch((e) => errors.push({ message: `GCP type discovery failed: ${e.message || e}` }))
    );
  }
  await Promise.all(tasks);
  return { families, errors, ts: Date.now() };
}

module.exports = { discoverCatalog };
