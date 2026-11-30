// The campaign record beside the Bulletin. Structured records keep the run's
// goals, hypotheses, observations and attempts; a Bulletin post is prose and
// never moves one. No model call and no machine: the provider and the packs are
// fakes.
import "./helpers/isolated-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage as answer, fauxProvider, fauxToolCall as call } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineDoc, defineExtension, defineTool, Harness, MemoryStorage, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { createFleet } from "../lib/fleet.mjs";
import { campaignFromEventsFile, emptyCampaign, readCampaign, recordCampaign, resolveCampaign } from "../lib/campaign.mjs";

const ON = { FLEET: undefined, FLEET_MAX: undefined, ROAM_OPTIONS: undefined, FREE_ROAM: "0", TOUCHSTONE_EXEC: undefined, DAYTONA_API_KEY: undefined };
const ORIGINAL = Object.fromEntries(Object.keys(ON).map((k) => [k, process.env[k]]));
const Roster = defineDoc({ kind: "touchstone.fleet", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: () => ({ agents: [], jobs: {}, bulletin: [] }), checkpointWhen: () => false });
const PACK = ["read_source"];
const has = (findings = [], agentFindings = [], bulletin = []) => ({
  finding: (n) => findings.includes(n),
  agentFinding: (n) => agentFindings.includes(n),
  bulletin: (id) => bulletin.includes(id),
});

const result = (blocks) => answer(blocks, { stopReason: "toolUse" });
const text = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join(""));
const seen = (request) => {
  const system = request.messages.filter((m) => m.role === "system");
  const instructions = system.map((m) => text(m) + Object.values(m.sections ?? {}).join("\n")).join("\n");
  return { last: request.messages.findLast((m) => m.role !== "system"), who: /You are (?:trusted|free-roam) child (\w+)/.exec(instructions)?.[1] ?? "coordinator" };
};

// One worker. `storage` reopens a run; `env` carries EVENTS_FILE for a restart.
async function runtime(t, route, { env = ON, storage = new MemoryStorage() } = {}) {
  const set = (values) => { for (const [k, v] of Object.entries(values)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  set(env);
  t.after(() => set(ORIGINAL));
  const events = [];
  t.mock.method(console, "log", (line) => { if (line.startsWith("EVENT ")) events.push(JSON.parse(line.slice(6))); });
  const fake = (name) => defineTool({ name, description: `Fake ${name}.`, parameters: obj({}), replay: "safe", execute: async () => ({ output: [{ type: "text", text: `${name} ran.` }] }) });
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  faux.setResponses(Array.from({ length: 120 }, () => (request) => route(seen(request))));
  const models = createModels();
  models.setProvider(faux.provider);
  const fleet = createFleet({ system: "Audit the lab only.", costOf: () => 0, packTools: PACK.map(fake) });
  const registry = createRegistry();
  registry.install(defineExtension({ name: "pack", tools: fleet.wrapTools(PACK.map(fake)) }));
  registry.install(fleet.extension);
  const harness = await Harness.open(storage, { models, registry, settings: { retry: { maxRetries: 0 } } }, ctx);
  const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" }, instructions: fleet.instructions } });
  await fleet.attach(harness, ctx);
  let closed = false;
  t.after(async () => { if (!closed) { closed = true; await fleet.close(); await harness.close(ctx); } });
  const run = async (content) => { const settled = await (await root.submit({ type: "input", content }, ctx)).wait(ctx); return fleet.drain(ctx).then((d) => d ?? settled); };
  const results = async (tool) => (await root.context(ctx)).messages.filter((m) => m.role === "toolResult" && m.toolName === tool);
  const board = () => harness.snapshot(Roster, ROOT_CONVERSATION_ID, ctx);
  const close = async () => { if (!closed) { closed = true; await fleet.close(); await harness.close(ctx); } };
  return { events, fleet, run, results, board, close };
}

// The model calls one campaign tool per turn, in the order the tests read.
const route = (calls) => (s) => {
  if (s.who !== "coordinator") return answer("Child done.");
  const cmd = text(s.last);
  const blocks = calls[cmd];
  return blocks ? result(blocks.map(([name, args]) => call(name, args))) : answer("Done.");
};
const lastText = async (r, tool) => text((await r.results(tool)).at(-1));

test("a recorded goal stays open until an explicit close, and a Bulletin post never closes it", { timeout: 20000 }, async (t) => {
  const calls = {
    goal: [["campaign_record", { kind: "goal", text: "Session cookie has no HttpOnly flag", evidence: ["file:src/auth.ts"] }]],
    post: [["bulletin_post", { kind: "lead", text: "Goal g-1 is proven. The session cookie has no HttpOnly flag." }]],
    read: [["campaign_read", {}]],
    prove: [["campaign_resolve", { id: "g-1", status: "proven", reason: "the replayed request kept the cookie" }]],
    noreason: [["campaign_resolve", { id: "g-1", status: "refuted", reason: "   " }]],
    close: [["campaign_resolve", { id: "g-1", status: "refuted", reason: "the flag is set on the parent domain", evidence: [] }]],
    open2: [["campaign_record", { kind: "goal", text: "Upload keeps the client file name" }]],
  };
  const r = await runtime(t, route(calls));
  await r.run("goal");
  assert.equal(JSON.parse(await lastText(r, "campaign_record")).status, "open");
  // Prose only: the note claims the goal is proven, the record does not move.
  await r.run("post");
  const posted = await r.board();
  assert.deepEqual(posted.bulletin.map((n) => n.kind), ["lead"]);
  // The close cites the real post id: a bulletin reference resolves.
  calls.close[0][1].evidence = [`bulletin:${posted.bulletin[0].id}`];
  assert.deepEqual(posted.campaign.goals.map((g) => [g.id, g.status, g.reason ?? null]), [["g-1", "open", null]]);
  // The read path shows the open goal with its evidence, its own and the post.
  await r.run("read");
  const campaign = JSON.parse(await lastText(r, "campaign_read"));
  assert.deepEqual(campaign.goals.map((g) => [g.id, g.status, g.evidence]), [["g-1", "open", ["file:src/auth.ts"]]]);
  assert.equal(campaign.open.goals, 1);
  // A close needs its reason, and "proven" needs a recorded finding.
  await r.run("noreason");
  assert.match(await lastText(r, "campaign_resolve"), /reason must not be empty/);
  await r.run("prove");
  assert.match(await lastText(r, "campaign_resolve"), /cannot be proven without a finding/);
  assert.equal((await r.board()).campaign.goals[0].status, "open");
  // A refuted goal closes with its reason, and drops out of the read path.
  await r.run("close");
  const rawClose = await lastText(r, "campaign_resolve");
  const closed = JSON.parse(rawClose);
  assert.deepEqual([closed.status, closed.reason, closed.closedBy], ["refuted", "the flag is set on the parent domain", "coordinator"]);
  await r.run("open2");
  await r.run("read");
  const after = JSON.parse(await lastText(r, "campaign_read"));
  assert.deepEqual(after.goals.map((g) => g.id), ["g-2"]);
  assert.deepEqual(after.recently_closed.map((c) => [c.id, c.status, c.reason]), [["g-1", "refuted", "the flag is set on the parent domain"]]);
  // The events carry both moves, so the stream can rebuild what the doc holds.
  assert.deepEqual(r.events.filter((e) => e.ev.startsWith("campaign-")).map((e) => [e.ev, e.record?.id ?? e.id, e.status ?? e.record?.status]), [["campaign-record", "g-1", "open"], ["campaign-resolve", "g-1", "refuted"], ["campaign-record", "g-2", "open"]]);
});

test("a goal, its observation and its attempt survive a worker restart, and the read path recovers them", { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "campaign-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const eventsFile = join(dir, "run.stream.jsonl");
  const storage = () => new MemoryStorage();
  const first = await runtime(t, route({
    goal: [["campaign_record", { kind: "goal", text: "Admin route trusts the X-User header" }]],
    obs: [["campaign_record", { kind: "observation", goalId: "g-1", text: "The route reads the header before the signature check" }]],
    attempt: [["campaign_record", { kind: "attempt", goalId: "g-1", text: "Send an unsigned header as an operator" }]],
    pass: [["campaign_resolve", { id: "a-3", status: "passed", reason: "the header was accepted" }]],
  }), { env: { ...ON, EVENTS_FILE: eventsFile }, storage: storage() });
  await first.run("goal");
  await first.run("obs");
  await first.run("attempt");
  await first.run("pass");
  assert.match(await lastText(first, "campaign_resolve"), /cannot be passed without an evidence reference/);
  // The doc itself: one goal, one observation, one open attempt.
  assert.deepEqual((await first.board()).campaign.goals.map((g) => [g.id, g.status]), [["g-1", "open"]]);
  await first.close();
  assert.ok(readFileSync(eventsFile, "utf8").includes("campaign-record"));

  // A new worker on the same run. Its doc has no campaign, so the attach rebuild
  // fills it from the stream before the first read.
  const second = await runtime(t, route({ read: [["campaign_read", {}]], goal2: [["campaign_record", { kind: "goal", text: "Second goal after the restart" }]] }), { env: { ...ON, EVENTS_FILE: eventsFile }, storage: storage() });
  await second.run("read");
  const recovered = JSON.parse(await lastText(second, "campaign_read"));
  assert.deepEqual(recovered.goals.map((g) => [g.id, g.text]), [["g-1", "Admin route trusts the X-User header"]]);
  assert.deepEqual(recovered.goals[0].observations.map((o) => o.text), ["The route reads the header before the signature check"]);
  assert.deepEqual(recovered.goals[0].attempts.map((a) => [a.id, a.status]), [["a-3", "open"]]);
  // The sequence moved with it, so a new record does not reuse an id.
  await second.run("goal2");
  assert.equal(JSON.parse(await lastText(second, "campaign_record")).id, "g-4");
});

test("a damaged stream line costs one record, not the campaign", async () => {
  const dir = mkdtempSync(join(tmpdir(), "campaign-torn-"));
  try {
    const file = join(dir, "run.stream.jsonl");
    const record = (record) => JSON.stringify({ ev: "campaign-record", record });
    writeFileSync(file, [
      JSON.stringify({ t: 1, ev: "status", status: "running" }),
      record({ id: "g-1", seq: 1, kind: "goal", by: "coordinator", text: "First", evidence: [], t: 2, status: "open" }),
      "{not json",
      record({ id: "g-2", seq: 2, kind: "goal", by: "a-2", text: "Second", evidence: [], t: 3, status: "open" }),
      JSON.stringify({ ev: "campaign-resolve", id: "g-2", status: "refuted", reason: "the route reads the signed claim", by: "coordinator", closedAt: 4 }),
      '{"ev":"campaign-record","record":{"id":"g-3","s',
    ].join("\n"));
    const rebuilt = campaignFromEventsFile(file);
    assert.deepEqual(readCampaign({ campaign: rebuilt }).goals.map((g) => g.id), ["g-1"]);
    assert.deepEqual(rebuilt.goals.map((g) => [g.id, g.status, g.reason ?? null]), [["g-1", "open", null], ["g-2", "refuted", "the route reads the signed claim"]]);
    assert.equal(rebuilt.hypotheses.length + rebuilt.observations.length + rebuilt.attempts.length, 0);
    assert.equal(campaignFromEventsFile(join(dir, "missing.jsonl")).goals.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the record model keeps its own rules", () => {
  const board = { bulletin: [{ id: "b-1" }] };
  const recorded = has([1], [], ["b-1"]);
  const goal = recordCampaign(board, { kind: "goal", text: "Forged session", evidence: ["file:src/session.ts"] }, { by: "a-2", ...recorded });
  assert.deepEqual([goal.id, goal.status, goal.by], ["g-1", "open", "a-2"]);
  // Bad references are refused when recorded, not when read.
  assert.throws(() => recordCampaign(board, { kind: "goal", text: "x", evidence: ["finding:9"] }, { by: "a-2", ...recorded }), /not recorded in this run yet/);
  assert.throws(() => recordCampaign(board, { kind: "goal", text: "x", evidence: ["proof"] }, { by: "a-2", ...recorded }), /must be kind:value/);
  assert.throws(() => recordCampaign(board, { kind: "goal", text: "  " }, { by: "a-2", ...recorded }), /text must not be empty/);
  assert.throws(() => recordCampaign(board, { kind: "hypothesis", text: "x" }, { by: "a-2", ...recorded }), /An id must be a non-empty string/);
  const hyp = recordCampaign(board, { kind: "hypothesis", goalId: "g-1", text: "The cookie is accepted unsigned" }, { by: "a-2", ...recorded });
  const attempt = recordCampaign(board, { kind: "attempt", goalId: "g-1", hypothesisId: hyp.id, text: "Replay it" }, { by: "a-2", ...recorded });
  const obs = recordCampaign(board, { kind: "observation", goalId: "g-1", text: "No signature is checked" }, { by: "a-2", ...recorded });
  assert.equal(attempt.hypothesisId, hyp.id);
  assert.equal(obs.status, undefined, "observations have no status");
  // An observation with no goal stands alone.
  assert.equal(recordCampaign(board, { kind: "observation", text: "A stray note" }, { by: "a-2", ...recorded }).goalId, undefined);
  // Hypothesis references must belong to the named goal.
  const other = recordCampaign(board, { kind: "goal", text: "Other" }, { by: "a-2", ...recorded });
  assert.throws(() => recordCampaign(board, { kind: "observation", goalId: other.id, hypothesisId: hyp.id, text: "x" }, { by: "a-2", ...recorded }), /belongs to another goal/);
  assert.throws(() => resolveCampaign(board, { id: obs.id, status: "proven", reason: "x" }, { by: "a-2", ...recorded }), /observation; observations have no status/);
  assert.throws(() => resolveCampaign(board, { id: goal.id, status: "passed", reason: "x" }, { by: "a-2", ...recorded }), /must be one of proven, refuted, abandoned/);
  // "supported" and "passed" need real evidence; "refuted" needs its reason.
  assert.throws(() => resolveCampaign(board, { id: hyp.id, status: "supported", reason: "x" }, { by: "a-2", ...recorded }), /cannot be supported without an evidence reference/);
  assert.throws(() => resolveCampaign(board, { id: attempt.id, status: "passed", reason: "x" }, { by: "a-2", ...recorded }), /cannot be passed without an evidence reference/);
  assert.throws(() => resolveCampaign(board, { id: goal.id, status: "refuted" }, { by: "a-2", ...recorded }), /reason must not be empty/);
  const passed = resolveCampaign(board, { id: attempt.id, status: "passed", reason: "the replay accepted it", evidence: ["proof:forged_session"] }, { by: "a-2", ...recorded });
  assert.deepEqual([passed.status, passed.evidence, passed.closedBy], ["passed", ["proof:forged_session"], "a-2"]);
  // The same close twice is a no-op; another state after it is refused.
  assert.equal(resolveCampaign(board, { id: attempt.id, status: "passed", reason: "again" }, { by: "a-2", ...recorded }).already, true);
  assert.throws(() => resolveCampaign(board, { id: attempt.id, status: "failed", reason: "x" }, { by: "a-2", ...recorded }), /is already passed/);
  // Proven needs a recorded finding, and then closes.
  assert.throws(() => resolveCampaign(board, { id: goal.id, status: "proven", reason: "x", evidence: ["bulletin:b-1"] }, { by: "a-2", ...recorded }), /cannot be proven without a finding/);
  assert.equal(resolveCampaign(board, { id: goal.id, status: "proven", reason: "the replay drained the vault", evidence: ["finding:1"] }, { by: "a-2", ...recorded }).status, "proven");
  assert.deepEqual(readCampaign(board).goals.map((g) => g.id), [other.id]);
  assert.equal(readCampaign({ campaign: emptyCampaign() }).goals.length, 0);
});
