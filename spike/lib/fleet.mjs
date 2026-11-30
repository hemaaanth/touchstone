import { AgentDoc, AssistantEntry, configure, defineDoc, defineExtension, defineTask, defineTool, LiveDoc, ProviderDoc, ROOT_CONVERSATION_ID, UsageDoc } from "@earendil-works/pi-durable";
import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";
import { event, withAgent } from "./event.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { daytonaOn } from "./daytona.mjs";
import { watchCognition } from "./cognition.mjs";
import { campaignFromEventsFile, KINDS, recordCampaign, readCampaign, resolveCampaign } from "./campaign.mjs";

const C = "coordinator";
const who = (conv) => conv === ROOT_CONVERSATION_ID ? C : `a-${conv}`;
const reply = (value) => ({ output: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
const textOf = (message, type = "text") => (message?.content ?? []).filter((b) => b.type === type).map((b) => b[type]).join("");
const empty = () => ({ agents: [], jobs: {}, bulletin: [], campaign: { seq: 0, goals: [], hypotheses: [], observations: [], attempts: [] } });
// The board is the source of truth for a loadout. The coordinator is not on the
// board, and a child from before loadouts has none: both are not free-roam.
const roams = (board, conv) => board?.agents.find((a) => a.id === who(conv))?.loadout === "free-roam";
const ROAM_OPTIONS = ["wallet", "email"];
function selectedOptions(value) {
  if (!Array.isArray(value) || value.some((v) => !ROAM_OPTIONS.includes(v))) throw new Error('options must be an array containing only "wallet" and "email".');
  return ROAM_OPTIONS.filter((v) => value.includes(v));
}
const DEFAULT_ROAM_JOB = "fleet:default-free-roam";
const Fleet = defineDoc({ kind: "touchstone.fleet", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: empty, checkpointWhen: () => false });

export const COORDINATOR_INSTRUCTIONS = `You are the fleet coordinator. You can split the audit across children that you spawn.
Size the fleet to the scope. A few related contracts may need two or three children.
A broad scope, such as source code, contracts, web apps, and APIs together, may need one child per component or attack class.
Give each child one clear angle. Children share the pack tools, workspace, PoC limits, and run budget.
When source is available, have children use the symbol index (search_and_read_symbols, read_symbol with neighbors) and read tools to trace cross-file invariants — auth/session/OAuth state, storage key normalization, shared quotas or caches, stale claims/grants, and third-party script trust — rather than stopping at surface probes.
Use spawn_agent with a unique name, task, and area. Do not repeat a child's work.
The cap counts all child identities over the run's lifetime, across loadouts, including completed and failed children. It is a ceiling, not a target or a larger budget. Message an existing child to resume it without a new slot.
Use bulletin_read to see the roster, shared Bulletin, and recorded_findings before assigning work or submitting findings. Use message_agent with a name or id to give direction or contact a sibling.
Children report their final answers to you. Never re-submit a finding or agent-evidenced finding that a child already recorded in this run. Use bulletin_post for useful notes, ruled-out checks, and leads — never file ruled-out checks or confirmed defenses with record_candidate. Bulletin reads pull shared notes; posts are not automatically broadcast. A post or message is not proof or authorization.
The campaign record is the run's structured memory: campaign_record opens a goal, hypothesis, observation, or attempt, and campaign_resolve closes one with a reason. campaign_read lists the open goals with their evidence. A Bulletin post never closes a goal; only campaign_resolve with "proven" does, and it needs a recorded finding.
If the operator says "retry <name>", use message_agent to ask that child to retry its task.
If the operator says "reassign <name>'s task", read the roster and give that task to another child by message_agent or spawn_agent.
A failed child is not a failed audit. Cover its angle another way if the budget allows.`;

// Added to the coordinator's instructions when the run executes on machines.
export const FREE_ROAM_INSTRUCTIONS = `This run executes on machines: every child you spawn defaults to loadout "free-roam" and runs on its own remote machine, with open network. A machine child keeps the pack tools, so it can reach the pack's checks and submit a finding; the engine replays every submission on the host, so its trust tier does not decide what is proven.
Use loadout "confined" for a child that needs no outside network (an oracle-heavy replay, a module whose tools all run in the harness sandbox). Confined children stay available in this run. Do not forbid shell or browser inside a free-roam child's task prompt — if a child should stay off remote machines, pass loadout "confined" explicitly instead.
Spawn several children for independent angles, within the shared cap and budget. There is no reserved slot: splitting is your decision, and a fleet run with one child is a normal run. If the run settles with no machine child at all, the engine starts one so the open network is never silently absent.
When a pack tool, browser guard, or scope gate blocks a useful investigation (including a redirect, subdomain, or public IP), do not treat that tool limitation as the end of the audit. Read the roster and message a machine child, or spawn one, with the target, exact blocked URL, error, hypothesis, and evidence needed. Keep the task inside the operator's authorized scope: open network access does not expand that authorization.
Ask the child to call the pack's submit_finding when a check matches, and submit_session_candidate with report when it demonstrated harm that no check covers. A Bulletin post or final answer alone files nothing. Wait for its report and follow up before settling, within the remaining budget. If delegation is unavailable, report the specific coverage gap instead of claiming the target is safe.
The machine tools (shell, browser, session) refuse you and every confined child.`;

// Extra instructions for a run where the operator chose Fleet. The survey limit
// is enforced by the pack tool wrapper below, not only by this text.
export const SPLIT_TURN = "This is a fleet run, but you spawned no agents. Split the scope now: call spawn_agent once per area, sized to the scope. Then wait for their reports and give your final answer.";

export const fleetPlan = (survey) => `The operator chose a fleet run. Plan first, then split.
1. Survey the scope: list its sources and read the leads. Do not start proof work yet.
2. Split the scope into independent areas. An area is one component, asset, or attack class that one child can work alone.
3. Spawn one child per area before you do proof work yourself. After ${survey} survey calls, pack tools refuse your calls until you spawn.
4. While the children work, you may take an area yourself, read the Bulletin, and steer them.
5. End with one coverage summary that merges the children's reports.`;

// FLEET=0 is a solo run: no fleet tools. FLEET=1 is a fleet run: the coordinator
// must split the scope before it does pack work itself. Unset keeps the fleet
// tools and leaves spawning to the model, for runs started before the choice.
//
// The scope brief. A child's instructions are set once, at its spawn, from
// `system`, and they hold the brief of that moment (`brief`). The roster keeps
// with each child the brief it was last given. A later worker can have another
// brief: the operator changed it, and a follow-up reopened the run. A child
// whose brief is not the worker's is told the change, once
// (`briefChange(before, now)`, the text the coordinator gets):
//   - a message to it carries the change (message_agent);
//   - a child that goes back to work with no new message, because a restart cut
//     its turn off, gets the change steered into that turn (Reporter).
// A child from before the roster kept briefs gets `changed`: the change this
// worker was told about, or nothing.
//
// Loadouts. A child is "confined" or "free-roam"; the run decides the default
// (free-roam when it executes on machines). `roamTools` are the machine tools.
// Only this function installs one, so a run that does not roam has none.
//   - A confined child gets the pack tools and loses the roam tools.
//   - A free-roam child keeps the pack tools (so its checks can prove) and adds
//     the roam tools; its allow list is pack + roam + shared + three fleet tools
//     and nothing else. A later worker with one more pack tool does not change an
//     existing child's list, because a child's tools are set once at its spawn.
//   - Shared tools are installed unchanged, outside packQueue and the roam guard.
//   - Each roam tool also checks the board on every call (`roam` below). That
//     stops the coordinator, which has no tool removal.
export function createFleet({ system, costOf, max = process.env.FLEET_MAX ?? 50, required = process.env.FLEET === "1", survey = 6, brief = "", briefChange = () => "", changed = "", roamTools = [], packTools = [], sharedTools = [], recorded = null, childModel = null } = {}) {
  const freeRoam = process.env.FREE_ROAM === "1";
  let runOptions;
  try {
    const value = JSON.parse(process.env.ROAM_OPTIONS ?? "[]");
    runOptions = selectedOptions(value);
    if (runOptions.length !== value.length) throw new Error();
  } catch { throw new Error('ROAM_OPTIONS must be a JSON array of distinct "wallet" and "email" strings.'); }
  if (!freeRoam && runOptions.length) throw new Error("ROAM_OPTIONS requires FREE_ROAM=1.");
  if (freeRoam && (process.env.FLEET === "0" || !daytonaOn() || !roamTools.length)) {
    throw new Error("FREE_ROAM=1 requires a fleet, Daytona, and offered roam tools. No confined fallback.");
  }
  // The pack's own tools, tagged the same way the run registers them. A free-roam
  // child keeps these (roam below), so a machine child can reach the pack's checks
  // and submit a finding the replay can prove. It is the same wrapper the root and
  // confined children get, so the pack queue and the workspace stay serialized.
  const packToolsForChild = packTools.map((tool) => tag(tool, true));
  if (process.env.FLEET === "0") return undefined;
  // A confined child loses the roam tools as they were offered, also when
  // free-roam is off now: a later worker of the run may have it on.
  const offered = roamTools;
  // Free-roam needs FREE_ROAM=1 and Daytona: a roam tool never runs on this host.
  // When it is off, no roam tool is installed.
  if (!freeRoam) roamTools = [];
  max = Number(max);
  if (!Number.isInteger(max) || max < 1) throw new Error("FLEET_MAX must be a positive integer.");
  let harness, boardObservation, trustedBoard;
  let closed = false;
  let packQueue = Promise.resolve();
  // The coordinator's pack calls before its first spawn, for the fleet-run gate.
  let spawned = false;
  let surveyed = 0;
  // The one extra turn a fleet run gets when it ends without spawning.
  let split = false;
  const watches = new Map();
  const sessions = new Map();
  const recordedList = () => {
    const rec = typeof recorded === "function" ? recorded() : null;
    if (!rec) return [];
    const fmt = (kind) => (f) => ({
      kind, n: f.n, severity: f.severity, poc: f.poc, title: f.title,
      ...(f.pack ? { pack: f.pack } : {}),
      ...(f.submittedBy ? { by: f.submittedBy } : {}),
    });
    return [...(rec.findings ?? []).map(fmt("finding")), ...(rec.agentFindings ?? []).map(fmt("agent-finding"))];
  };

  async function observe(agent, ctx) {
    if (watches.has(agent.id)) return watches.get(agent.id);
    // Save the promise before awaiting, so two messages cannot install two watches.
    const pending = (async () => {
      const provider = await harness.snapshot(ProviderDoc, agent.conv, ctx);
      if (provider) sessions.set(provider.sessionId, agent.id);
      const cognition = await watchCognition(harness, agent.conv, { agent: agent.id, skipStale: true, uniqueTurns: true }, ctx);
      const usage = await harness.watchDoc(UsageDoc, agent.conv, ctx);
      const spend = (doc) => {
        let usd = 0;
        for (const [model, u] of Object.entries(doc?.models ?? {})) {
          const slash = model.indexOf("/");
          const prov = slash > 0 ? model.slice(0, slash) : undefined;
          const modelId = slash > 0 ? model.slice(slash + 1) : model;
          usd += costOf(modelId, u.input ?? 0, u.output ?? 0, prov);
        }
        event("agent-spend", { agent: agent.id, id: agent.id, usd });
      };
      if (usage) {
        spend(usage.value);
        usage.start(async (call) => { if (call.kind === "value") spend(call.value); });
      }
      return { cognition, usage, spend };
    })();
    watches.set(agent.id, pending);
    return pending;
  }

  const Anchor = defineTask({
    name: "touchstone.fleet-anchor", version: 1, initial: () => ({ phase: "done" }),
    phases: { done: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx) },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });

  const Reporter = defineTask({
    name: "touchstone.fleet-reporter", version: 1, initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (task, runtime, ctx) => {
        const { agent, text, from } = task.input;
        const watch = await observe(agent, ctx);
        event("agent-status", { agent: agent.id, id: agent.id, state: "working" });
        let status = "done", error, answer, final, finalTask;
        let told = false;
        try {
          const child = await runtime.conversation(agent.conv, ctx);
          const submission = await child.submit({ type: "input", content: `[From ${from}] ${text}`, requestId: `fleet:${task.id}`, whenBusy: "steer" }, ctx);
          // This task can be an older worker's: a restart cut the child's turn
          // off, and the input above is the one it already has. If the child's
          // brief is not this worker's, steer the change into the turn. The id
          // names the brief, so a replay of this phase does not say it twice.
          const note = briefNote((await harness.snapshot(Fleet, ROOT_CONVERSATION_ID, ctx))?.agents.find((a) => a.id === agent.id));
          if (note) {
            await child.submit({ type: "input", content: note, requestId: `fleet-brief:${task.id}:${createHash("sha256").update(brief).digest("hex").slice(0, 12)}`, whenBusy: "steer" }, ctx);
            told = true;
          }
          const settled = await submission.wait(ctx);
          await child.waitForIdle(ctx);
          if (settled.status !== "done") {
            status = "failed";
            error = String(settled.detail ?? settled.reason ?? "Child did not answer");
          } else if (settled.type === "input") {
            answer = settled.answer;
            const entry = await harness.commit((tx) => tx.entry(AssistantEntry, answer), ctx);
            final = entry?.model?.[0];
            finalTask = entry?.byTaskId;
          }
        } catch (err) {
          if (runtime.signal.aborted) throw err;
          status = "failed";
          error = String(err?.message ?? err);
        }
        watch.cognition?.flush(textOf(final), textOf(final, "thinking"), finalTask);
        watch.spend(await harness.snapshot(UsageDoc, agent.conv, ctx));
        await runtime.commit(async (tx) => {
          const board = await tx.doc(Fleet, ROOT_CONVERSATION_ID);
          const stored = board.agents.find((a) => a.id === agent.id);
          // The change reached the child, so the child has this worker's brief now.
          if (told) stored.brief = brief;
          const receipt = answer ?? `failed:${task.id}`;
          if (stored.reported.includes(receipt)) return { status: "running", checkpoint: { phase: "report" } };
          stored.reported.push(receipt);
          stored.status = status;
          // A message steered into a busy child shares that turn. Its reporter
          // gets an empty answer; the reporter that owns the turn reports it.
          if (status !== "failed" && !textOf(final).trim()) return { status: "running", checkpoint: { phase: "report" } };
          const mine = recordedList().filter((f) => f.by === agent.id);
          const filed = mine.length ? `\n[Already recorded in this run by ${agent.id}: ${mine.map((f) => `${f.kind} #${f.n} "${f.title}" (poc: ${f.poc})`).join("; ")}. Do not re-submit these.]` : "";
          const report = status === "failed" ? `${agent.name} failed: ${error}${filed}` : `${agent.name} completed: ${textOf(final)}${filed}`;
          return { status: "running", checkpoint: { phase: "report", report, status, ...(error ? { error } : {}) } };
        }, ctx);
        // The checkpoint is read in the next phase. A duplicate steer has no new report.
      },
      report: async (task, runtime, ctx) => {
        const { agent } = task.input;
        const { report, status, error } = task.state.checkpoint;
        if (report !== undefined) {
          event("subagent-done", { agent: agent.id, id: agent.id, status, ...(error ? { error } : {}) });
          const message = { id: `m-report-${task.id}`, from: agent.id, to: C, text: report };
          event("agent-message", { agent: agent.id, ...message });
          const root = await runtime.conversation(ROOT_CONVERSATION_ID, ctx);
          await root.submit({ type: "input", requestId: `fleet-report:${task.id}`, content: `[Fleet report, no reply needed unless more work is required] ${report}`, whenBusy: "followUp" }, ctx);
        }
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
      },
    },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });
  const background = { ownership: { kind: "conversation" }, background: true };
  // What a child must be told about the brief: "" when it has this worker's.
  const briefNote = (stored) => (stored?.brief === undefined ? changed : briefChange(stored.brief, brief));

  async function createChild({ name, task, area, loadout, options = [] }, commit, spawnId, ctx, automatic = false) {
    if (![name, task, area].every((v) => typeof v === "string" && v.trim())) throw new Error("name, task, and area must not be empty.");
    // A run that executes on machines defaults every child to one. Confined stays
    // available and stays the default only when the run does not roam.
    loadout = loadout ?? (freeRoam ? "free-roam" : "confined");
    if (!["confined", "free-roam"].includes(loadout)) throw new Error("Unknown loadout.");
    const free = loadout === "free-roam";
    options = selectedOptions(options);
    if (!free && options.length) throw new Error("Confined children cannot select roam options.");
    if (options.some((v) => !runOptions.includes(v))) throw new Error("The run did not enable these roam options.");
    if (free && !freeRoam) throw new Error("Free-roam is off for this run.");
    const created = await commit(async (tx) => {
      const board = await tx.doc(Fleet, ROOT_CONVERSATION_ID);
      // Document overlays cannot be read after this transaction settles.
      if (board.jobs[spawnId]) return { agent: JSON.parse(JSON.stringify(board.agents.find((a) => a.spawn === spawnId))), fresh: false };
      if (automatic) {
        const existing = board.agents.find((a) => a.loadout === "free-roam");
        if (existing) return { agent: JSON.parse(JSON.stringify(existing)), fresh: false };
        while (board.agents.some((a) => a.name === name)) name += "_";
      }
      if (board.agents.some((a) => a.name === name)) throw new Error(`${name} already exists. Use message_agent to retry or reassign.`);
      if (board.agents.length >= max) throw new Error(`Fleet limit reached (${max}). Message an existing child instead.`);
      const anchor = await tx.createTask(Anchor, null, { ...background, conversationId: ROOT_CONVERSATION_ID });
      const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
      // `configure` keeps or removes a tool by its name, so these are the tool objects.
      const modelChange = childModel ? { model: childModel } : {};
      await configure(tx, child.id, free ? {
        ...modelChange,
        tools: [...roamTools, ...packToolsForChild, ...childFleetTools, ...sharedTools],
        instructions: `${system}\n\nYou are free-roam child ${name} (${who(child.id)}). Work only on this angle: ${area}.\nTask: ${task}\nYou work on your own remote machine, with open network. Your tools are: ${[...roamTools, ...packToolsForChild, ...childFleetTools, ...sharedTools].map((t) => t.name).join(", ")}. The other tools named above are not yours.\nYou are on an untrusted machine, but a pack check still decides what is proven: when a pack tool reports a match and accepts a label, call the pack's submit_finding exactly as a confined child does. The engine replays it on the host, so your word alone never proves anything. Read open goals with campaign_read, attach observations with campaign_record, and close a record only with campaign_resolve and a reason.\nRecord ideas freely with record_candidate. For a demonstrated vulnerability supported by your captured shell or browser results, call submit_session_candidate with a structured report using the current session id returned by your tools. The report needs reproduction_steps, attacker_capability, observed_result, harm, and limitations. An open endpoint, existing spam or a scanner warning alone is only an investigation candidate. Findings without an oracle remain agent-evidenced and unverified by the framework. Cite exact evidence lines and include the required Fix: line. Check whether submission was accepted; report the candidate id or the error to the coordinator. A Bulletin post or final answer alone does not file a candidate. If evidence is insufficient, report the lead and what is missing without claiming a confirmed vulnerability.\nUse bulletin_read to see the roster and notes. Post useful notes or leads with bulletin_post. Keep the campaign current: campaign_read, campaign_record, campaign_resolve.\nUse message_agent to contact the coordinator or another child by name or id.\nDo not spawn children. Finish with a short report. Your final answer goes to the coordinator.`,
      } : {
        ...modelChange,
        tools: { remove: [spawn, ...offered] },
        instructions: `${system}\n\nYou are trusted child ${name} (${who(child.id)}). Work only on this angle: ${area}.\nTask: ${task}\nOther children may work at the same time. Use unique proof contract names.\nUse bulletin_read to see the roster and notes. Post useful notes or leads with bulletin_post. Keep the campaign current: campaign_read, campaign_record, campaign_resolve.\nUse message_agent to contact the coordinator or another child by name or id.\nDo not spawn children. Finish with a short report. Your final answer goes to the coordinator.`,
      });
      const agent = { id: who(child.id), conv: child.id, name, title: task, area, spawn: spawnId, status: "working", reported: [], brief, loadout, options };
      board.agents.push(agent);
      board.jobs[spawnId] = await tx.createTask(Reporter, { agent, text: task, from: C }, { ...background, conversationId: ROOT_CONVERSATION_ID });
      return { agent, fresh: true };
    }, ctx);
    const { agent } = created;
    spawned = true;
    // T2 is the untrusted worker of the run view.
    if (created.fresh) event("subagent-spawned", { id: agent.id, name: agent.name, title: agent.title, area: agent.area, tier: agent.loadout === "free-roam" ? "T2" : "T1", parent: null, conv: String(agent.conv), loadout: agent.loadout, options: agent.options, ...(childModel ? { provider: childModel.provider, model: childModel.modelId } : {}) });
    return agent;
  }

  const spawn = defineTool({
    name: "spawn_agent", description: `Start one child on one clear task. At most ${max} total lifetime children per run across both loadouts, including completed and failed children. Use message_agent to retry an existing child without a new slot.`,
    parameters: obj({ name: str(), task: str(), area: str(), loadout: opt(oneOf(["confined", "free-roam"], { description: 'Default in a roaming run: "free-roam" — a child on its own machine with the pack tools plus a shell and browser. "confined" keeps a child in the harness sandbox with pack tools only; use it for oracle-heavy work that needs no outside network.' })), options: opt(arr(oneOf(ROAM_OPTIONS), { description: "Selected wallet/email capabilities, only when enabled for this run and only for free-roam children." })) }), replay: "safe",
    execute: async (args, api, ctx) => {
      if (api.conversationId !== ROOT_CONVERSATION_ID) throw new Error("Only the coordinator can spawn agents.");
      const agent = await createChild(args, (fn, c) => api.commit(fn, c), api.taskId, ctx);
      await api.details({ conversationId: agent.conv }, ctx);
      return reply({ id: agent.id, name: agent.name, task: agent.title, area: agent.area, conv: String(agent.conv) });
    },
  });
  const message = defineTool({
    name: "message_agent", description: "Send a message to the coordinator or a child by id or name. An idle or failed child starts again. A busy child is steered. Read bulletin_read for the roster and tasks.",
    parameters: obj({ to: str(), text: str() }), replay: "unsafe",
    execute: async ({ to, text }, api, ctx) => {
      if (!text.trim()) throw new Error("Message text must not be empty.");
      const from = who(api.conversationId);
      const board = await api.snapshot(Fleet, ROOT_CONVERSATION_ID, ctx) ?? empty();
      const target = board.agents.find((a) => a.id === to || a.name === to);
      const destination = to === C ? C : target?.id;
      if (!destination) throw new Error(`Unknown agent: ${to}. Read bulletin_read for the roster.`);
      if (destination === from) throw new Error("Send the message to another agent.");
      if (destination === C) {
        const root = await api.conversation(ROOT_CONVERSATION_ID, ctx);
        await root.submit({ type: "input", content: `[From ${from}] ${text}`, requestId: `fleet-message:${api.taskId}`, whenBusy: "steer" }, ctx);
      } else {
        await api.commit(async (tx) => {
          const current = await tx.doc(Fleet, ROOT_CONVERSATION_ID);
          const stored = current.agents.find((a) => a.id === destination);
          stored.status = "working";
          // A child whose brief is not this worker's reads the change with the message.
          const note = briefNote(stored);
          stored.brief = brief;
          current.jobs[api.taskId] = await tx.createTask(Reporter, { agent: target, text: note ? `${text}\n\n${note}` : text, from }, background);
        }, ctx);
      }
      event("agent-message", { id: `m-${api.taskId}`, from, to: destination, text });
      return reply(`Sent to ${destination}.`);
    },
  });
  const post = defineTool({
    name: "bulletin_post", description: "Post a shared note or lead. A lead is not a proven finding.",
    parameters: obj({ text: str(), kind: oneOf(["note", "lead"]), severity: opt(oneOf(["critical", "high", "medium", "low"])), tags: opt(arr(str())) }), replay: "unsafe",
    execute: async (args, api, ctx) => {
      if (!args.text.trim()) throw new Error("Bulletin text must not be empty.");
      // A free-roam author's post is evidence, not a trusted note.
      let note;
      await api.commit(async (tx) => {
        const board = await tx.doc(Fleet, ROOT_CONVERSATION_ID);
        note = { ...args, id: `b-${api.taskId}`, author: who(api.conversationId), lane: roams(board, api.conversationId) ? "evidence" : "trusted" };
        board.bulletin.push(note);
      }, ctx);
      event("bulletin-post", note);
      return reply(note);
    },
  });
  // Money is the one resource a coordinator cannot see running out ahead of
  // time. It can ask: the ceiling moves at once (the worker's guard re-reads the
  // budget file), and the operator sees the reason on the run. Bounded, so a
  // runaway loop cannot spend without bound.
  const bump = defineTool({
    name: "request_budget",
    description: `Raise this run's budget when a lead is worth following. usd is 1 to 5. Allowed 3 times per run, 15 dollars in total. The new ceiling is live immediately and the reason is shown on the run. Ask when a real lead needs more attempts, not to keep exploring.`,
    parameters: obj({
      usd: int({ description: "whole dollars to add, 1 to 5" }),
      reason: str({ description: "one sentence: what the extra money buys" }),
    }),
    replay: "safe",
    execute: async (args) => {
      const file = process.env.RUN_BUDGET_FILE;
      if (!file) return reply("This run has no budget file, so its ceiling cannot move. Keep going at the current budget.");
      const asked = Number(args?.usd);
      if (!Number.isInteger(asked) || asked < 1 || asked > 5) return reply("usd must be a whole number from 1 to 5.");
      let cap;
      try { cap = Number(readFileSync(file, "utf8").trim()); } catch { return reply("The budget file cannot be read. Keep going at the current budget."); }
      const log = `${file}.raises`;
      let rows = [];
      try { rows = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(Number).filter(Number.isFinite); } catch { /* first raise */ }
      const extra = rows.reduce((a, b) => a + b, 0);
      if (rows.length >= 3) return reply(`No raises left: this run already used ${rows.length} ($${extra} added). Continue at $${cap.toFixed(2)}.`);
      const add = Math.min(asked, 15 - extra);
      if (add < 1) return reply(`The run has already added $${extra} of its $15 raise allowance. Continue at $${cap.toFixed(2)}.`);
      const next = Number((cap + add).toFixed(2));
      writeFileSync(file, String(next));
      writeFileSync(log, [...rows, add].join("\n") + "\n");
      event("budget-raised", { usd: next, added: add, reason: String(args?.reason ?? "").slice(0, 200) });
      return reply(`Budget raised by $${add} to $${next.toFixed(2)} (raise ${count + 1} of 3). Spend it on the lead you named.`);
    },
  });

  const read = defineTool({
    name: "bulletin_read", description: "Read the shared Bulletin, roster (each child's task and status), and any findings already recorded in this run.",
    parameters: obj({}), replay: "safe",
    execute: async (_args, api, ctx) => {
      const board = await api.snapshot(Fleet, ROOT_CONVERSATION_ID, ctx) ?? empty();
      const recordedFindings = recordedList();
      return reply({
        agents: board.agents.map(({ id, name, title, area, status, loadout, options = [] }) => ({ id, name, task: title, area, status, loadout, options })),
        bulletin: board.bulletin,
        ...(recordedFindings.length ? { recorded_findings: recordedFindings } : {}),
      });
    },
  });

  // The campaign record is the run's structured memory, not the prose Bulletin.
  // Only these three tools touch board.campaign, so no post can promote or close
  // a goal. The list is closed here: findings and posts must already exist.
  const campaignHas = (board) => {
    const rec = typeof recorded === "function" ? recorded() : null;
    const findingN = new Set((rec?.findings ?? []).map((f) => f.n));
    const agentN = new Set((rec?.agentFindings ?? []).map((f) => f.n));
    return {
      finding: (n) => findingN.has(n),
      agentFinding: (n) => agentN.has(n),
      bulletin: (id) => (board.bulletin ?? []).some((note) => note.id === id),
    };
  };
  const campaignRecord = defineTool({
    name: "campaign_record", description: "Open a campaign record: a goal, a hypothesis under a goal, an observation, or an attempt. Evidence references look like finding:1, agent-finding:1, bulletin:b-1, file:src/a.sol, url:https://…, proof:<poc>. Recording moves no state; only campaign_resolve closes one.",
    parameters: obj({ kind: oneOf(KINDS), text: str(), goalId: opt(str({ description: "the goal the record sits under; required for a hypothesis or attempt" })), hypothesisId: opt(str({ description: "the hypothesis an attempt or observation tests" })), evidence: opt(arr(str())) }), replay: "unsafe",
    execute: async (args, api, ctx) => {
      let record;
      await api.commit(async (tx) => {
        const board = await tx.doc(Fleet, ROOT_CONVERSATION_ID);
        record = recordCampaign(board, args, { by: who(api.conversationId), ...campaignHas(board) });
        // Document overlays cannot be read after the transaction settles.
        record = JSON.parse(JSON.stringify(record));
      }, ctx);
      event("campaign-record", { agent: who(api.conversationId), record });
      return reply(record);
    },
  });
  const campaignResolve = defineTool({
    name: "campaign_resolve", description: "Close a campaign record with its terminal state and a reason. A goal is proven, refuted or abandoned; a hypothesis supported, refuted or abandoned; an attempt passed, failed or abandoned. Proven needs a finding: or agent-finding: reference; supported and passed need any evidence reference. Closing twice with the same state is a no-op.",
    parameters: obj({ id: str(), status: str(), reason: str({ description: "why this is terminal, one or two sentences" }), evidence: opt(arr(str())) }), replay: "unsafe",
    execute: async (args, api, ctx) => {
      let record;
      await api.commit(async (tx) => {
        const board = await tx.doc(Fleet, ROOT_CONVERSATION_ID);
        record = resolveCampaign(board, args, { by: who(api.conversationId), ...campaignHas(board) });
        record = JSON.parse(JSON.stringify(record));
      }, ctx);
      event("campaign-resolve", { agent: who(api.conversationId), id: record.id, kind: record.kind, status: record.status, reason: record.reason, evidence: record.evidence, closedAt: record.closedAt, seq: record.seq });
      return reply(record);
    },
  });
  const campaignRead = defineTool({
    name: "campaign_read", description: "Read the campaign: every open goal with its evidence, hypotheses, observations and attempts, plus the latest closes and their reasons. A goal a run has not resolved stays here.",
    parameters: obj({}), replay: "safe",
    execute: async (_args, api, ctx) => reply(readCampaign(await api.snapshot(Fleet, ROOT_CONVERSATION_ID, ctx))),
  });
  // The fleet tools a child keeps: fleet prose, the Bulletin, and the campaign.
  const childFleetTools = [message, post, read, campaignRecord, campaignResolve, campaignRead];

  function tag(tool, serialize = false) {
    return { ...tool, execute: (args, api, ctx) => withAgent(api.conversationId === ROOT_CONVERSATION_ID ? undefined : who(api.conversationId), async () => {
      if (!serialize) return tool.execute(args, api, ctx);
      if (required && !spawned && api.conversationId === ROOT_CONVERSATION_ID && ++surveyed > survey) {
        throw new Error("This is a fleet run. Split the scope now: call spawn_agent once per area. Pack tools work for you again after your first spawn.");
      }
      const before = packQueue;
      let release;
      packQueue = new Promise((resolve) => { release = resolve; });
      await before;
      try {
        // This also rejects a call that was aborted while it waited for the workspace.
        await api.agent(ctx);
        return await tool.execute(args, api, ctx);
      } finally { release(); }
    }) };
  }

  // The second guard of a roam tool: it refuses every caller that is not a
  // free-roam child on the board. These tools get tag(t), not the pack queue: a
  // shell call can run for minutes, and each free-roam child has its own machine.
  const roam = roamTools.map((tool) => ({ ...tool, execute: async (args, api, ctx) => {
    if (!roams(await api.snapshot(Fleet, ROOT_CONVERSATION_ID, ctx), api.conversationId)) throw new Error(`${tool.name} is only for a free-roam child.`);
    return tool.execute(args, api, ctx);
  } }));

  return {
    instructions: (required ? `${COORDINATOR_INSTRUCTIONS}\n\n${fleetPlan(survey)}` : COORDINATOR_INSTRUCTIONS) + (roamTools.length ? `\n\n${FREE_ROAM_INSTRUCTIONS}` : ""),
    extension: defineExtension({ name: "fleet", tasks: [Anchor, Reporter], tools: [...[spawn, message, post, read, bump, campaignRecord, campaignResolve, campaignRead, ...roam].map((t) => tag(t)), ...sharedTools] }),
    wrapTools: (tools) => tools.map((t) => tag(t, true)),
    agentForSession: (sessionId) => sessions.get(sessionId),
    isRoamAgent: (id) => !closed && freeRoam && trustedBoard?.agents.some((a) => a.id === id && a.loadout === "free-roam" && Number.isSafeInteger(a.conv) && a.conv > ROOT_CONVERSATION_ID && a.id === who(a.conv)) === true,
    async options(agent, api, ctx) {
      if (!freeRoam || api.conversationId === ROOT_CONVERSATION_ID || agent !== who(api.conversationId)) throw new Error("Roam options require the calling free-roam child.");
      const board = await api.snapshot(Fleet, ROOT_CONVERSATION_ID, ctx);
      const stored = board?.agents.find((a) => a.id === agent && a.conv === api.conversationId);
      if (stored?.loadout !== "free-roam") throw new Error("Roam options require the calling free-roam child.");
      return selectedOptions(stored.options ?? []).filter((v) => runOptions.includes(v));
    },
    async attach(value, ctx) {
      harness = value;
      // observeDoc publishes synchronously with commits; watchDoc callbacks can lag
      // behind gate dispatch. Create the empty board so first spawns are observed.
      await harness.commit((tx) => tx.doc(Fleet, ROOT_CONVERSATION_ID), ctx);
      boardObservation = await harness.observeDoc(Fleet, ROOT_CONVERSATION_ID, {
        advance(call) { trustedBoard = call.kind === "value" && !call.retired ? call.value : undefined; },
        end() { trustedBoard = undefined; },
      }, ctx);
      trustedBoard = boardObservation?.value;
      const board = trustedBoard ?? empty();
      spawned = board.agents.length > 0;
      // Saved free-roam children have exact allow lists from their first worker.
      // Add only shared and campaign tools; never widen pack or roam permissions.
      await harness.commit(async (tx) => {
        for (const agent of board.agents) {
          const config = await tx.doc(AgentDoc, agent.conv);
          if (Array.isArray(config.tools)) {
            for (const tool of [...sharedTools, campaignRecord, campaignResolve, campaignRead]) if (!config.tools.includes(tool.name)) config.tools.push(tool.name);
          }
        }
      }, ctx);
      // A restart empties the board, not the run. The stream still holds every
      // campaign record and close, so rebuild them before any tool reads one.
      if (!board.campaign?.goals?.length && process.env.EVENTS_FILE) {
        const rebuilt = campaignFromEventsFile(process.env.EVENTS_FILE);
        if (rebuilt.goals.length) await harness.commit(async (tx) => {
          const doc = await tx.doc(Fleet, ROOT_CONVERSATION_ID);
          doc.campaign = rebuilt;
        }, ctx);
      }
      for (const agent of board.agents) {
        const provider = await harness.snapshot(ProviderDoc, agent.conv, ctx);
        if (provider) sessions.set(provider.sessionId, agent.id);
      }
    },
    // `enforce: false` is for operator follow-ups: they never get the split turn.
    async drain(ctx, { enforce = true } = {}) {
      const stopped = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, ctx);
      if (freeRoam && !stopped?.runFailure) {
        await createChild({ name: "FreeRoam", task: "Investigate the audit scope from the open web. Read the Bulletin first, avoid duplicating another child's work, and call the module's submit_finding when a check matches and submit_session_candidate for harm it does not cover.", area: "open-web", loadout: "free-roam", options: runOptions }, (fn, c) => harness.commit(fn, c), DEFAULT_ROAM_JOB, ctx, true);
      }
      let turn;
      for (;;) {
        // Reports can start coordinator turns, which can create more children or messages.
        for (;;) {
          const before = await harness.snapshot(Fleet, ROOT_CONVERSATION_ID, ctx) ?? empty();
          await Promise.all(Object.values(before.jobs).map((id) => harness.waitForTask(id, ctx)));
          const root = await harness.conversation(ROOT_CONVERSATION_ID, ctx);
          await root.waitForIdle(ctx);
          const after = await harness.snapshot(Fleet, ROOT_CONVERSATION_ID, ctx) ?? empty();
          if (Object.keys(before.jobs).length === Object.keys(after.jobs).length) break;
        }
        const live = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, ctx);
        const failure = stopped?.runFailure ?? live?.runFailure;
        if (failure) return { status: "unanswered", reason: failure.reason, detail: failure.detail };
        if (turn && turn.status !== "done") return turn;
        // A fleet run that answered inside its survey, without spawning, gets one turn to split.
        if (!required || spawned || split || !enforce) return turn;
        split = true;
        const root = await harness.conversation(ROOT_CONVERSATION_ID, ctx);
        turn = await (await root.submit({ type: "input", requestId: "fleet-split", content: SPLIT_TURN }, ctx)).wait(ctx);
      }
    },
    async close() {
      closed = true;
      trustedBoard = undefined;
      boardObservation?.detach();
      for (const pending of watches.values()) {
        const watch = await pending;
        watch.cognition?.stop();
        watch.usage?.stop();
      }
    },
  };
}
