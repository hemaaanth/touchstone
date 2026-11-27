import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const RUNS_URL = new URL("../server/runs.mjs", import.meta.url).href
const NODE_BIN = process.versions.bun ? "node" : process.execPath

test("loadSavedRuns defers settled delta streams and skips oversized legacy state/workspace files", { timeout: 30_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "runs-startup-mem-"))
  try {
    const settledId = "ds-abl-2611150001-100001"
    const streamPath = join(dir, `run-${settledId}.stream.jsonl`)
    const lines = [
      JSON.stringify({ t: 1700000000000, ev: "scope", scope: { id: "live-demo", title: "Demo site", pack: "web", kind: "live" } }),
      JSON.stringify({ t: 1700000000001, ev: "mode", mode: "fleet" }),
    ]
    // Add bulky assistant/thinking deltas that should not be held in memory until getRun().
    for (let i = 0; i < 200; i++) {
      lines.push(JSON.stringify({ t: 1700000000002 + i, ev: "assistant-delta", conv: "root", attempt: 1, text: "x".repeat(4000) }))
    }
    lines.push(JSON.stringify({ t: 1700000001000, ev: "status", status: "no-finding" }))
    lines.push(JSON.stringify({ t: 1700000001001, ev: "closed" }))
    writeFileSync(streamPath, lines.join("\n") + "\n")

    // A >16 MiB legacy workspace file without `"restored":true` must not be JSON.parsed at boot.
    // Put invalid JSON in the middle so a full JSON.parse would fail/throw if attempted.
    const bigWs = join(dir, `run-${settledId}.workspace.json`)
    writeFileSync(bigWs, '{"ws":"/tmp/fake","target":{"pad":"' + "a".repeat(17 * 1024 * 1024) + '"}}')

    // A >64 MiB legacy state.json must be skipped cleanly instead of crashing boot.
    const oversizedId = "ds-abl-2611150002-100002"
    writeFileSync(
      join(dir, `run-${oversizedId}.stream.jsonl`),
      [
        JSON.stringify({ t: 1700000002000, ev: "scope", scope: { id: "big", title: "Big repo", pack: "review", kind: "scope" } }),
        JSON.stringify({ t: 1700000002001, ev: "mode", mode: "fleet" }),
        JSON.stringify({ t: 1700000002002, ev: "status", status: "running" }),
      ].join("\n") + "\n",
    )
    writeFileSync(join(dir, `run-${oversizedId}.state.json`), " ".repeat(65 * 1024 * 1024))

    const probe = `
      import { listRuns, getRun } from ${JSON.stringify(RUNS_URL)};
      const list = listRuns();
      const settledRow = list.find((r) => r.id === ${JSON.stringify(settledId)});
      const raw = globalThis.__touchstoneRuns.runs.get(${JSON.stringify(settledId)});
      const descBefore = Object.getOwnPropertyDescriptor(raw, "events");
      const full = getRun(${JSON.stringify(settledId)});
      const descAfter = Object.getOwnPropertyDescriptor(raw, "events");
      const overRow = list.find((r) => r.id === ${JSON.stringify(oversizedId)});
      console.log(JSON.stringify({
        count: list.length,
        settledStatus: settledRow?.status,
        settledTarget: settledRow?.target,
        deferredBefore: typeof descBefore?.get === "function",
        hydratedAfter: Array.isArray(descAfter?.value),
        fullEventsLen: full?.events?.length,
        deltaCount: full?.events?.filter((e) => e.ev === "assistant-delta").length,
        overStatus: overRow?.status,
      }));
    `
    const out = execFileSync(NODE_BIN, ["--input-type=module", "-e", probe], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 25_000,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TMPDIR: dir,
        TOUCHSTONE_RESULTS_DIR: dir,
        TOUCHSTONE_PROVIDERS_FILE: join(dir, "providers.json"),
        TOUCHSTONE_SCOPES_FILE: join(dir, "scopes.json"),
        TOUCHSTONE_GRANTS_FILE: join(dir, "grants.json"),
        TOUCHSTONE_GRANT_TOKEN_FILE: join(dir, "token"),
      },
    })
    const res = JSON.parse(out.trim().split("\n").at(-1))
    assert.equal(res.count, 2)
    assert.equal(res.settledStatus, "no-finding")
    assert.equal(res.settledTarget, "Demo site")
    assert.equal(res.deferredBefore, true, "settled run events must remain deferred after listRuns()")
    assert.equal(res.hydratedAfter, true, "getRun() must hydrate full events on demand")
    assert.equal(res.fullEventsLen, 204)
    assert.equal(res.deltaCount, 200)
    assert.equal(res.overStatus, "error")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
