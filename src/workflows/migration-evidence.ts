import { createHash } from "node:crypto";
import type { JsonObject } from "./common.js";

export type Row = JsonObject;
export const rows = (v: unknown): Row[] =>
  Array.isArray(v) ? v.filter((x) => x && typeof x === "object" && !Array.isArray(x)) : [];
export function obj(v: unknown): Row {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {};
}
export function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String) : [];
}
export const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export function fingerprint(v: unknown): string {
  return sha(
    JSON.stringify(v, (_, x) =>
      x && typeof x === "object" && !Array.isArray(x)
        ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : x,
    ),
  );
}
const stable = (prefix: string, ...parts: unknown[]) =>
  prefix +
  "_" +
  createHash("sha1")
    .update(parts.map((x) => String(x || "")).join("|"))
    .digest("hex")
    .slice(0, 12);
export const idFields: Record<string, string> = {
  agents: "old_id",
  tools: "old_tool_key",
  actions: "action_id",
  explicit_edges: "edge_id",
  resources: "resource_id",
  classifiers: "contract_id",
  branches: "contract_id",
  templates: "contract_id",
  interactions: "contract_id",
  prompt_reviews: "contract_id",
};
export type Coverage = Record<string, Row[]>;
export const emptyCoverage = (): Coverage =>
  Object.fromEntries(Object.keys(idFields).map((k) => [k, []]));
export type Chunk = {
  id: string;
  agent_ids: string[];
  action_count: number;
  evidence_chars: number;
  targets: string[];
};
export interface Index {
  source: Row;
  graph: { entry_agent_id: string };
  agents: Row[];
  tools: Row[];
  action_edges: Row[];
  explicit_edges: Row[];
  topology: Row;
  risk_items: Row[];
  coverage_required: Coverage;
  chunks: Chunk[];
}

function payload(value: unknown): { agent: Row; graph: Row } | undefined {
  if (Array.isArray(value)) {
    for (const row of value) {
      const found = payload(row);
      if (found) return found;
    }
    return;
  }
  const agent = obj(value),
    graph = obj(obj(agent.meta).multiAgentGraph ?? agent.multiAgentGraph ?? agent);
  if (Array.isArray(graph.agents)) return { agent, graph };
  if (agent.data) return payload(agent.data);
}
function handoffReply(
  meta: Row,
  candidates: { origin: string; id?: unknown; content?: unknown }[],
  enabled: Set<number> | undefined,
  useTemplatePlugin = false,
): Row {
  for (const name of useTemplatePlugin
    ? ["templateReply", "transferToHuman"]
    : ["transferToHuman"]) {
    const c = obj(obj(obj(meta[name + "Plugin"]).meta)[name + "Config"]);
    if (c.enableResponseTemplate === true)
      candidates.push({ origin: name, id: c.responseTemplateId, content: c.responseTemplate });
  }
  const choices: Row[] = [];
  for (const c of candidates) {
    if (c.id != null && c.id !== "" && (!enabled || enabled.has(Number(c.id))))
      choices.push({ origin: c.origin, template_id: Number(c.id) });
    if (typeof c.content === "string" && c.content.trim())
      choices.push({ origin: c.origin, template_content: c.content });
  }
  return choices.length
    ? {
        transfer_type: choices[0].template_id != null && !enabled ? "VERIFY_TEMPLATE" : "TEMPLATE",
        ...choices[0],
        fallbacks: choices.slice(1),
      }
    : { transfer_type: "NO_REPLY" };
}
function protectedReferences(
  prompt: string,
  id: string,
  tools: Row[],
  meta: Row,
  enabled: Set<number> | undefined,
) {
  const refs: Row[] = [];
  function collect(pattern: RegExp, kind: string, fields: (m: RegExpMatchArray) => Row) {
    for (const m of prompt.matchAll(pattern)) {
      const start = m.index!,
        end = start + m[0].length;
      if (
        refs.some(
          (r) => Number(obj(r.source_span).start) < end && start < Number(obj(r.source_span).end),
        )
      )
        continue;
      refs.push({
        kind,
        protected_ref_id: stable("protected_prompt_ref", id, kind, start, end),
        source_span: { start, end },
        source_quote: m[0],
        ...fields(m),
      });
    }
  }
  collect(
    /\btemplate_reply\s+tool\s*[（(]\s*template\s*id\s*:\s*(-?\d+)\s*[)）]/gi,
    "TEMPLATE_REPLY",
    (m) => ({ template_id: Number(m[1]) }),
  );
  collect(
    /\btransfer_to_agent(?:\s+tool)?\s*(?:[（(]\s*reason\s*:\s*([^\n()（）]+?)\s*[)）]|with\s+(?:the\s+)?reason\s*:\s*"([^"\n]+)")/gi,
    "TRANSFER_TO_HUMAN",
    (m) => ({
      transfer_reason: (m[1] ?? m[2]).trim(),
      handoff_reply: handoffReply(meta, [], enabled),
    }),
  );
  collect(
    /\btransfer_to_agent(?:\s+tool)?\s*[（(]\s*template[_ ]id\s*:\s*(-?\d+)\s*[)）]/gi,
    "TRANSFER_TO_HUMAN",
    (m) => ({
      source_template_id: Number(m[1]),
      handoff_reply: handoffReply(
        meta,
        [{ origin: "call", id: Number(m[1]) || undefined }],
        enabled,
        Number(m[1]) !== 0,
      ),
    }),
  );
  for (const tool of tools.filter((t) => Number(t.id) > 0)) {
    const escaped = String(tool.name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    collect(new RegExp("(?<![a-z0-9_])" + escaped + "\\s+tool\\b", "gi"), "BUSINESS_TOOL", () => ({
      tool_id: Number(tool.id),
      tool_name: tool.name,
    }));
  }
  return refs.sort((a, b) => Number(obj(a.source_span).start) - Number(obj(b.source_span).start));
}
export function analyzeMulti(value: unknown, enabled?: Set<number>): Index {
  const source = payload(value);
  if (!source) throw new Error("input does not contain a multiAgentGraph");
  const { agent, graph } = source,
    coverage = emptyCoverage(),
    agents: Row[] = [],
    tools: Row[] = [],
    actions: Row[] = [],
    edges: Row[] = [];
  const ids = new Set<string>();
  for (const a of rows(graph.agents)) {
    const id = String(a.id ?? a.agentId ?? "");
    if (!id || ids.has(id)) throw new Error("missing or duplicate source agent id: " + id);
    ids.add(id);
    const name = String(a.name ?? id),
      prompt = String(a.prompt ?? a.displayPrompt ?? ""),
      meta = obj(a.meta);
    agents.push({ id, name, raw_trimmed: a });
    coverage.agents.push({ agent_id: id, old_id: id, old_name: name });
    const classifier = obj(meta.classifierPlugin);
    const plugins = rows(a.usedPlugins);
    for (const [i, p] of [
      ...plugins,
      ...(Object.keys(classifier).length ? [classifier] : []),
    ].entries()) {
      const isClassifier = i === plugins.length,
        pm = obj(p.meta),
        config = obj(pm.externalHttpCallConfig);
      const pid = String(p.id ?? p.pluginId ?? p.toolId ?? ""),
        pname = String(p.name ?? p.pluginName ?? pid);
      const key = stable("tool", id, pid, i);
      if (!isClassifier) {
        tools.push({
          agent_id: id,
          id: pid,
          name: pname,
          tool_key: key,
          type: p.type,
          action_statuses: config.actionStatuses ?? pm.actionStatuses ?? p.actionStatuses ?? [],
          request_param: config.requestParam,
          response_param: config.responseParam,
        });
        coverage.tools.push({
          agent_id: id,
          old_tool_key: key,
          old_tool_id: pid,
          old_tool_name: pname,
        });
        if (pid)
          coverage.resources.push({
            agent_id: id,
            resource_id: stable("resource", id, pid),
            kind: "tool",
            id: pid,
            name: pname,
          });
      } else {
        const configured = obj(pm.classifierConfig).intents;
        const candidates = Array.isArray(configured)
          ? rows(configured)
          : [p, pm].flatMap((container) =>
              ["categories", "intents", "classifications", "classifyConfigs"].flatMap((k) =>
                rows(container[k]),
              ),
            );
        const categories: Row[] = [];
        for (const cat of candidates) {
          const name = cat.name || cat.category || cat.label;
          const id = String(cat.id ?? cat.categoryId ?? name ?? "");
          if (id && !categories.some((c) => c.id === id))
            categories.push({
              id,
              name: String(name || id),
              desc: cat.desc ?? cat.description ?? "",
              examples: cat.examples ?? [],
            });
        }
        coverage.classifiers.push({
          agent_id: id,
          contract_id: stable("classifier", id, pid),
          categories,
          plugin_id: pid,
        });
      }
      for (const [gi, g] of rows(
        pm.toolAfterExecuteActions ?? p.toolAfterExecuteActions,
      ).entries()) {
        const origin = isClassifier ? "classifier" : key,
          group = stable("action_group", id, origin, g.matchStatus, gi);
        const list = g.actions ?? g.action,
          ordered = rows(Array.isArray(list) ? list : [list]);
        coverage.branches.push({
          agent_id: id,
          contract_id: group,
          match_status: g.matchStatus ?? null,
          actions: ordered,
        });
        for (const [ai, raw] of ordered.entries()) {
          const type = raw.type ?? raw.actionType,
            value = raw.value ?? raw.targetAgentId ?? raw.agentId;
          const aid = stable("action", id, origin, g.matchStatus, gi, ai, type, value);
          const templateId =
            type === "TEMPLATE_REPLY"
              ? value
              : raw.user_input_template_enable === true
                ? raw.user_input_template_id
                : raw.user_input_template_enable === false
                  ? undefined
                  : raw.templateId;
          const content =
            raw.user_input_template_enable === false
              ? undefined
              : (raw.user_input_template_content ?? raw.templateContent);
          const groupedTemplate = ordered
            .filter((x) => (x.type ?? x.actionType) === "TEMPLATE_REPLY")
            .at(-1);
          const reply =
            type === "TRANSFER_TO_HUMAN"
              ? handoffReply(
                  meta,
                  [
                    { origin: "action", id: templateId, content },
                    { origin: "group_template", id: groupedTemplate?.value },
                  ],
                  enabled,
                )
              : undefined;
          const action = {
            type,
            value,
            raw,
            handoff_reply: reply,
            ...(type === "TEMPLATE_REPLY" &&
            ordered.some((a) => (a.type ?? a.actionType) === "TRANSFER_TO_HUMAN")
              ? { included_in_handoff: true }
              : {}),
            template_id: templateId,
            template_content: content,
            reason:
              raw.reason ??
              raw.transferReason ??
              (type === "TRANSFER_TO_HUMAN" ? value : undefined),
          };
          const record = {
            source: isClassifier ? "classifier_plugin" : "used_plugin",
            action_id: aid,
            agent_id: id,
            from_agent: id,
            action_group_id: group,
            tool_id: pid,
            match_status: g.matchStatus ?? null,
            sequence: ai,
            action,
          };
          actions.push(record);
          coverage.actions.push(record);
          if (templateId != null || content) {
            coverage.templates.push({
              agent_id: id,
              contract_id: stable("template", aid),
              action_id: aid,
              template_id: templateId,
              template_content: content,
            });
            coverage.interactions.push({
              agent_id: id,
              contract_id: stable("interaction", aid),
              action_id: aid,
              waits_for_user:
                raw.user_input_template_enable === true &&
                !ordered.some((r) => r.type === "TRANSFER_TO_HUMAN"),
            });
          }
        }
      }
    }
    if (prompt.trim())
      coverage.prompt_reviews.push({
        agent_id: id,
        contract_id: stable("prompt_review", id, sha(prompt)),
        prompt,
        prompt_sha256: sha(prompt),
        prompt_char_count: [...prompt].length,
        protected_refs: protectedReferences(
          prompt,
          id,
          tools.filter((t) => t.agent_id === id),
          meta,
          enabled,
        ),
      });
    for (const key of [
      "knowledgeAiReplyConfig",
      "knowledgeAiReplyPlugin",
      "transferToHumanPlugin",
      "templateReplyPlugin",
      "transferToHumans",
      "finishAgentPlugin",
    ]) {
      if (meta[key])
        coverage.resources.push({
          agent_id: id,
          resource_id: stable("resource", id, key),
          kind: key,
          config: meta[key],
        });
    }
  }
  if (!ids.size) throw new Error("source graph contains no agents");
  for (const [i, e] of rows(graph.agentEdges).entries()) {
    const from = String(e.fromAgentId ?? e.source ?? e.from ?? ""),
      to = String(e.toAgentId ?? e.target ?? e.to ?? "");
    const edge = {
      edge_id: stable("agent_edge", from, to, i),
      // Even a dangling edge must reach a worker for review.
      agent_id: ids.has(from) ? from : ids.has(to) ? to : agents[0].id,
      from,
      to,
      routing_semantics: "model_selectable",
    };
    coverage.explicit_edges.push(edge);
    edges.push(edge);
  }
  const switches = actions.filter((a) =>
    ["SWITCH_AGENT", "SWITCH_TO_AGENT"].includes(String(obj(a.action).type)),
  );
  const entry = String(
    graph.entryAgentId ??
      graph.entry_agent_id ??
      graph.entry ??
      [...ids].find((id) => !switches.some((a) => String(obj(a.action).value) === id)) ??
      agents[0].id,
  );
  if (!ids.has(entry)) throw new Error("unknown entry agent " + entry);
  const controls = switches.map((a) => ({
    from: String(a.from_agent),
    to: String(obj(a.action).value),
    id: a.action_id,
  }));
  const selectable = edges.map((e) => ({ from: String(e.from), to: String(e.to), id: e.edge_id }));
  const allRoutes = [...controls, ...selectable];
  const reachable = (routes: typeof controls) => {
    const outgoing = new Map<string, string[]>();
    for (const { from, to } of routes) {
      if (!outgoing.has(from)) outgoing.set(from, []);
      if (ids.has(to)) outgoing.get(from)!.push(to);
    }
    const found = new Set([entry]);
    for (const from of found) for (const to of outgoing.get(from) ?? []) found.add(to);
    return found;
  };
  const reached = reachable(allRoutes);
  const unreachable = [...ids].filter((id) => !reached.has(id));
  const risk_items: Row[] = [
    ...unreachable.map((id) => ({ kind: "unreachable_agent", ref: id, section: "agents" })),
    ...allRoutes
      .filter((e) => !ids.has(e.from) || !ids.has(e.to))
      .map((e) => ({
        kind: "missing_route_endpoint",
        ref: e.id,
        section: controls.some((c) => c.id === e.id) ? "actions" : "explicit_edges",
        from: e.from,
        to: e.to,
      })),
  ];
  for (const risk of risk_items) {
    const section = String(risk.section);
    const record = coverage[section].find((r) => r[idFields[section]] === risk.ref);
    if (record) record.source_risk = risk;
  }
  const chunks = [entry, ...[...ids].filter((x) => x !== entry)].map((id, i) => ({
    id: "chunk_" + String(i).padStart(3, "0"),
    agent_ids: [id],
    action_count: actions.filter((a) => a.agent_id === id).length,
    evidence_chars: String(coverage.prompt_reviews.find((p) => p.agent_id === id)?.prompt ?? "")
      .length,
    targets: switches.filter((a) => a.agent_id === id).map((a) => String(obj(a.action).value)),
  }));
  return {
    source: { id: agent.id ?? agent.agentId ?? "unknown", name: agent.name ?? "multi_agent" },
    graph: { entry_agent_id: entry },
    agents,
    tools,
    action_edges: actions,
    explicit_edges: edges,
    topology: {
      control_edges: controls,
      model_selectable_edges: selectable,
      reachable_agent_ids: [...reached],
      deterministically_reachable_agent_ids: [...reachable(controls)],
      unreachable_agent_ids: unreachable,
    },
    risk_items,
    coverage_required: coverage,
    chunks,
  };
}
