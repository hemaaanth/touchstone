// The Web pack's live scan. The request runner, transcript and proof replay are
// shared and live in lib/live.mjs; this file only aims the scanners at the real
// site and records their leads.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { requireImage } from "../../lib/proof-http.mjs";
import { readTouchstone } from "../../lib/sandbox.mjs";
import { bindLive } from "../../lib/live.mjs";

const LEADS_FILE = ".web-leads.json";
const ENGINES = ["zap", "nuclei", "dalfox", "strix"];
const ISOLATION_REQUIRED = "Live Web scanners are disabled pending an isolated scanner backend";

// Bind the grant gate for request scripts and record the unavailable prepass.
export async function livePrepass(ws, { emit = () => {}, reach, signal } = {}) {
  const cfg = readTouchstone(ws);
  const baseUrl = cfg.baseUrl;
  if (!baseUrl) throw new Error("the live workspace has no base URL");
  if (!reach?.confine) throw new Error("the live run has no confinement boundary");
  const image = "touchstone/web-lab:dev";
  await requireImage(image, "web", { signal });
  signal?.throwIfAborted();
  bindLive(ws, { net: reach.confine.netClient, gate: reach.confine.gateUrl, baseUrl, image });
  emit({ ev: "web-live-target", baseUrl, hosts: reach.hosts });

  const coverage = ENGINES.map((engine) => ({ engine, status: "unavailable", reason: ISOLATION_REQUIRED, leads: 0 }));
  const record = { pack: "web", live: true, baseUrl, coverage, leads: [] };
  writeFileSync(join(ws, LEADS_FILE), JSON.stringify(record, null, 2));
  emit({ ev: "web-scan-done", coverage: coverage.map((c) => `${c.engine}:${c.status}:${c.leads}`), leads: 0 });
  return { env: { LEADS: "[]" }, record, spentUsd: 0 };
}
