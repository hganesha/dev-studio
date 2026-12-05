import assert from "node:assert/strict";
import { test } from "node:test";
import { componentKind, coverageLabel, coverageValue, evidenceStatus, topologyLabel, words } from "../apps/studio-web/src/rkpWords.ts";

// Values below are what the real RKP engine returned for the customer-platform and python-app fixtures.
test("engine names read as words", () => {
  assert.equal(words("frontend_app"), "Frontend app");
  assert.equal(words("DeploymentUnit"), "Deployment unit");
  assert.equal(words("ConfigKey"), "Config key");
  assert.equal(words("ExternalDependency"), "External dependency");
  assert.equal(words("no_catalogue_mapping"), "No catalogue mapping");
  assert.equal(words("relation"), "Relation");
  assert.equal(words("SQLTable"), "SQL table");
  assert.equal(words(""), "");
});

test("component kinds, evidence and layout use plain words", () => {
  assert.equal(componentKind("unknown"), "Not classified");
  assert.equal(componentKind("library"), "Library");
  assert.deepEqual(evidenceStatus("supported"), { label: "Confirmed", tone: "done" });
  assert.equal(evidenceStatus("unknown").label, "Not enough evidence");
  assert.equal(evidenceStatus("something_new").label, "Something new");
  assert.equal(topologyLabel("single"), "Single project");
  assert.equal(topologyLabel("monorepo"), "Several projects in one repository");
  assert.equal(topologyLabel(undefined), "Layout not worked out");
});

test("coverage rows say what was checked, and that empty ones had nothing to check", () => {
  assert.equal(coverageLabel("import_resolution"), "Imports traced");
  assert.equal(coverageLabel("brand_new_domain"), "Brand new domain");
  assert.equal(coverageValue(2, 3), "2 of 3");
  assert.equal(coverageValue(0, 0), "Nothing to check");
});
