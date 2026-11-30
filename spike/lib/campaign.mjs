// The run's campaign record, held beside the Bulletin.
//
// The Bulletin is prose: a note says whatever its author wrote and nothing
// checks it. A campaign record is structured instead, so the run can say what
// it is chasing and what it has settled:
//
//   goal > hypothesis > attempt, with observations under any of them.
//
// Only lib/fleet.mjs campaign_resolve closes a record, and a close always
// carries a reason. A close is explicit: a Bulletin post never writes this
// state, so no prose promotes or closes a goal. A goal may only be "proven"
// with a reference to a finding the run already recorded; a supported
// hypothesis or a passed attempt may only close with a reference of its own.
//
// Every record is owned by the run (the coordinator's Fleet doc) and stamped
// with its author. The records survive a worker restart: the doc is durable,
// and the campaign-record / campaign-resolve events rebuild it
// (campaignFromEvents) when the doc is empty.
import { readFileSync } from "node:fs";

export const KINDS = ["goal", "hypothesis", "observation", "attempt"];

// The explicit terminal states. "proven" is the only one that claims the run
// established the goal; a closed record always keeps its reason.
export const TERMINAL = {
  goal: ["proven", "refuted", "abandoned"],
  hypothesis: ["supported", "refuted", "abandoned"],
  attempt: ["passed", "failed", "abandoned"],
};

const PREFIX = { goal: "g", hypothesis: "h", observation: "o", attempt: "a" };
const LISTS = { goal: "goals", hypothesis: "hypotheses", observation: "observations", attempt: "attempts" };
const MAX_TEXT = 2000;
const MAX_REASON = 500;
const MAX_EVIDENCE = 20;
const MAX_CLOSED = 5;
// An evidence reference is kind:value. Findings and Bulletin posts must exist
// in this run; a file, url, or proof name is only checked for its shape.
const REF = /^(finding|agent-finding|bulletin|file|url|proof):(.+)$/;

export const emptyCampaign = () => ({ seq: 0, goals: [], hypotheses: [], observations: [], attempts: [] });

// The campaign of an older doc has no key yet: make one in place. A commit
// overlay may be mutated; a snapshot must not (readCampaign never calls this).
export function campaignOf(board) {
  if (!board.campaign || typeof board.campaign !== "object") board.campaign = emptyCampaign();
  const campaign = board.campaign;
  campaign.seq ??= 0;
  for (const list of Object.values(LISTS)) if (!Array.isArray(campaign[list])) campaign[list] = [];
  return campaign;
}

function text(value, field, max) {
  const out = typeof value === "string" ? value.trim() : "";
  if (!out) throw new Error(`${field} must not be empty.`);
  if (out.length > max) throw new Error(`${field} must be at most ${max} characters.`);
  return out;
}

// Resolve evidence references against the run's closed catalogue: recorded
// findings, recorded agent findings, and Bulletin posts. Duplicates collapse.
export function evidenceRefs(values, has) {
  if (values === undefined) return [];
  if (!Array.isArray(values)) throw new Error("evidence must be an array of references.");
  if (values.length > MAX_EVIDENCE) throw new Error(`At most ${MAX_EVIDENCE} evidence references per call.`);
  const out = [];
  for (const raw of values) {
    const value = typeof raw === "string" ? raw.trim() : "";
    const match = REF.exec(value);
    if (!match) throw new Error(`Evidence "${value}" must be kind:value with kind finding, agent-finding, bulletin, file, url, or proof.`);
    const [, kind, ref] = match;
    if (kind === "finding" || kind === "agent-finding") {
      const n = Number(ref);
      if (!Number.isSafeInteger(n) || n < 1) throw new Error(`Evidence ${value} must end in a positive finding number.`);
      const known = kind === "finding" ? has.finding(n) : has.agentFinding(n);
      if (!known) throw new Error(`Evidence ${value} is not recorded in this run yet.`);
    }
    if (kind === "bulletin" && !has.bulletin(ref)) throw new Error(`Evidence ${value} is not a Bulletin post of this run.`);
    if (kind === "url" && !/^https?:\/\/\S+$/.test(ref)) throw new Error(`Evidence ${value} must be an http or https url.`);
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

// The record a child must point at, on the board it is writing to.
function find(campaign, id, kind) {
  if (typeof id !== "string" || !id) throw new Error("An id must be a non-empty string.");
  for (const [listKind, list] of Object.entries(LISTS)) {
    const record = campaign[list].find((r) => r.id === id);
    if (record) {
      if (kind && listKind !== kind) throw new Error(`${id} is a ${listKind}, not a ${kind}.`);
      return { record, kind: listKind };
    }
  }
  throw new Error(`Unknown campaign record: ${id}. Read campaign_read for the ids.`);
}

// Create one record. hypothesis and attempt point at a goal; an attempt may
// also point at its hypothesis, and an observation at either. Recording under
// a closed goal is allowed: late evidence stays attached.
export function recordCampaign(board, args, { by, finding, agentFinding, bulletin }) {
  const kind = args?.kind;
  if (!KINDS.includes(kind)) throw new Error('kind must be "goal", "hypothesis", "observation", or "attempt".');
  const campaign = campaignOf(board);
  const body = text(args.text, "text", MAX_TEXT);
  const evidence = evidenceRefs(args.evidence, { finding, agentFinding, bulletin });
  let goalId, hypothesisId;
  if (kind === "hypothesis" || kind === "attempt") goalId = find(campaign, args.goalId, "goal").record.id;
  if (kind === "observation" && args.goalId !== undefined) goalId = find(campaign, args.goalId, "goal").record.id;
  if (kind === "attempt" && args.hypothesisId !== undefined) {
    hypothesisId = find(campaign, args.hypothesisId, "hypothesis").record.id;
    if (!goalId) goalId = campaign.hypotheses.find((h) => h.id === hypothesisId).goalId;
  }
  if (kind === "observation" && args.hypothesisId !== undefined) {
    hypothesisId = find(campaign, args.hypothesisId, "hypothesis").record.id;
    if (goalId && campaign.hypotheses.find((h) => h.id === hypothesisId).goalId !== goalId) throw new Error(`${hypothesisId} belongs to another goal.`);
  }
  const record = {
    id: `${PREFIX[kind]}-${++campaign.seq}`, seq: campaign.seq, kind, by,
    ...(goalId ? { goalId } : {}), ...(hypothesisId ? { hypothesisId } : {}),
    text: body, evidence, t: Date.now(),
    ...(kind === "observation" ? {} : { status: "open" }),
  };
  campaign[LISTS[kind]].push(record);
  return record;
}

const hasRef = (record) => record.evidence.some((ref) => REF.test(ref) && !ref.startsWith("file:") && !ref.startsWith("url:"));
const cited = (record) => record.evidence.some((ref) => ref.startsWith("finding:") || ref.startsWith("agent-finding:"));

// Close one record, with its terminal state and a reason. A repeat of the same
// close is a no-op that returns the stored record; another state after a close
// is refused, so a goal never reads two ways.
export function resolveCampaign(board, args, { by, finding, agentFinding, bulletin }) {
  const campaign = campaignOf(board);
  const found = find(campaign, args?.id);
  const states = TERMINAL[found.kind];
  if (!states) throw new Error(`${found.record.id} is an observation; observations have no status.`);
  const status = args?.status;
  if (!states.includes(status)) throw new Error(`status for a ${found.kind} must be one of ${states.join(", ")}.`);
  if (found.record.status !== "open") {
    if (found.record.status === status) return { ...found.record, already: true };
    throw new Error(`${found.record.id} is already ${found.record.status}: ${found.record.reason}`);
  }
  const reason = text(args.reason, "reason", MAX_REASON);
  const added = evidenceRefs(args.evidence, { finding, agentFinding, bulletin });
  const evidence = [...found.record.evidence];
  for (const ref of added) if (!evidence.includes(ref)) evidence.push(ref);
  // Proven means the run recorded a finding for it. Supported and passed mean
  // at least one real reference, so neither closes on the model's word alone.
  if (found.kind === "goal" && status === "proven" && !cited({ evidence })) throw new Error(`${found.record.id} cannot be proven without a finding: or agent-finding: reference.`);
  if (found.kind === "hypothesis" && status === "supported" && !hasRef({ evidence })) throw new Error(`${found.record.id} cannot be supported without an evidence reference.`);
  if (found.kind === "attempt" && status === "passed" && !hasRef({ evidence })) throw new Error(`${found.record.id} cannot be passed without an evidence reference.`);
  Object.assign(found.record, { status, reason, evidence, closedBy: by, closedAt: Date.now() });
  return found.record;
}

const brief = (r) => {
  const { id, kind, status, reason, by, closedBy, closedAt, evidence } = r;
  return { id, kind, status, reason, by, closedBy, closedAt, evidence };
};

// The read path: every open goal, oldest first, with its motivating evidence —
// its own references and the hypotheses, observations and attempts beneath it.
// A terminal goal drops out, and its children go with it. The few latest
// closes stay visible with their reasons so a reader can check them.
export function readCampaign(board) {
  const campaign = board?.campaign ?? emptyCampaign();
  const order = (a, b) => (a.seq ?? 0) - (b.seq ?? 0);
  const under = (list, goalId) => (campaign[list] ?? []).filter((r) => r.goalId === goalId).toSorted(order);
  const goals = (campaign.goals ?? []).filter((g) => g.status === "open").toSorted(order).map((goal) => ({
    ...goal,
    hypotheses: under("hypotheses", goal.id),
    observations: under("observations", goal.id),
    attempts: under("attempts", goal.id),
  }));
  const closed = [...(campaign.goals ?? []), ...(campaign.hypotheses ?? []), ...(campaign.attempts ?? [])]
    .filter((r) => r.status && r.status !== "open")
    .toSorted((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0)).slice(0, MAX_CLOSED).map(brief);
  const counts = Object.fromEntries(Object.values(LISTS).map((list) => [list, (campaign[list] ?? []).length]));
  const open = Object.fromEntries(Object.entries(TERMINAL).map(([kind, states]) => [LISTS[kind], (campaign[LISTS[kind]] ?? []).filter((r) => !states.includes(r.status)).length]));
  return { goals, counts, open, recently_closed: closed };
}

// Rebuild the campaign from the run's own events after a restart. Idempotent:
// a record id is written once, and a close applies once. Unknown lines are
// skipped, so a torn stream still recovers every complete record.
export function campaignFromEvents(events) {
  const campaign = emptyCampaign();
  for (const e of events ?? []) {
    if (e?.ev === "campaign-record" && e.record && KINDS.includes(e.record.kind) && typeof e.record.id === "string") {
      const list = campaign[LISTS[e.record.kind]];
      if (!list.some((r) => r.id === e.record.id)) list.push({ ...e.record });
      campaign.seq = Math.max(campaign.seq, Number(e.record.seq) || 0);
    }
    if (e?.ev === "campaign-resolve" && typeof e.id === "string") {
      const target = [...campaign.goals, ...campaign.hypotheses, ...campaign.attempts].find((r) => r.id === e.id);
      if (!target || target.status !== "open") continue;
      if (!TERMINAL[target.kind]?.includes(e.status)) continue;
      Object.assign(target, { status: e.status, reason: String(e.reason ?? ""), ...(Array.isArray(e.evidence) ? { evidence: e.evidence } : {}), closedBy: e.by, closedAt: e.closedAt });
      campaign.seq = Math.max(campaign.seq, Number(e.seq) || 0);
    }
  }
  return campaign;
}

// The same rebuild from the run's stream file. A torn last line or a damaged
// line in the middle costs that one record, never the whole campaign.
export function campaignFromEventsFile(path) {
  let lines;
  try { lines = readFileSync(path, "utf8").split("\n"); } catch { return emptyCampaign(); }
  const events = [];
  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    try { events.push(JSON.parse(line)); } catch { /* one damaged line */ }
  }
  return campaignFromEvents(events);
}
