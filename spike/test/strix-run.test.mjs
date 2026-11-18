import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runStrix, sarifIncomplete, strixReady } from "../lib/strix.mjs";

const CRASHED_SARIF = readFileSync(new URL("./fixtures/strix-crashed-example-com.sarif", import.meta.url), "utf8");
const SARIF = JSON.stringify({ runs: [{ results: [] }] });

test("Strix is unavailable and emits no scan start", async () => {
  const events = [];
  assert.equal((await strixReady()).ok, false);
  const result = await runStrix({ emit: (event) => events.push(event) });
  assert.equal(result.status, "unavailable");
  assert.equal(result.costUsd, 0);
  assert.deepEqual(events.map((event) => event.ev), ["web-strix-done"]);
});

test("Strix's own SARIF verdict: interrupted is incomplete, a plain document is not", () => {
  assert.match(sarifIncomplete(CRASHED_SARIF), /interrupted/);
  assert.equal(sarifIncomplete(SARIF), null);
  assert.equal(sarifIncomplete("not json"), null);
});
