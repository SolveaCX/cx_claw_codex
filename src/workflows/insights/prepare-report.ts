import type { Diagnosis } from "./diagnosis.js";
import type { evidence } from "./collect.js";
import { emptyMetric, intentsById, type targets, type Metric, type Snapshot } from "./metrics.js";
export type Evidence = Awaited<ReturnType<typeof evidence>>;
export function pct(n: number, d: number) {
  return d ? ((100 * n) / d).toFixed(2) + "%" : "不可用";
}
export function totals(metrics: Metric[], name: string) {
  const sum = emptyMetric(name, name);
  for (const m of metrics)
    for (const field of ["tickets", "messages", "replies", "resolved", "handoffs"] as const)
      sum[field] += m[field];
  return sum;
}

export function prepareReport(
  s: Snapshot,
  assignments: Record<string, string>,
  coverage: ReturnType<typeof targets>,
  diagnosis: Diagnosis,
  materials: Map<string, Evidence>,
) {
  const strategy = new Map(coverage.strategy.map((t) => [t.key, t]));
  const agents = new Map(coverage.reasonAgents.map((m) => [m.id, m]));
  const chosen = new Map<string, Metric>();
  const actionable = new Set<string>();
  const findingIds = new Set<string>();
  for (const f of diagnosis.findings) {
    if (findingIds.has(f.id)) throw new Error("Duplicate finding " + f.id);
    findingIds.add(f.id);
    if (f.section !== "LOW_REPLY_AGENT") {
      if (
        (f.intentId == null) === (f.channel == null) ||
        f.agentId != null ||
        f.handoffAnalysis.length ||
        !f.suggestion
      )
        throw new Error("Invalid strategy finding " + f.id);
      const key = f.intentId != null ? "intent:" + f.intentId : "channel:" + f.channel;
      const t = strategy.get(key);
      if (!t || f.section !== t.section) throw new Error("Unexpected strategy finding " + key);
      strategy.delete(key);
      if (
        !f.evidenceIds.some((ref) => t.evidence.includes(ref)) ||
        f.evidenceIds.some((ref) => ref.startsWith("strategy:") && !t.evidence.includes(ref))
      )
        throw new Error("Invalid strategy evidence for " + key);
      f.evidenceIds.sort((a, b) => Number(t.evidence.includes(b)) - Number(t.evidence.includes(a)));
      chosen.set(f.id, t.metric);
      if (s.routes !== null && t.metric.replies * 5 <= t.metric.messages * 2) actionable.add(f.id);
    } else {
      const id = f.agentId ?? "",
        m = agents.get(id),
        e = materials.get(id);
      if (!m || !e || e.agentId !== id || f.intentId != null || f.channel != null)
        throw new Error("Missing or unexpected representative " + id);
      agents.delete(id);
      chosen.set(f.id, m);
      const reasons = new Map(e.reasons.map((r) => [JSON.stringify([r.category, r.key]), r]));
      for (const r of f.handoffAnalysis) {
        const key = JSON.stringify([r.category, r.reasonKey]),
          source = reasons.get(key);
        if (!source || source.count < 10 || source.share < 0 || source.share > 100)
          throw new Error("Invalid reason " + key);
        if (r.category === "TRANSFER_TO_HUMAN_BY_CHATFLOW") {
          if (
            r.reasonKey === "TRANSFER_NODE_TRIGGERED" ||
            source.sampleStatus !== "complete" ||
            !source.samples.length
          )
            throw new Error("Incomplete samples for " + key);
          if (e.agentType === "CHAT_FLOW" && !e.graph)
            throw new Error("Missing published graph for " + id);
        } else if (
          r.displayReason != null ||
          !["complete", "not_required"].includes(source.sampleStatus)
        )
          throw new Error("Invalid fixed reason " + key);
        r.count = source.count;
        r.share = source.share;
        r.sampleChatIds = source.samples.map((t) => String(t.chatId));
        if (new Set(r.sampleChatIds).size !== r.sampleChatIds.length)
          throw new Error("Duplicate sample for " + key);
        reasons.delete(key);
      }
      if (reasons.size)
        throw new Error("Missing reason for " + id + ": " + [...reasons.keys()].join(", "));
      if (e.reasons.length && m.messages && m.replies * 5 <= m.messages * 2) actionable.add(f.id);
    }
    f.evidenceIds = [...new Set(f.evidenceIds)].slice(0, 20);
  }
  if (strategy.size || agents.size)
    throw new Error("Missing findings: " + [...strategy.keys(), ...agents.keys()].join(", "));
  const byId = new Map(diagnosis.findings.map((f) => [f.id, f]));
  const intentMetrics = intentsById(s.reports.intents);
  const actions = diagnosis.improvements.map((item) => {
    item.evidenceIds = [...new Set(item.evidenceIds)].slice(0, 20);
    const linked = item.findingIds.map((id) => {
      const finding = byId.get(id);
      if (!finding || !actionable.delete(id))
        throw new Error("Unexpected or repeated action finding " + id);
      return finding;
    });
    const agent = linked.find((f) => f.agentId);
    if (agent && (linked.length !== 1 || item.opportunityId !== "agent:" + agent.agentId))
      throw new Error("Agent action must reference its representative");
    const dimensions = agent
      ? [linked]
      : [linked.filter((f) => f.intentId != null), linked.filter((f) => f.channel != null)];
    let estimated = false,
      gain = 0;
    const rows: string[][] = [];
    for (const dimension of dimensions.filter((d) => d.length)) {
      const selected = new Set(dimension.map((f) => chosen.get(f.id)!.id));
      const allMetrics = agent
        ? s.reports.agents
        : dimension[0].intentId != null
          ? intentMetrics
          : s.reports.channels;
      const metrics = allMetrics.filter((m) => selected.has(m.id));
      const m = totals(metrics, ""),
        total = s.reports.messages[0]?.messages ?? 0;
      const atTarget = m.messages > 0 && m.replies * 5 === m.messages * 2;
      const current = pct(m.replies, m.messages);
      let effect = "不可估算";
      if (m.messages && total) {
        if (estimated) effect = "与意图范围可能重叠，不另计";
        else if (atTarget) effect = "—";
        else {
          gain = Math.max(0, 40 * m.messages - 100 * m.replies);
          effect = (gain / total).toFixed(2) + "%";
          estimated = true;
        }
      }
      const scenario = [...new Set(metrics.map((m) => m.name))].join("、");
      const entries = agent
        ? [...agent.handoffAnalysis]
            .sort((a, b) => (b.share ?? 0) - (a.share ?? 0))
            .slice(0, 5)
            .map((r) => [r.reasonKey, r.suggestion])
        : [[scenario, item.action]];
      for (const [detail, action] of entries)
        rows.push([
          item.priority,
          scenario,
          detail,
          action,
          atTarget ? "当前 " + current + "（已达 40%）" : current + " → 40%",
          effect,
        ]);
    }
    return { priority: item.priority, gain, rows };
  });
  if (actionable.size) throw new Error("Missing actions for " + [...actionable].join(", "));
  actions.sort((a, b) => a.priority.localeCompare(b.priority) || b.gain - a.gain);
  const groups = Object.entries(coverage.representatives)
    .map(([category, rep]) => {
      const members = s.reports.agents
        .filter((m) => m.tickets > 0 && assignments[m.id] === category)
        .sort((a, b) => b.tickets - a.tickets || (a.id < b.id ? -1 : 1));
      return {
        category,
        rep,
        members,
        metric: totals(members, category + "（代表agent：" + rep.name + "）"),
        handoffs: diagnosis.findings.find((f) => f.agentId === rep.id)?.handoffAnalysis ?? [],
      };
    })
    .sort((a, b) => b.metric.tickets - a.metric.tickets);
  return {
    s,
    diagnosis,
    groups,
    chosen,
    actions: actions.flatMap((a) => a.rows),
    agentOnly: coverage.agentOnly,
  };
}
