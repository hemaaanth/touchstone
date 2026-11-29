import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const RUNS_URL = new URL("../server/runs.mjs", import.meta.url).href
const PROVIDER_URL = new URL("../../spike/lib/provider.mjs", import.meta.url).href
const INFERENCE_URL = new URL("../../spike/lib/inference.mjs", import.meta.url).href
const NODE_BIN = process.versions.bun ? "node" : process.execPath

test("same-provider and cross-provider coordinator/worker model splits validate, register, price, and persist", { timeout: 30_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "model-split-"))
  try {
    const providersFile = join(dir, "providers.json")
    const resultsDir = join(dir, "results")
    const spendFile = join(dir, "spend.json")
    writeFileSync(spendFile, JSON.stringify({ totalUsd: 0, calls: 0, byModel: {} }))
    writeFileSync(
      providersFile,
      JSON.stringify({
        default: { provider: "lyber", model: "kimi-k31-pro-abliterated" },
        capUsd: 50,
        providers: {
          lyber: {
            id: "lyber",
            label: "Lyber",
            baseUrl: "https://lyber.example/v1",
            apiKey: "sk-lyber-test",
            models: {
              "kimi-k31-pro-abliterated": { id: "kimi-k31-pro-abliterated", input: 0.29, output: 0.99, context: 262144, maxOut: 65536 },
              "deepseek-v4.1-flash-1017-abliterated": { id: "deepseek-v4.1-flash-1017-abliterated", input: 0.15, output: 0.6, context: 1048576, maxOut: 65536 },
            },
          },
          near: {
            id: "near",
            label: "NEAR AI Cloud",
            baseUrl: "https://near.example/v1",
            apiKey: "sk-near-test",
            models: {
              "ds-abl": { id: "deepseek-ai/DeepSeek-V4.1-Flash-1017-abliterated", input: 0.3, output: 1.2, context: 1000000, maxOut: 65536 },
            },
          },
        },
      }),
    )

    const probe = `
      import assert from "node:assert/strict"
      import { readFileSync } from "node:fs"
      import { join } from "node:path"
      const runs = await import(${JSON.stringify(RUNS_URL)})
      const { inferenceModels } = await import(${JSON.stringify(PROVIDER_URL)})
      const { costOf } = await import(${JSON.stringify(INFERENCE_URL)})

      // Active provider models vs all configured provider models.
      assert.deepEqual(runs.availableModels().map((m) => m.alias), ["kimi-k31-pro-abliterated", "deepseek-v4.1-flash-1017-abliterated"])
      const all = runs.availableProviderModels().map((m) => m.provider + ":" + m.alias)
      assert.deepEqual(all.slice(0, 3), [
        "lyber:kimi-k31-pro-abliterated",
        "lyber:deepseek-v4.1-flash-1017-abliterated",
        "near:ds-abl",
      ])

      // Cross-provider registration and pricing in engine modules.
      const models = inferenceModels({ extraProviders: ["near"] })
      assert.ok(models.getModel("lyber", "kimi-k31-pro-abliterated"))
      assert.ok(models.getModel("lyber", "deepseek-v4.1-flash-1017-abliterated"))
      assert.ok(models.getModel("near", "deepseek-ai/DeepSeek-V4.1-Flash-1017-abliterated"))
      assert.equal(Number(costOf("kimi-k31-pro-abliterated", 1_000_000, 0, "lyber").toFixed(2)), 0.29)
      assert.equal(Number(costOf("deepseek-ai/DeepSeek-V4.1-Flash-1017-abliterated", 1_000_000, 1_000_000, "near").toFixed(2)), 1.5)

      // Refusals: solo mode, unknown worker provider, unknown worker alias.
      assert.throws(() => runs.acceptRun({ alias: "kimi-k31-pro-abliterated", workerAlias: "deepseek-v4.1-flash-1017-abliterated", mode: "solo" }), /fleet mode/i)
      assert.throws(() => runs.acceptRun({ alias: "kimi-k31-pro-abliterated", workerProvider: "nope", workerAlias: "x", mode: "fleet" }), /unknown worker provider/i)
      assert.throws(() => runs.acceptRun({ alias: "kimi-k31-pro-abliterated", workerProvider: "near", workerAlias: "nope", mode: "fleet" }), /unknown worker model alias/i)

      // Same-provider and cross-provider fleet runs record and persist split fields.
      const same = runs.acceptRun({
        alias: "kimi-k31-pro-abliterated",
        provider: "lyber",
        workerProvider: "lyber",
        workerAlias: "deepseek-v4.1-flash-1017-abliterated",
        targetId: "vault-reentrancy",
        pack: "contracts",
        mode: "fleet",
        freeRoam: false,
        budgetUsd: 1,
      })
      const cross = runs.acceptRun({
        alias: "kimi-k31-pro-abliterated",
        provider: "lyber",
        workerProvider: "near",
        workerAlias: "ds-abl",
        targetId: "vault-reentrancy",
        pack: "contracts",
        mode: "fleet",
        freeRoam: false,
        budgetUsd: 1,
      })
      runs.stopRun(same.id)
      runs.stopRun(cross.id)

      const sameEv = runs.getRun(same.id).events.find((e) => e.ev === "provider")
      assert.equal(sameEv.provider, "lyber")
      assert.equal(sameEv.model, "kimi-k31-pro-abliterated")
      assert.equal(sameEv.workerProvider, "lyber")
      assert.equal(sameEv.workerAlias, "deepseek-v4.1-flash-1017-abliterated")
      assert.equal(sameEv.workerModel, "deepseek-v4.1-flash-1017-abliterated")

      const crossEv = runs.getRun(cross.id).events.find((e) => e.ev === "provider")
      assert.equal(crossEv.provider, "lyber")
      assert.equal(crossEv.model, "kimi-k31-pro-abliterated")
      assert.equal(crossEv.workerProvider, "near")
      assert.equal(crossEv.workerAlias, "ds-abl")
      assert.equal(crossEv.workerModel, "deepseek-ai/DeepSeek-V4.1-Flash-1017-abliterated")

      console.log("OK")
      process.exit(0)
    `
    const out = execFileSync(NODE_BIN, ["--input-type=module", "-e", probe], {
      encoding: "utf8",
      env: {
        ...process.env,
        PROVIDER: "lyber",
        TOUCHSTONE_PROVIDERS_FILE: providersFile,
        TOUCHSTONE_RESULTS_DIR: resultsDir,
        SPEND_LEDGER: spendFile,
        TOUCHSTONE_DEMO: "0",
      },
      timeout: 25_000,
    })
    assert.match(out, /\bOK\b/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
