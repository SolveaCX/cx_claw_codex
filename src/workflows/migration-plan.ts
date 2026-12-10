import {
  emptyCoverage,
  fingerprint,
  idFields,
  obj,
  rows,
  strings,
  type Coverage,
  type Index,
  type Row,
} from "./migration-evidence.js";

export type Mapping = { blocks: Row[]; relations: Row[] };
export interface Plan {
  partial?: boolean;
  sop_mapping: Mapping;
  coverage: Coverage;
  open_questions: Row[];
  review_scope?: unknown;
  flow_skeleton?: unknown;
  node_decision?: Row[];
  merge_groups?: Row[];
  old_semantics?: unknown[];
  prompt_cleanup?: unknown[];
  flow_skeleton_delta?: Record<string, unknown[]>;
}
export function coverageFor(index: Index, ids: Set<string>): Coverage {
  return Object.fromEntries(
    Object.entries(index.coverage_required).map(([section, records]) => [
      section,
      records.filter((r) => ids.has(String(r.agent_id))),
    ]),
  );
}
function targets(record: Row) {
  return strings(record.mapped_to);
}
function dropped(record: Row) {
  return (
    ["dropped", "dropped_with_reason"].includes(String(record.decision)) &&
    record.resolved === true &&
    Boolean(record.resolution)
  );
}
function checkedDecision(record: Row) {
  if (
    ![
      "preserved",
      "merged",
      "split",
      "rewritten",
      "edge_only",
      "open_question",
      "dropped",
      "dropped_with_reason",
    ].includes(String(record.decision)) ||
    !String(record.reason ?? "").trim()
  )
    throw new Error("coverage requires a migration decision and reason");
  if (["dropped", "dropped_with_reason"].includes(String(record.decision)) && !dropped(record))
    throw new Error("dropping source behavior requires a confirmed resolution");
  if (record.entry_block_id && !targets(record).includes(String(record.entry_block_id)))
    throw new Error("entry_block_id must belong to mapped_to");
  if (!dropped(record) && record.decision !== "open_question" && !targets(record).length)
    throw new Error("coverage requires mapped_to");
}
export const targetOptions: Record<string, string[]> = {
  TEMPLATE_REPLY: ["AGENT_LIBRARY_BLOCK", "REPLY_TEMPLATE"],
  TRANSFER_TO_HUMAN: ["TRANSFER_NODE"],
  BUSINESS_TOOL: ["AGENT_LIBRARY_BLOCK", "TOOL_NODE"],
  KNOWLEDGE_AI_REPLY: ["AGENT_LIBRARY_BLOCK", "AGENT_KNOWLEDGE", "RAG_REPLY"],
  FIXED_WORDING: ["NODE_PROMPT_FIELD"],
  INLINE_FIXED_REPLY: ["AGENT_INLINE_WORDING", "REPLY_PROMPT", "REPLY_DYNAMIC_TEMPLATE"],
  WAIT_FOR_USER: ["AGENT_WAIT", "REPLY_WAIT", "QUESTION_WAIT"],
};

function promptDecision(record: Row, required: Coverage, mapping: Mapping) {
  if (record.reviewed_full_prompt !== true || record.source_prompt_sha256 !== record.prompt_sha256)
    throw new Error("full prompt review/hash required for " + record.contract_id);
  if (!Array.isArray(record.discovered_blocks) || !Array.isArray(record.control_semantics))
    throw new Error("prompt review requires discovered_blocks and control_semantics arrays");
  const source = String(record.prompt),
    discovered = rows(record.discovered_blocks);
  for (const ref of rows(record.protected_refs)) {
    const matches = discovered.filter((d) => d.protected_ref_id === ref.protected_ref_id);
    if (matches.length > 1)
      throw new Error("duplicate protected reference " + ref.protected_ref_id);
    const b = matches[0];
    if (!b) throw new Error("missing protected prompt reference " + ref.protected_ref_id);
    for (const [k, v] of Object.entries(ref))
      if (k in b && fingerprint(b[k]) !== fingerprint(v))
        throw new Error("protected prompt reference differs: " + ref.protected_ref_id);
    Object.assign(b, ref);
  }
  for (const [sequence, b] of discovered.entries()) {
    b.sequence = sequence;
    b.block_id ??= String(record.contract_id) + "_" + sequence;
    b.decision ??= record.decision;
    b.reason ??= record.reason;
    checkedDecision(b);
    const unresolved = dropped(b) || b.decision === "open_question";
    if (!unresolved) {
      const options = targetOptions[String(b.kind)] ?? [];
      if (!b.target_type && options.length === 1) b.target_type = options[0];
      if (b.kind === "WAIT_FOR_USER" && !b.target_type && targets(b).length === 1) {
        const step = mapping.blocks.find((step) => step.id === targets(b)[0]);
        const types = strings(step?.selected_nodes);
        if (types.length === 1) b.target_type = types[0].split("(")[0] + "_WAIT";
      }
      if (!options.includes(String(b.target_type)))
        throw new Error("invalid render target for " + b.kind);
      if (b.kind === "BUSINESS_TOOL") {
        const tools = required.tools.filter(
          (t) =>
            t.agent_id === record.agent_id &&
            (b.tool_id == null || String(t.old_tool_id) === String(b.tool_id)) &&
            (!b.tool_name || t.old_tool_name === b.tool_name),
        );
        if (!(b.tool_id || b.tool_name) || tools.length !== 1)
          throw new Error("business tool needs a unique source binding");
        b.tool_id = Number(tools[0].old_tool_id);
        b.tool_name = tools[0].old_tool_name;
      }
    }

    if (
      b.protected_ref_id &&
      !rows(record.protected_refs).some((ref) => ref.protected_ref_id === b.protected_ref_id)
    )
      throw new Error("unknown protected reference " + b.protected_ref_id);
    const span = obj(b.source_span),
      quote = b.source_quote;
    if (
      typeof span.start === "number" &&
      typeof span.end === "number" &&
      span.start >= 0 &&
      span.end > span.start &&
      span.end <= source.length
    ) {
      const actual = source.slice(span.start, span.end);
      if (quote && actual !== quote) throw new Error("source quote differs from span");
      b.source_quote = actual;
    } else if (
      b.source_span !== undefined ||
      typeof quote !== "string" ||
      !quote ||
      source.split(quote).length !== 2
    )
      throw new Error("prompt block requires an exact unique source_quote or source_span");
    const contentSpan = obj(b.content_span);
    if (b.content_span !== undefined) {
      const { start, end } = contentSpan;
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        Number(start) < 0 ||
        Number(end) <= Number(start) ||
        Number(end) > source.length
      )
        throw new Error("invalid prompt content_span");
      const content = source.slice(Number(start), Number(end));
      if (b.content !== undefined && b.content !== content)
        throw new Error("content differs from content_span");
      b.content = content;
    }
    if (
      ["FIXED_WORDING", "INLINE_FIXED_REPLY"].includes(String(b.kind)) &&
      (!b.content || !String(b.source_quote).includes(String(b.content)))
    )
      throw new Error("fixed wording must match the source quote");
    if (!strings(b.mapped_to).length && !dropped(b))
      throw new Error("prompt block needs mapped_to");
  }
}
export function nodeFragment(required: Coverage, sourceId: string, decision: Row) {
  if (String(decision.source_id) !== sourceId)
    throw new Error("decision.source_id differs from requested source");
  const mapping = obj(decision.sop_mapping);
  if (!Array.isArray(mapping.blocks) || !Array.isArray(mapping.relations))
    throw new Error("source decision requires sop_mapping.blocks and relations");
  const coverage = emptyCoverage(),
    catalog = new Map<string, Row>();
  for (const [key, records] of Object.entries(required))
    for (const r of records.filter((r) => r.agent_id === sourceId))
      catalog.set(key + "/" + r[idFields[key]], r);
  for (const raw of rows(decision.decisions))
    for (const ref of strings(raw.refs)) {
      const evidence = catalog.get(ref);
      if (!evidence) throw new Error("unknown or duplicate source coverage ref: " + ref);
      catalog.delete(ref);
      const key = ref.split("/")[0],
        r = { ...raw, ...evidence };
      delete r.refs;
      checkedDecision(r);
      if (key === "prompt_reviews") {
        r.source_prompt_sha256 ??= evidence.prompt_sha256;
        promptDecision(r, required, {
          blocks: rows(mapping.blocks),
          relations: rows(mapping.relations),
        });
      }
      coverage[key].push(r);
    }
  if (catalog.size) throw new Error("missing source coverage: " + [...catalog.keys()].join(", "));
  const delta = obj(decision.flow_skeleton_delta);
  if (
    decision.flow_skeleton_delta !== undefined &&
    (decision.flow_skeleton_delta !== delta || Object.values(delta).some((v) => !Array.isArray(v)))
  )
    throw new Error("flow_skeleton_delta must be an object of arrays");
  for (const key of ["old_semantics", "prompt_cleanup", "merge_groups", "open_questions"])
    if (decision[key] !== undefined && !Array.isArray(decision[key]))
      throw new Error(key + " must be an array");
  return {
    old_semantics: (decision.old_semantics ?? []) as unknown[],
    prompt_cleanup: (decision.prompt_cleanup ?? []) as unknown[],
    flow_skeleton_delta: delta as Record<string, unknown[]>,
    sop_mapping: { blocks: rows(mapping.blocks), relations: rows(mapping.relations) },
    coverage,
    open_questions: rows(decision.open_questions),
    node_decision: decision.node_decision
      ? [{ ...obj(decision.node_decision), old_id: sourceId }]
      : [],
    merge_groups: rows(decision.merge_groups),
  };
}
export function mergePlans(
  base: Plan,
  fragments: { id: string; plan: Plan }[],
  complete: boolean,
): Plan {
  const merged: Plan = {
    ...base,
    sop_mapping: { blocks: [], relations: [] },
    coverage: emptyCoverage(),
    open_questions: [],
    node_decision: [],
    merge_groups: [],
  };
  const skeletonDelta: Record<string, unknown[]> = {};
  merged.old_semantics = [...(base.old_semantics ?? [])];
  merged.prompt_cleanup = [...(base.prompt_cleanup ?? [])];
  const blocks = new Map<string, Row>();
  for (const { id, plan } of fragments) {
    merged.old_semantics.push(...(plan.old_semantics ?? []));
    merged.prompt_cleanup.push(...(plan.prompt_cleanup ?? []));
    for (const [key, edits] of Object.entries(plan.flow_skeleton_delta ?? {}))
      (skeletonDelta[key] ??= []).push(...edits);
    for (const b of plan.sop_mapping.blocks) {
      if (!b.id) throw new Error("missing SOP block id");
      const key = String(b.id),
        old = blocks.get(key),
        { source_batch_ids: _, ...body } = b;
      if (old) {
        const { source_batch_ids: __, ...prior } = old;
        if (fingerprint(prior) !== fingerprint(body))
          throw new Error("conflicting SOP block " + key);
        old.source_batch_ids = [...new Set([...strings(old.source_batch_ids), id])];
      } else blocks.set(key, { ...body, source_batch_ids: [id] });
    }
    for (const r of plan.sop_mapping.relations)
      if (Boolean(r.to) === Boolean(r.to_source_id))
        throw new Error("relation needs exactly one of to or to_source_id");
    merged.sop_mapping.relations.push(...plan.sop_mapping.relations.map((r) => ({ ...r })));
    for (const [key, records] of Object.entries(plan.coverage))
      for (const r of records) {
        const prev = merged.coverage[key]?.find((v) => v[idFields[key]] === r[idFields[key]]);
        if (prev) {
          if (prev.decision !== r.decision)
            throw new Error("conflicting coverage: " + r[idFields[key]]);
          prev.mapped_to = [...new Set([...targets(prev), ...targets(r)])];
        } else merged.coverage[key].push(r);
      }
    merged.open_questions.push(...plan.open_questions);
    merged.node_decision!.push(...(plan.node_decision ?? []));
    merged.merge_groups!.push(...(plan.merge_groups ?? []));
  }
  merged.flow_skeleton_delta = skeletonDelta;
  const skeleton = { ...obj(base.flow_skeleton) };
  for (const [key, edits] of Object.entries(skeletonDelta)) {
    if (key in skeleton && !Array.isArray(skeleton[key]))
      throw new Error("flow_skeleton." + key + " is not an array");
    skeleton[key] = [
      ...new Map(
        [...((skeleton[key] as unknown[]) ?? []), ...edits].map((x) => [fingerprint(x), x]),
      ).values(),
    ];
  }
  merged.flow_skeleton = skeleton;
  merged.sop_mapping.blocks = [...blocks.values()];
  if (complete)
    for (const r of merged.sop_mapping.relations) {
      if (r.to_source_id) {
        const a = merged.coverage.agents.find((a) => String(a.old_id) === String(r.to_source_id));
        const dest =
          a?.entry_block_id ?? (a && targets(a).length === 1 ? targets(a)[0] : undefined);
        if (!dest)
          throw new Error("cross-batch relation needs entry_block_id for " + r.to_source_id);
        r.to = dest;
        delete r.to_source_id;
      }
      if (!blocks.has(String(r.from)) || !blocks.has(String(r.to)))
        throw new Error("unknown SOP relation endpoint " + r.from + " -> " + r.to);
    }
  merged.sop_mapping.relations = [
    ...new Map(merged.sop_mapping.relations.map((r) => [fingerprint(r), r])).values(),
  ];
  merged.open_questions = [
    ...new Map(
      merged.open_questions.map((q) => [q.id ?? q.question_id ?? fingerprint(q), q]),
    ).values(),
  ];
  return merged;
}
export function mappingDiagram(mapping: Mapping) {
  if (!mapping?.blocks?.length || !Array.isArray(mapping.relations))
    throw new Error("plan requires non-empty SOP blocks and relations");
  const ids = new Map<string, string>(),
    lines = ["flowchart LR"];
  const escape = (x: unknown) =>
    String(x ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replace(/[\r\n|<>]/g, " ");
  for (const b of mapping.blocks) {
    if (!b.id || ids.has(String(b.id))) throw new Error("missing or duplicate SOP block " + b.id);
    const id = "S" + ids.size;
    ids.set(String(b.id), id);
    const types = strings(b.selected_nodes ?? b.candidate_nodes).join(", ");
    lines.push(
      `  ${id}["${escape(b.responsibility ?? b.title ?? b.id)}${types ? " (" + escape(types) + ")" : ""}"]`,
    );
  }
  for (const r of mapping.relations) {
    if (!ids.has(String(r.from)) || !ids.has(String(r.to)))
      throw new Error("unknown SOP relation endpoint");
    lines.push(
      `  ${ids.get(String(r.from))} ${r.model_selectable ? "-.->" : "-->"}|"${escape(r.condition ?? r.label ?? "下一步")}"| ${ids.get(String(r.to))}`,
    );
  }
  return lines.join("\n") + "\n";
}
export function validateBatchCoverage(
  plan: Plan,
  requiredCoverage: Coverage,
  blockIds?: Set<string>,
  complete = false,
  evidence = requiredCoverage,
) {
  for (const [section, required] of Object.entries(requiredCoverage)) {
    const field = idFields[section],
      records = rows(plan.coverage?.[section]),
      remaining = new Map(required.map((r) => [r[field], r]));
    for (const r of records) {
      const origin = remaining.get(r[field]);
      if (!origin) throw new Error("unknown or duplicate " + section + "/" + r[field]);
      remaining.delete(r[field]);
      checkedDecision(r);
      if (complete && origin.source_risk && !(r.resolved && String(r.resolution ?? "").trim()))
        throw new Error("unresolved source routing risk: " + r[field]);
      if (complete && r.decision === "open_question" && (!r.resolved || !r.resolution))
        throw new Error("unresolved coverage " + r[field]);
      for (const target of targets(r))
        if (blockIds && !blockIds.has(target)) throw new Error("unknown coverage target " + target);
      if (section === "prompt_reviews")
        promptDecision({ ...r, ...origin }, evidence, plan.sop_mapping);
    }
    if (remaining.size)
      throw new Error("missing " + section + " coverage: " + [...remaining.keys()].join(","));
  }
}
export function validatePlan(plan: Plan, index: Index) {
  mappingDiagram(plan.sop_mapping);
  const blockIds = new Set(plan.sop_mapping.blocks.map((b) => String(b.id)));
  for (const b of plan.sop_mapping.blocks)
    if (!strings(b.selected_nodes).length) throw new Error("missing selected_nodes on " + b.id);
  if (plan.partial) throw new Error("global plan requires all batch plans");
  validateBatchCoverage(plan, index.coverage_required, blockIds, true);
  if (rows(plan.open_questions).some((q) => q.blocking !== false && !(q.resolved && q.resolution)))
    throw new Error("migration plan has unresolved blocking questions");
}
export const mappingVersion = (p: Plan) =>
  fingerprint({
    blocks: p.sop_mapping.blocks
      .map((b) => ({
        id: b.id,
        responsibility: b.responsibility ?? b.title ?? b.id,
        nodes: b.selected_nodes ?? b.candidate_nodes,
      }))
      .sort((a, b) => String(a.id).localeCompare(String(b.id))),
    relations: p.sop_mapping.relations.map((r) => [r.from, r.to, r.condition ?? r.label]).sort(),
    scope: p.review_scope,
  });

export function auditSource(plan: Plan, source: Row, index: Index) {
  const nodes = rows(source.nodes),
    byKey = new Map(nodes.map((n) => [String(n.key), n])),
    errors: string[] = [],
    warnings: string[] = [];
  if (!nodes.length || byKey.size !== nodes.length || nodes.some((n) => !n.key))
    errors.push("source requires nonempty unique node keys");
  if (!byKey.has(String(source.entry))) errors.push("missing source entry " + source.entry);
  for (const e of rows(source.edges)) {
    if (
      !byKey.has(String(e.from)) ||
      (!byKey.has(String(e.to)) && !["$finish", "$transfer"].includes(String(e.to)))
    )
      errors.push("unknown source edge endpoint " + e.from + " -> " + e.to);
  }
  const actual = new Map<string, string[]>();
  for (const b of plan.sop_mapping.blocks) {
    const declared = strings(b.source_nodes ?? b.rendered_to),
      id = String(b.id);
    const coverageKeys = Object.values(plan.coverage)
      .flat()
      .filter((r) => targets(r).length === 1 && targets(r)[0] === id)
      .flatMap((r) => strings(r.rendered_to));
    const keys = declared.length
      ? declared
      : coverageKeys.length
        ? coverageKeys
        : byKey.has(id)
          ? [id]
          : [];
    actual.set(id, keys);
    if (!keys.length) warnings.push("unmapped SOP block " + id);
    for (const k of declared)
      if (!byKey.has(k) && !["$transfer", "$finish"].includes(k))
        errors.push("missing declared source node " + k);
  }
  const implicit = new Map<string, Row>([
    ["$transfer", { key: "$transfer", type: "TRANSFER_TO_HUMAN" }],
    ["$finish", { key: "$finish", type: "FINISH" }],
  ]);
  const targetNodes = (r: Row) =>
    [
      ...new Set(
        strings(r.rendered_to).length
          ? strings(r.rendered_to)
          : targets(r).flatMap((k) => actual.get(k) ?? []),
      ),
    ]
      .map((k) => byKey.get(k) ?? implicit.get(k))
      .filter((n): n is Row => !!n);
  for (const records of Object.values(plan.coverage))
    for (const r of records)
      for (const k of strings(r.rendered_to))
        if (!byKey.has(k) && !["$transfer", "$finish"].includes(k))
          errors.push("missing rendered node " + k);
  const routes = new Map<string, Row[]>();
  for (const edge of rows(source.edges)) {
    const key = String(edge.from);
    if (!routes.has(key)) routes.set(key, []);
    routes.get(key)!.push(edge);
  }
  function canReach(starts: string[], ends: Set<string>) {
    const visited = new Set(starts);
    for (const key of visited) {
      if (ends.has(key)) return true;
      for (const e of routes.get(key) ?? []) visited.add(String(e.to));
    }
    return false;
  }
  for (const relation of plan.sop_mapping.relations) {
    const from = actual.get(String(relation.from)) ?? [],
      to = actual.get(String(relation.to)) ?? [];
    if (from.length && to.length && !canReach(from, new Set(to)))
      warnings.push("review unreachable SOP relation " + relation.from + " -> " + relation.to);
  }
  const expectedCategories = new Map<string, Set<string>>();
  const rewrittenNodes = new Set<string>();
  for (const c of index.coverage_required.classifiers) {
    const r = plan.coverage.classifiers.find((r) => r.contract_id === c.contract_id);
    if (!r || dropped(r)) continue;
    const expected = rows(c.categories);
    if (expected.length) {
      const mapped = targetNodes(r).filter((n) => String(n.type).toLowerCase() === "intent");
      if (!mapped.length) {
        warnings.push("review non-INTENT implementation of " + c.contract_id);
        continue;
      }
      const tagged = mapped.filter((n) => n.classifier_contract_id === c.contract_id);
      const selected = tagged.length ? tagged : mapped;
      const intents = selected.flatMap((n) => rows(n.intents));
      const findings = r.decision === "rewritten" && r.resolved && r.resolution ? warnings : errors;
      for (const n of selected) {
        const key = String(n.key);
        if (!expectedCategories.has(key)) expectedCategories.set(key, new Set());
        for (const cat of expected) expectedCategories.get(key)!.add(String(cat.id ?? cat.name));
        if (findings === warnings) rewrittenNodes.add(key);
      }
      for (const cat of expected) {
        const name = cat.name ?? cat.category ?? cat.label,
          id = cat.id ?? cat.categoryId ?? name;
        const intent = intents.find((it) => String(it.id ?? it.name) === String(id));
        if (
          selected.some(
            (n) =>
              !n.classifier_contract_id &&
              rows(n.intents).some(
                (it) =>
                  String(it.id ?? it.name) === String(id) &&
                  /[^\p{L}\p{N}_-]|__|^_|_$/u.test(String(it.name)),
              ),
          )
        )
          findings.push("set classifier_contract_id to preserve category name " + name);
        if (
          !intent ||
          String(intent.name) !== String(name) ||
          (cat.desc && cat.desc !== intent.desc) ||
          (cat.examples && fingerprint(cat.examples) !== fingerprint(intent.examples ?? []))
        )
          findings.push("classifier intent differs: " + id);
        for (const action of index.action_edges.filter(
          (a) =>
            a.from_agent === c.agent_id &&
            a.source === "classifier_plugin" &&
            [String(id), String(name)].includes(String(a.match_status)) &&
            obj(a.action).type === "SWITCH_AGENT",
        )) {
          const dst = plan.coverage.agents.find(
            (a) => String(a.old_id) === String(obj(action.action).value),
          );
          const branchEdges = selected.flatMap((n) =>
            (routes.get(String(n.key)) ?? []).filter((e) =>
              [String(id), String(name)].includes(
                String(e.source_handle ?? e.sourceHandle ?? e.handle ?? e.on),
              ),
            ),
          );
          const ends = new Set(dst ? targetNodes(dst).map((n) => String(n.key)) : []);
          if (
            dst &&
            !dropped(dst) &&
            branchEdges.some((e) => !ends.has(String(e.to))) &&
            branchEdges.some((e) => canReach([String(e.to)], ends))
          )
            warnings.push("review_classifier_route " + id);
          if (
            dst &&
            !dropped(dst) &&
            !canReach(
              branchEdges.map((e) => String(e.to)),
              ends,
            )
          )
            warnings.push("review_classifier_route " + id);
        }
      }
    }
  }
  for (const [key, expected] of expectedCategories) {
    const intents = rows(byKey.get(key)?.intents);
    if (intents.some((it) => !expected.has(String(it.id ?? it.name))))
      (rewrittenNodes.has(key) ? warnings : errors).push("classifier categories differ for " + key);
  }
  for (const n of nodes) {
    for (const prompt of [n.prompt, ...rows(n.next_steps).map((step) => step.prompt)]) {
      if (
        typeof prompt === "string" &&
        /\b(?:transfer_to_agent|finish_agent|call\s+[^\n]{1,80}?\s+agent)\b/i.test(prompt)
      )
        warnings.push("review_legacy_prompt_call on " + n.key);
    }
    if (/^(?:b|batch_?)\d{3,}(?:_|$)/i.test(String(n.title ?? n.key)))
      errors.push("use a business title on " + n.key);
    for (const step of rows(n.next_steps))
      if (
        !String(step.prompt ?? "").trim() ||
        /^(next|done|b\d+|step_?\d+)$/i.test(String(step.title))
      )
        warnings.push("review branch name and condition on " + n.key);
  }
  return {
    blocking: !!errors.length,
    errors,
    warnings,
    summary: {
      nodes: nodes.length,
      edges: rows(source.edges).length,
      errors: errors.length,
      warnings: warnings.length,
    },
    targetNodes,
  };
}
function matchesHandoff(node: Row, reply: Row, mapping: Row) {
  if (!["TRANSFER", "TRANSFER_TO_HUMAN"].includes(String(node.type).toUpperCase())) return false;
  if (reply.transfer_type === "VERIFY_TEMPLATE")
    throw new Error("verify handoff template using inspect --template-options-file");
  const mode = node.transfer_type ?? node.transferType ?? "NO_REPLY";
  if (mode !== reply.transfer_type) return false;
  if (mode === "NO_REPLY") return true;
  const id = node.template_id ?? node.templateId,
    saved = obj(mapping.handoff_template);
  return (
    Number(id) > 0 &&
    (reply.template_content
      ? String(saved.id) === String(id) &&
        saved.status === "ENABLED" &&
        (obj(saved.multiContent).AUTO ?? saved.content) === reply.template_content
      : String(id) === String(reply.template_id))
  );
}
export function validateRendering(plan: Plan, index: Index, source: Row) {
  validateBatchCoverage(
    plan,
    { prompt_reviews: index.coverage_required.prompt_reviews },
    undefined,
    false,
    index.coverage_required,
  );
  const { targetNodes } = auditSource(plan, source, index);
  for (const origin of index.action_edges) {
    const action = obj(origin.action),
      reply = obj(action.handoff_reply);
    if (!reply.transfer_type) continue;
    const record = plan.coverage.actions.find((r) => r.action_id === origin.action_id);
    if (!record) throw new Error("missing handoff decision: " + origin.action_id);
    if (
      !dropped(record) &&
      !targetNodes(record).some(
        (n) =>
          matchesHandoff(n, reply, record) &&
          (!action.reason || String(n.explain ?? "").trim() === String(action.reason).trim()),
      )
    )
      throw new Error("handoff reply differs: " + origin.action_id);
  }
  for (const r of rows(plan.coverage.prompt_reviews)) {
    for (const b of rows(r.discovered_blocks)) {
      if (dropped(b)) continue;
      const ns = targetNodes(b);
      if (!ns.length) throw new Error("missing prompt block target " + (b.block_id ?? b.kind));
      const matches = ns.some((n) => {
        const kind = String(n.type).toUpperCase(),
          prompt = String(n.prompt ?? "");
        const blocks = [...prompt.matchAll(/\{#LibraryBlock\s+([^{}]+?)\s*#\}/g)].map((m) =>
          Object.fromEntries(
            [...m[1].matchAll(/(\w+)=(?:"([^"]*)"|([^\s]+))/g)].map((v) => [v[1], v[2] ?? v[3]]),
          ),
        );
        switch (b.kind) {
          case "TEMPLATE_REPLY":
            return (
              (kind === "REPLY" &&
                b.target_type === "REPLY_TEMPLATE" &&
                String(n.reply_type).toUpperCase() === "TEMPLATE" &&
                String(n.template_id) === String(b.template_id)) ||
              (kind === "AGENT" &&
                b.target_type === "AGENT_LIBRARY_BLOCK" &&
                blocks.some(
                  (t) =>
                    t.type === "tool" &&
                    t.tool === "template_reply" &&
                    t.id === String(b.template_id),
                ))
            );
          case "TRANSFER_TO_HUMAN":
            return (
              ["TRANSFER", "TRANSFER_TO_HUMAN"].includes(kind) &&
              (!b.transfer_reason || n.explain === b.transfer_reason) &&
              (!b.handoff_reply || matchesHandoff(n, obj(b.handoff_reply), b))
            );
          case "BUSINESS_TOOL":
            return (
              (kind === "TOOL" &&
                b.target_type === "TOOL_NODE" &&
                Number(n.tool_id ?? n.plugin_id) === Number(b.tool_id)) ||
              (kind === "AGENT" &&
                b.target_type === "AGENT_LIBRARY_BLOCK" &&
                blocks.some(
                  (t) => t.type === "tool" && t.id === String(b.tool_id) && t.tool === b.tool_name,
                ))
            );
          case "FIXED_WORDING":
          case "INLINE_FIXED_REPLY": {
            const path = strings(b.render_path);
            let field: unknown = n;
            for (const k of path) field = obj(field)[k];
            return typeof field === "string" && !!b.content && field.includes(String(b.content));
          }
          case "WAIT_FOR_USER":
            return (
              (kind === "QUESTION" && b.target_type === "QUESTION_WAIT") ||
              (kind === "REPLY" &&
                b.target_type === "REPLY_WAIT" &&
                rows(source.edges).some((e) => e.from === n.key)) ||
              (kind === "AGENT" &&
                !!b.rendered_instruction &&
                prompt.includes(String(b.rendered_instruction)))
            );
          case "KNOWLEDGE_AI_REPLY":
            return (
              fingerprint(strings(n.kb_dirs).sort()) === fingerprint(strings(b.kb_dirs).sort()) &&
              ((kind === "RAG_REPLY" && b.target_type === "RAG_REPLY") ||
                (kind === "AGENT" &&
                  (b.target_type === "AGENT_LIBRARY_BLOCK"
                    ? blocks.some((t) => t.type === "tool" && t.id === "-3")
                    : b.target_type === "AGENT_KNOWLEDGE" &&
                      (n.enable_kb === true || strings(n.plugins).includes("-3")))))
            );
          default:
            return false;
        }
      });
      if (!matches) throw new Error("prompt action not rendered: " + (b.block_id ?? b.kind));
    }
  }
}
