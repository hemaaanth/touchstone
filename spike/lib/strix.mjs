// Strix settings and saved SARIF parsing. Scanner execution is suspended.

export const STRIX_IMAGE = "touchstone/strix:1.7.0";

// Cheap and honest: quick mode, a hard budget, a turn cap.
// The budget is checked after each model response, so a large prompt can
// overshoot it.
//
// `turns` is PER AGENT, not per scan: Strix fans out to several agents and each
// one counts its own turns. A low value kills every child mid-thought and Strix
// then reports "agent run failed ... marking stopped", which reads like a crash.
// A live target's first agent (a surface mapper) spends 10 to 20 turns before it
// reports anything, so 15 starved every run of 2026-11-14. The budget, not this
// cap, is the brake.
//
// The three limits are Web module settings (Modules > Web). A saved setting
// wins; else STRIX_TURNS / STRIX_BUDGET_USD / STRIX_TIMEOUT_MS; else these.
export const STRIX_DEFAULTS = { turns: 60, budgetUsd: 0.5, timeoutMin: 15 };
export const STRIX_LIMITS = {
  turns: { min: 1, max: 200, integer: true },
  budgetUsd: { min: 0.01, max: 100 },
  timeoutMin: { min: 1, max: 120 },
};
const STRIX_WORDS = { turns: "The Strix turn cap", budgetUsd: "The Strix budget", timeoutMin: "The Strix time limit" };
const STRIX_ENV = {
  turns: () => process.env.STRIX_TURNS,
  budgetUsd: () => process.env.STRIX_BUDGET_USD,
  timeoutMin: () => (process.env.STRIX_TIMEOUT_MS == null ? undefined : Number(process.env.STRIX_TIMEOUT_MS) / 60_000),
};

// One limit, checked. Throws a sentence the console can show.
export function validateStrixSetting(name, value) {
  const lim = STRIX_LIMITS[name];
  if (!lim) throw new Error(`Unknown Strix setting: ${name}.`);
  const n = Number(value);
  if (value === "" || value == null || !Number.isFinite(n) || n < lim.min || n > lim.max || (lim.integer && !Number.isInteger(n))) {
    throw new Error(`${STRIX_WORDS[name]} must be ${lim.integer ? "a whole number" : "a number"} from ${lim.min} to ${lim.max}.`);
  }
  return n;
}

// The limits a scan uses now, and where each came from. `cfg` is the provider
// config (readConfig()); its `modules.web.strix` holds the saved values. A bad
// saved or env value falls back to the next source rather than break a run.
export function strixSettings(cfg = {}) {
  const saved = cfg?.modules?.web?.strix ?? {};
  const out = { source: {} };
  for (const name of Object.keys(STRIX_DEFAULTS)) {
    out[name] = STRIX_DEFAULTS[name];
    out.source[name] = "default";
    for (const [source, raw] of [["saved", saved[name]], ["env", STRIX_ENV[name]()]]) {
      if (raw == null || raw === "") continue;
      try {
        out[name] = validateStrixSetting(name, raw);
        out.source[name] = source;
        break;
      } catch { /* try the next source */ }
    }
  }
  return out;
}

// The default per-scan budget, for callers that do not pass the settings.
export const DEFAULT_BUDGET_USD = strixSettings().budgetUsd;

// error/warning/note is all SARIF guarantees; Strix keeps the real label in
// properties.strix.severity.
const IMPACT = { critical: "High", high: "High", medium: "Medium", low: "Low", informational: "Informational", info: "Informational" };
const LEVEL = { error: "High", warning: "Medium", note: "Low" };

export function strixEnabled() {
  return false;
}

const ISOLATION_REQUIRED = "Strix is disabled pending an isolated scanner backend";

export async function strixReady() {
  return { ok: false, reason: ISOLATION_REQUIRED };
}

const cap = (s, n = 300) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const pathOf = (uri) => {
  if (!uri) return "/";
  try { return new URL(uri).pathname ?? "/"; } catch { return String(uri); }
};

// SARIF results → our lead shape. ALWAYS a lead: `proven: false` here and
// `corroborated: false` mean nothing downstream may treat one as a finding. The
// only minting path stays submit_finding -> an oracle match -> prove(). A lead
// is prompt text; a finding is a replayed transcript. Exported for the unit
// test: no Docker.
export function parseSarif(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { return []; }
  const results = doc?.runs?.[0]?.results ?? [];
  return results.flatMap((r) => {
    const uri = r?.locations?.[0]?.physicalLocation?.artifactLocation?.uri;
    // Coverage rows ("Not applicable") carry a synthetic rule id; they are not
    // findings, so keep them out of the lead list.
    if (!r?.ruleId || String(r.ruleId).startsWith("strix-coverage/")) return [];
    const text = cap(r.message?.text);
    // A DAST finding is anchored to SECURITY.md, which says nothing about where
    // in the site it is. Prefer a URL or a path the write-up names; the path is
    // what the run view and the agent need.
    const hit = /https?:\/\/[^\s"`')]+/.exec(text)?.[0] ?? /(?<![:\w])\/[A-Za-z0-9._~%/-]{2,}/.exec(text)?.[0];
    const where = hit ?? (uri && !/SECURITY\.md$/i.test(uri) ? pathOf(uri) : "/");
    return [{
      engine: "strix",
      source: "strix",
      check: String(r.ruleId),
      impact: IMPACT[r?.properties?.strix?.severity] ?? LEVEL[r.level] ?? "Informational",
      where,
      description: text,
      corroborated: false,
      proven: false,
    }];
  });
}

const unavailable = (reason) => ({ status: "unavailable", reason, leads: [], coverage: { engine: "strix", status: "unavailable", reason, leads: 0 } });

// Strix's own verdict on its run. Its SARIF says executionSuccessful: false
// when the scan was interrupted or its agents did not finish (seen on a real
// example.com run whose root agent crashed). Returns the first note as the
// reason, or null when the run completed or the document says nothing.
export function sarifIncomplete(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { return null; }
  const inv = doc?.runs?.[0]?.invocations?.[0];
  if (inv?.executionSuccessful !== false) return null;
  return cap(inv.toolExecutionNotifications?.[0]?.message?.text ?? "strix reported the scan did not complete", 200);
}

export async function runStrix({ emit } = {}) {
  const result = unavailable(ISOLATION_REQUIRED);
  try { emit?.({ ev: "web-strix-done", ...result.coverage }); } catch { /* a view error cannot change availability */ }
  return { ...result, timedOut: false, costUsd: 0 };
}
