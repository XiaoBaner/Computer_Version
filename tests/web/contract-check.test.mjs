import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { validateContractCatalog } from "../../web/avatar-preview/v4/contract-check.mjs";

const real = JSON.parse(readFileSync(new URL("../../contracts/events.v1.json", import.meta.url), "utf8"));

test("real contracts/events.v1.json passes validation (turn.state has a dot)", () => {
  assert.equal(real.events["turn.state"] !== undefined, true);
  assert.deepEqual(validateContractCatalog(real), { ok: true, error: "" });
});

test("missing required event, wrong version, bad types or non-object catalog are rejected", () => {
  const missing = structuredClone(real);
  delete missing.events["turn.state"];
  assert.match(validateContractCatalog(missing).error, /turn\.state/);

  assert.match(validateContractCatalog({ ...real, version: 2 }).error, /版本/);
  assert.match(validateContractCatalog({ ...real, events: [] }).error, /events/);
  assert.match(validateContractCatalog({ ...real, types: null }).error, /types/);
  assert.equal(validateContractCatalog(null).ok, false);
  assert.equal(validateContractCatalog([]).ok, false);
});
