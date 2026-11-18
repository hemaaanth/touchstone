import "./helpers/isolated-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { livePrepass } from "../packs/web/live.mjs";
import { runStrix } from "../lib/strix.mjs";

test("live prepass only inspects the image and reports all scanners unavailable", async () => {
  await withFixture(async ({ ws, calls, reach }) => {
    const prep = await livePrepass(ws, { reach });
    assert.deepEqual(prep.record.coverage.map(({ engine, status }) => [engine, status]), [
      ["zap", "unavailable"], ["nuclei", "unavailable"], ["dalfox", "unavailable"], ["strix", "unavailable"],
    ]);
    assert.deepEqual(prep.record.leads, []);
    assert.equal(prep.spentUsd, 0);
    assert.equal((await runStrix()).status, "unavailable");
    assert.equal(readFileSync(calls, "utf8"), "image inspect touchstone/web-lab:dev\n");
  });
});

test("aborting prepass before inspect or while it runs leaves no process or scan record", async () => {
  await withFixture(async ({ ws, calls, reach, pidFile }) => {
    const before = AbortSignal.abort();
    await assert.rejects(livePrepass(ws, { reach, signal: before }), { name: "AbortError" });
    assert.equal(existsSync(calls), false);

    const ctl = new AbortController();
    const settled = assert.rejects(livePrepass(ws, { reach, signal: ctl.signal }), { name: "AbortError" });
    try {
      for (let attempt = 0; attempt < 300 && !existsSync(pidFile); attempt++) await delay(10);
      assert.ok(existsSync(pidFile), "fixture process started");
    } finally {
      ctl.abort();
      await settled;
    }
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(existsSync(join(ws, ".web-leads.json")), false);
    assert.equal(readFileSync(calls, "utf8"), "image inspect touchstone/web-lab:dev\n");
  }, { slow: true });
});

async function withFixture(run, { slow = false } = {}) {
  const ws = mkdtempSync(join(tmpdir(), "web-prepass-safety-"));
  const path = process.env.PATH;
  const calls = join(ws, "calls");
  const pidFile = join(ws, "pid");
  try {
    writeFileSync(join(ws, ".touchstone.json"), JSON.stringify({ baseUrl: "https://fixture.invalid/" }));
    writeFileSync(join(ws, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "${calls}"
${slow ? `echo $$ > "${pidFile}"; exec sleep 60` : "exit 0"}
`, { mode: 0o700 });
    process.env.PATH = ws + ":" + path;
    await run({ ws, calls, pidFile, reach: { confine: { netClient: "fixture-client", gateUrl: "http://fixture-gate" } } });
  } finally {
    process.env.PATH = path;
    rmSync(ws, { recursive: true, force: true });
  }
}
