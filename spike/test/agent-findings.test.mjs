import "./helpers/isolated-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { auditState } from "../lib/audit-state.mjs";
import { checkCandidate, ideaTool, makeAgentFinding } from "../lib/candidate.mjs";
import { isProven } from "../lib/proof-view.mjs";
import { agentFindingsOf, candidateEvents, trackCandidate, writeCandidates } from "../../app/server/candidates.mjs";
import { REPORT } from "./helpers/agent-report.mjs";
import { AGENT_FINDING_CAP } from "../lib/agent-report.mjs";

const line = "GET /private/export -> 200 customer records";
const args = (poc, extra = {}) => ({ poc, title: `Unauthenticated private export ${poc}`, severity: "high", explanation: "An unauthenticated request disclosed customer records.\nFix: enforce authorization.", evidence_lines: [line], ...extra });
const lookup = (poc) => poc === "matched" ? { proved: true } : poc === "absent" ? null : { text: line, evidence: { kind: "transcript", poc, result: line }, rootCause: `export:${poc}` };
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "agent-findings-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "audit.json");
  return { root, file, state: auditState(file) };
}

test("unlimited ideas need a next test, not a claim of harm", async (t) => {
  const { state } = fixture(t), tool = ideaTool(state);
  for (let n = 0; n < 12; n++) assert.ok(!(await tool.execute({ title: `Possible authorization gap ${n}`, hypothesis: "A private export might lack authorization.", next_test: "Compare an authenticated and unauthenticated request." })).isError);
  assert.equal(state.candidates.length, 12);
  assert.equal(state.agentFindings.length, 0);
  assert.ok((await tool.execute({ title: "Too short", hypothesis: "maybe", next_test: "test" })).isError);
});

test("structured evidence promotes a candidate; the report cap binds across modules and restart", async (t) => {
  const { file, state } = fixture(t);
  await ideaTool(state).execute({ title: "Possible export disclosure", hypothesis: "A private export might lack authorization.", next_test: "Try the export without an authenticated session." });
  const candidate = state.candidates[0];
  const first = await checkCandidate({ pack: "web", state, lookup, args: args("p1", { report: REPORT, candidate_poc: candidate.poc }) });
  assert.equal(first.finding.kind, "agent-finding");
  assert.equal(first.finding.verification, "agent");
  assert.equal(first.finding.proven, false);
  assert.equal(first.finding.candidate, false);
  assert.equal(state.candidates.length, 0);
  assert.equal(state.found.length, 0, "agent evidence never enters the oracle replay queue");
  const restarted = auditState(file);
  // Fill to the cap across modules, then one more is refused as a report.
  for (let n = 2; n <= AGENT_FINDING_CAP; n++) {
    assert.ok((await checkCandidate({ pack: n % 2 ? "contracts" : "domains", state: restarted, lookup, args: args(`p${n}`, { report: REPORT }) })).finding);
  }
  const resumed = auditState(file);
  assert.equal(resumed.agentFindings.length, AGENT_FINDING_CAP);
  const over = `p${AGENT_FINDING_CAP + 1}`;
  assert.equal((await checkCandidate({ pack: "web", state: resumed, lookup, args: args(over, { report: REPORT }) })).reason, "finding-cap");
  assert.ok((await checkCandidate({ pack: "web", state: resumed, lookup, args: args(over) })).candidate);
  assert.equal(resumed.candidates.length, 1);
  for (let n = 0; n < 5; n++) resumed.found.push({ n: n + 1, poc: `verified${n}`, proof: { kind: "http", status: "pass" } });
  assert.equal(resumed.found.length, 5, "deterministic findings remain uncapped");
});

test("a finding needs recorded evidence, exact citations, and a complete report", async (t) => {
  const { state } = fixture(t);
  for (const [poc, extra, reason] of [
    ["p1", { report: { harm: "Spam already exists on the site" } }, "bad-report"],
    ["absent", { report: REPORT }, "no-attempt"],
    ["matched", { report: REPORT }, "proved"],
    ["p1", { report: REPORT, evidence_lines: ["Invented exploit result"] }, "bad-cite"],
    ["p1", { report: REPORT, candidate_poc: "missing" }, "no-candidate"],
  ]) assert.equal((await checkCandidate({ pack: "web", state, lookup, args: args(poc, extra) })).reason, reason);
  assert.equal(state.agentFindings.length, 0);
  const forged = makeAgentFinding({ ...args("p1"), report: REPORT, proven: true, pocProved: true, proof: { kind: "http", status: "pass" } });
  assert.equal(forged.proven, false);
  assert.equal(isProven(forged), false);
  assert.equal(isProven({ ...forged, pocProved: true, proof: { kind: "http", status: "pass", oracle: { name: "bola-wallet-idor" } } }), false);
  assert.equal(forged.provedBy, null);
});

test("reports survive server events, saved records, replay, and deterministic supersession", async (t) => {
  const { root, state } = fixture(t);
  const { finding } = await checkCandidate({ pack: "web", state, lookup, args: args("p1", { report: REPORT }) });
  const ev = { t: 1, ev: "agent-finding-submitted", finding };
  const run = { candidates: [], agentFindings: [] };
  assert.equal(trackCandidate(run, ev), true);
  assert.equal(trackCandidate(run, ev), false);
  const file = join(root, "run.json"); writeFileSync(file, JSON.stringify({ result: { findings: [] } }));
  assert.equal(writeCandidates(file, run), true);
  const result = JSON.parse(readFileSync(file)).result;
  assert.equal(result.agentFindings.length, 1);
  assert.equal(result.findings.length, 0);
  const replay = candidateEvents(result, [], 2);
  assert.equal(agentFindingsOf(replay).length, 1);
  assert.equal(candidateEvents(result, replay, 3).length, 0);
  trackCandidate(run, { ev: "agent-finding-superseded", poc: finding.poc });
  assert.equal(run.agentFindings.length, 0);
  state.found.push({ n: 1, poc: finding.poc, pack: "web", proof: { kind: "evidence", status: "pass", check: "weak-csp" } });
  assert.equal(state.agentFindings.length, 1, "a repeated measurement cannot supersede an agent report");
  state.found.push({ n: 2, poc: finding.poc, pack: "web", proof: { kind: "http", status: "pass", oracle: { name: "bola-wallet-idor" } } });
  assert.equal(state.agentFindings.length, 0);
});

test("concurrent children cannot overrun the shared report limit", async (t) => {
  const { state } = fixture(t);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const delayed = async (poc) => { await held; return lookup(poc); };
  // Two more children than the cap allows: the surplus must be refused, never
  // slipped in by the concurrent pass.
  const extra = 2;
  const calls = Array.from({ length: AGENT_FINDING_CAP + extra }, (_, n) => checkCandidate({ pack: `module-${n}`, state, lookup: delayed, args: args(`p${n}`, { report: REPORT }) }));
  release();
  const results = await Promise.all(calls);
  assert.equal(results.filter((r) => r.finding).length, AGENT_FINDING_CAP);
  assert.equal(results.filter((r) => r.reason === "finding-cap").length, extra);
});

test("cross-agent duplicate HTTP agent-findings are refused, while distinct bugs on the same route pass", async (t) => {
  const { withAgent } = await import("../lib/event.mjs");
  const { file, state } = fixture(t);
  const attempts = new Map([
    ["vc-views-cors", {
      text: "1. POST /api/views -> 200 {\"views\":14,\"counted\":true}",
      evidence: { kind: "transcript", script: "// child script", transcript: [{ method: "OPTIONS", path: "/api/views", status: 204 }, { method: "POST", path: "/api/views", status: 200 }] },
      rootCause: "script:child1",
    }],
    ["coord-views-write", {
      text: "1. POST /api/views -> 200 {\"views\":15,\"counted\":true}",
      evidence: { kind: "transcript", script: "// coordinator script", transcript: [{ method: "POST", path: "/api/views", status: 200 }, { method: "GET", path: "/api/views?path=/u/fake", status: 200 }] },
      rootCause: "script:coord1",
    }],
    ["vc-action-invoke", {
      text: "1. POST /p/c2c425be-4452-4c1b-90a2-67892511b7da -> 200",
      evidence: { kind: "transcript", script: "// child action script", transcript: [{ method: "POST", path: "/p/c2c425be-4452-4c1b-90a2-67892511b7da", status: 200, reqHeaders: { "next-action": "003b85970af6bc6b23ab7c834af2e7e462ad091126" } }] },
      rootCause: "script:child2",
    }],
    ["coord-action-2", {
      text: "1. POST /p/11111111-1111-4111-8111-111111111111 -> 200",
      evidence: { kind: "transcript", script: "// coord action script", transcript: [{ method: "GET", path: "/p/11111111-1111-4111-8111-111111111111", status: 200 }, { method: "POST", path: "/p/11111111-1111-4111-8111-111111111111", status: 200, reqHeaders: { "Next-Action": "003b85970af6bc6b23ab7c834af2e7e462ad091126" } }] },
      rootCause: "script:coord2",
    }],
    ["sqli-views", {
      text: "1. POST /api/views -> 200 {\"rows\":[\"admin\"]}",
      evidence: { kind: "transcript", script: "// sqli script", transcript: [{ method: "POST", path: "/api/views", status: 200 }] },
      rootCause: "script:sqli",
    }],
  ]);
  const mapLookup = (poc) => attempts.get(poc) ?? null;

  // Child a-75 submits view-counter forgery and server-action cache flush.
  const first = await withAgent("a-75", () => checkCandidate({
    pack: "web", state, lookup: mapLookup,
    args: {
      poc: "vc-views-cors",
      title: "Unauthenticated view-counter forgery on POST /api/views (unvalidated /u/ keyspace)",
      severity: "medium",
      explanation: "Anonymous POST /api/views writes Redis counter keys.\nFix: validate paths and require origin check.",
      evidence_lines: ["1. POST /api/views -> 200 {\"views\":14,\"counted\":true}"],
      report: {
        reproduction_steps: ["Send unauthenticated POST /api/views with a nonexistent /u/ path.", "Read back the new counter value."],
        attacker_capability: "Any anonymous caller can forge public view counters and create arbitrary Redis keys.",
        observed_result: "POST /api/views returned 200 counted:true for a nonexistent path.",
        harm: "Forged popularity counters and unbounded anonymous Redis key creation in the shared store.",
        limitations: "Rate-limited to 240 requests per minute globally.",
      },
    },
  }));
  assert.ok(first.finding);
  assert.equal(first.finding.submittedBy, "a-75");

  const second = await withAgent("a-75", () => checkCandidate({
    pack: "web", state, lookup: mapLookup,
    args: {
      poc: "vc-action-invoke",
      title: "Unauthenticated server actions votesChanged/commentsChanged flush vote and comment caches",
      severity: "low",
      explanation: "Direct POST with next-action header flushes caches.\nFix: remove public refresh actions.",
      evidence_lines: ["1. POST /p/c2c425be-4452-4c1b-90a2-67892511b7da -> 200"],
      report: {
        reproduction_steps: ["POST to a project page with the votesChanged next-action header.", "Measure cold cache re-render time."],
        attacker_capability: "Any HTTP client without cookies can invoke the server actions to flush vote and comment caches.",
        observed_result: "POST returned 200 and forced a full FastData KV re-read.",
        harm: "Indexer load amplification that keeps vote and comment caches cold.",
        limitations: "Denial-of-service amplifier only; cross-origin browser POSTs return 500.",
      },
    },
  }));
  assert.ok(second.finding);

  // Coordinator re-submitting POST /api/views forgery is refused and points to a-75's finding.
  const dupViews = await checkCandidate({
    pack: "web", state, lookup: mapLookup,
    args: {
      poc: "coord-views-write",
      title: "Unauthenticated /api/views writes counters and store keys for names that do not exist",
      severity: "low",
      explanation: "Anonymous POST /api/views invents new /u/ keys in Redis.\nFix: reject unknown /u/ paths.",
      evidence_lines: ["1. POST /api/views -> 200 {\"views\":15,\"counted\":true}"],
      report: {
        reproduction_steps: ["POST /api/views with an invented /u/ path.", "GET /api/views to verify the new counter."],
        attacker_capability: "Any anonymous client can forge view counters and invent new Redis keys.",
        observed_result: "POST /api/views wrote a counter for an invented /u/ name.",
        harm: "Forged view numbers and unauthorized Redis key writes in the shared claim store.",
        limitations: "Bounded by the per-minute rate limit.",
      },
    },
  });
  assert.equal(dupViews.reason, "duplicate-finding");
  assert.match(dupViews.refused, /vc-views-cors/);
  assert.match(dupViews.refused, /by a-75/);
  assert.match(dupViews.refused, /POST \/api\/views/);

  // Coordinator re-submitting the same Next.js server action on another UUID is refused.
  const dupAction = await checkCandidate({
    pack: "web", state, lookup: mapLookup,
    args: {
      poc: "coord-action-2",
      title: "Unauthenticated server-action calls force the site to re-read the NEAR index on demand",
      severity: "low",
      explanation: "Direct server-action POST revalidates caches.\nFix: gate revalidation.",
      evidence_lines: ["1. POST /p/11111111-1111-4111-8111-111111111111 -> 200"],
      report: {
        reproduction_steps: ["Send POST with next-action header and no cookie.", "Observe cold re-render latency."],
        attacker_capability: "Any HTTP client with no credentials can invoke the Next server action and flush vote/comment caches.",
        observed_result: "Server action answered 200 and invalidated the FastData cache.",
        harm: "Repeated calls amplify indexer load and keep shared caches cold.",
        limitations: "Load only; no state corruption.",
      },
    },
  });
  assert.equal(dupAction.reason, "duplicate-finding");
  assert.match(dupAction.refused, /vc-action-invoke/);
  assert.match(dupAction.refused, /action:003b85970af6bc6b23ab7c834af2e7e462ad091126/);

  // A genuinely different vulnerability class on POST /api/views is NOT refused.
  const distinct = await checkCandidate({
    pack: "web", state, lookup: mapLookup,
    args: {
      poc: "sqli-views",
      title: "SQL injection in JSON payload on POST /api/views dumps database tables",
      severity: "critical",
      explanation: "Unsanitized SQL interpolation in POST /api/views.\nFix: use parameterized queries.",
      evidence_lines: ["1. POST /api/views -> 200 {\"rows\":[\"admin\"]}"],
      report: {
        reproduction_steps: ["Send SQL UNION payload to POST /api/views.", "Read admin rows in JSON response."],
        attacker_capability: "An attacker injects SQL syntax to execute arbitrary SELECT queries against Postgres.",
        observed_result: "Response returned rows from the admin table.",
        harm: "Full database disclosure of private user credentials and admin sessions.",
        limitations: "Tested read-only SELECT only.",
      },
    },
  });
  assert.ok(distinct.finding);

  // Explicit distinct_from acknowledgment allows overriding when the caller reviewed the prior finding.
  const override = await checkCandidate({
    pack: "web", state, lookup: mapLookup,
    args: {
      poc: "coord-views-write",
      distinct_from: "vc-views-cors",
      title: "Unauthenticated /api/views writes counters and store keys for names that do not exist",
      severity: "low",
      explanation: "Distinct storage exhaustion vector.\nFix: cap key cardinality.",
      evidence_lines: ["1. POST /api/views -> 200 {\"views\":15,\"counted\":true}"],
      report: {
        reproduction_steps: ["POST /api/views with an invented /u/ path.", "GET /api/views to verify the new counter."],
        attacker_capability: "Any anonymous client can forge view counters and invent new Redis keys.",
        observed_result: "POST /api/views wrote a counter for an invented /u/ name.",
        harm: "Forged view numbers and unauthorized Redis key writes in the shared claim store.",
        limitations: "Bounded by the per-minute rate limit.",
      },
    },
  });
  assert.ok(override.finding);
  assert.equal(override.finding.submittedBy, "coordinator");

  // submittedBy survives save and reload.
  const reloaded = auditState(file);
  assert.equal(reloaded.agentFindings[0].submittedBy, "a-75");
  assert.equal(reloaded.agentFindings.at(-1).submittedBy, "coordinator");
});
