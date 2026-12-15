export type Row = Record<string, any>;
export type Metric = {
  id: string;
  name: string;
  tickets: number;
  messages: number;
  replies: number;
  resolved: number;
  handoffs: number;
};
export type Snapshot = {
  tenantId: number;
  environment: string;
  projectId: number;
  dimension: "all" | "intents" | "agents" | "channels";
  start: string;
  end: string;
  channel?: string;
  reports: Record<"tickets" | "messages" | "agents" | "intents" | "channels", Metric[]>;
  routes: Row[] | null;
  descriptions: Record<string, string> | null;
};
export const categories = [
  "产品问题",
  "物流问题",
  "包裹问题",
  "订单问题",
  "退换货问题",
  "售前问题",
  "发票问题",
  "其他",
];

type Report = "tickets" | "messages" | "agents" | "intents";
const ticketFields = {
  tickets: "totalTicketCount",
  resolved: "aiIncomingResolvedTicketCount",
};
const messageFields = { messages: "totalMessageCount", replies: "aiReplyMessageCount" };
const metricFields = {
  tickets: ticketFields,
  messages: messageFields,
  intents: { ...ticketFields, ...messageFields },
  agents: { ...ticketFields, ...messageFields, handoffs: "handoffTicketCount" },
};
export function emptyMetric(id: string, name: string): Metric {
  return { id, name, tickets: 0, resolved: 0, messages: 0, replies: 0, handoffs: 0 };
}
export function aggregate(rows: Row[], report: Report, channelTotals = false) {
  const groups = new Map<string, Metric>();
  for (const row of rows) {
    if (report === "agents" && row.agentId == null) continue;
    const id = String(
      report === "intents" ? row.intentId || "0" : report === "agents" ? row.agentId : "total",
    );
    const name =
      report === "intents"
        ? String(row.intentName || "无意图")
        : report === "agents"
          ? row.agentName || "未命名Agent"
          : id;
    const group = report === "intents" ? JSON.stringify([id, name]) : id;
    const metric = groups.get(group) ?? emptyMetric(id, name);
    for (const [field, source] of Object.entries(metricFields[report]) as [
      keyof Omit<Metric, "id" | "name">,
      string,
    ][]) {
      if (channelTotals && !Object.hasOwn(row, source))
        throw new Error(report + "[" + id + "]: missing " + source);
      const count = row[source];
      if (typeof count === "number" && Number.isFinite(count)) metric[field] += count;
    }
    groups.set(group, metric);
  }
  return [...groups.values()];
}

// The overview groups by display name, while strategy findings follow one ID across renames.
export function intentsById(rows: Metric[]) {
  const byId = new Map<string, Metric>();
  for (const row of rows) {
    const metric = byId.get(row.id) ?? emptyMetric(row.id, row.name);
    metric.name = row.name === "0" ? "无意图" : row.name;
    for (const key of ["tickets", "messages", "replies", "resolved"] as const)
      metric[key] += row[key];
    byId.set(row.id, metric);
  }
  return [...byId.values()];
}

type Match = boolean | null;
function matchRule(rule: Row, facts: Row): Match {
  const actual = facts[rule.apiName],
    values: unknown[] = rule.values ?? [],
    op = rule.relation,
    partial = rule.apiName === "__intent_ids";
  if (actual === undefined || (rule.type && rule.type !== "GENERIC")) return null;
  if (rule.apiType === "TEXT") {
    const text = String(actual).toLowerCase(),
      expected = values.map((v) => String(v ?? "").toLowerCase()),
      has = expected.includes(text);
    if (partial && ["EQUAL", "NOT_EQUAL"].includes(op)) return null;
    if (op === "EQUAL") return expected.every((v) => v === text);
    if (op === "IN") return partial && expected.length && !has ? null : has;
    if (["NOT_IN", "NOT_EQUAL"].includes(op)) return partial && has ? null : !has;
  }
  if (rule.apiType === "NUMBER") {
    if (["IN", "NOT_IN"].includes(op)) return false;
    if (["EQUAL", "NOT_EQUAL", "CONTAIN", "NOT_CONTAIN"].includes(op)) {
      const ns = values.map(Number);
      if (ns.some((n) => !Number.isFinite(n)) || !Number.isFinite(Number(actual))) return null;
      const has = ns.includes(Number(actual)),
        matches = ["EQUAL", "CONTAIN"].includes(op) ? has : !has;
      if (!partial) return matches;
      if (op === "NOT_CONTAIN" || (rule.matchAll && ["EQUAL", "NOT_EQUAL"].includes(op)))
        return matches ? null : false;
      return matches ? true : null;
    }
  }
  return null;
}

function match(condition: Row | null, facts: Row): Match {
  if (!condition) return true;
  const parts: Match[] = [];
  if (condition.intentIds?.length)
    parts.push(condition.intentIds.includes(facts.__intent_ids) ? true : null);
  for (const rule of condition.rules ?? []) {
    if (rule.children?.length) return null;
    parts.push(matchRule(rule, facts));
  }
  for (const child of condition.and ?? []) parts.push(match(child, facts));
  if (condition.or?.length) {
    const options = condition.or.map((child: Row) => match(child, facts));
    parts.push(options.includes(true) ? true : options.includes(null) ? null : false);
  }
  return parts.includes(false) ? false : parts.includes(null) ? null : true;
}

export function targets(s: Snapshot, assignments?: Record<string, string>) {
  const agents = s.reports.agents
    .filter((m) => m.tickets > 0)
    .sort((a, b) => b.tickets - a.tickets || (a.id < b.id ? -1 : 1));
  if (
    assignments &&
    (Object.keys(assignments).length !== agents.length ||
      agents.some((a) => !categories.includes(assignments[a.id])))
  )
    throw new Error("categories.json must assign one valid category to every active agent");
  const reps = new Map<string, Metric>();
  if (assignments)
    for (const agent of agents)
      if (!reps.has(assignments[agent.id])) reps.set(assignments[agent.id], agent);
  const strategy = [];
  const selected: { intents: Record<string, Row>; channels: Record<string, Row> } = {
    intents: {},
    channels: {},
  };
  const agentOnly: string[] = [];
  for (const dimension of ["intents", "channels"] as const) {
    for (const metric of dimension === "intents"
      ? intentsById(s.reports.intents)
      : s.reports.channels) {
      if (!metric.tickets || !metric.messages) continue;
      const facts: Row = {};
      if (dimension === "intents" && metric.id !== "0") facts.__intent_ids = Number(metric.id);
      if (dimension === "channels" || s.channel)
        facts.__touch_point = dimension === "channels" ? metric.id : s.channel;
      const routes: Row[] = [];
      let covered = false;
      for (const route of s.routes ?? []) {
        const result = match(route.condition, facts);
        if (result === false) continue;
        routes.push(route);
        if (result === true) {
          covered = true;
          break;
        }
      }
      const noRoute = s.routes !== null && !routes.length;
      if (metric.replies && !noRoute && metric.replies * 10 >= metric.messages) continue;
      if (
        dimension === "intents" &&
        covered &&
        routes.every((r) =>
          ["AGENT", "SOP_AGENT", "FLOW_AGENT", "CUSTOM_AGENT"].includes(r.action.type),
        )
      )
        agentOnly.push(metric.id);
      const skip = Boolean(
        metric.replies &&
        covered &&
        routes.every((r) =>
          [
            "AGENT",
            "SOP_AGENT",
            "FLOW_AGENT",
            "CUSTOM_AGENT",
            "AI_REPLY",
            "GPT_REPLY",
            "PRODUCT_RECOMMEND",
          ].includes(r.action.type),
        ),
      );
      const key = (dimension === "intents" ? "intent:" : "channel:") + metric.id;
      const target = {
        key,
        metric,
        ticketShare: s.reports.tickets[0]?.tickets
          ? metric.tickets / s.reports.tickets[0].tickets
          : null,
        upliftPoints:
          !s.channel && s.reports.messages[0]?.messages
            ? Math.max(0, 40 * metric.messages - 100 * metric.replies) /
              s.reports.messages[0].messages
            : null,
        section: !metric.replies || noRoute ? "NO_REPLY" : "LOW_REPLY_INTENT",
        covered,
        evidence: routes.length ? routes.map((r) => "strategy:" + r.id) : [key],
      };
      const actions = new Set(routes.map((r) => r.action.type));
      selected[dimension][metric.id] = {
        ...metric,
        [dimension === "channels" ? "channel" : "intentId"]: metric.id,
        replyRate: metric.replies / metric.messages,
        ticketShare: target.ticketShare,
        section: skip ? null : target.section,
        onlyAgentRoutes:
          covered &&
          routes.every((r) =>
            ["AGENT", "SOP_AGENT", "FLOW_AGENT", "CUSTOM_AGENT"].includes(r.action.type),
          ),
        complexRouting: routes.length > 10 || (routes.length >= 3 && actions.size > 1),
        routeIds: routes.map((r) => r.id),
        hasUnconditionalMatch: covered,
        upliftPoints: target.upliftPoints,
      };
      if (!skip) strategy.push(target);
    }
  }
  return {
    ...selected,
    strategy,
    agentOnly,
    representatives: Object.fromEntries(reps),
    reasonAgents: [...reps.values()].filter((a) => a.handoffs > 0),
  };
}
