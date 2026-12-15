import { mkdir, stat, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import lockfile from "proper-lockfile";
import { parseAgentJson } from "../solvea/input.js";
import { flag, option, options } from "../args.js";
import { ensureParent, readJson, stateRoot } from "./common.js";
import {
  analyzeMulti,
  emptyCoverage,
  fingerprint,
  idFields,
  obj,
  rows,
  strings,
  type Chunk,
  type Coverage,
  type Index,
  type Row,
} from "./migration-evidence.js";
import {
  auditSource,
  coverageFor,
  mappingDiagram,
  mappingVersion,
  mergePlans,
  nodeFragment,
  targetOptions,
  validateBatchCoverage,
  validatePlan,
  validateRendering,
  type Plan,
} from "./migration-plan.js";

type Batch = {
  id: string;
  chunk_ids: string[];
  status: string;
  outputs: { context: string; plan: string };
};
type Progress = {
  fingerprint: string;
  chunks: { id: string; status: string }[];
  batches: Batch[];
  active_batch_ids: string[];
};
type Context = { batch: Batch; source_ids: string[]; coverage_required: Coverage; agents: Row[] };
type Worker = {
  name: string;
  block_ids: string[];
  input_files: string[];
  required_docs: string[];
  fragment_file: string;
  unmatched_types?: string[];
  node_docs_dir?: string;
};
type Manifest = {
  workers: Worker[];
  integration_file: string;
  source_file: string;
  graph_file: string;
  plan_file: string;
  index_file: string;
};
export type BuilderStep = (
  operation: "merge-source" | "compile",
  args: string[],
) => Promise<unknown>;
const required = (args: string[], key: string) => option(args, key, true)!;
const file = (args: string[], key: string) => resolve(required(args, key));
async function save(path: string, value: unknown, text = false) {
  await ensureParent(path);
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, text ? String(value) : JSON.stringify(value, null, 2) + "\n", "utf8");
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}
async function existing<T>(p: string) {
  try {
    return await readJson<T>(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}
async function locked<T>(p: string, fn: () => Promise<T>) {
  await ensureParent(p);
  const release = await lockfile.lock(p, {
    realpath: false,
    retries: { retries: 50, minTimeout: 30, maxTimeout: 300 },
  });
  try {
    return await fn();
  } finally {
    await release();
  }
}
function budget(args: string[], key: string, defaultValue: number) {
  const n = Number(option(args, key) ?? defaultValue);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("invalid " + key);
  return n;
}
const slug = (s: unknown) =>
  String(s ?? "")
    .replace(/[^\p{L}\p{N}_-]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase()
    .slice(0, 80) || "multi_agent";
function checkIndex(i: Index) {
  if (
    !i.graph?.entry_agent_id ||
    !Array.isArray(i.agents) ||
    !i.agents.length ||
    !i.coverage_required
  )
    throw new Error("expected migration index produced by inspect");
  return i;
}
function decisionFile(context: Context, id: string) {
  return context.batch.outputs.plan + ".nodes/" + fingerprint(id) + ".json";
}
function emptyPlan(): Plan {
  return {
    coverage: emptyCoverage(),
    sop_mapping: { blocks: [], relations: [] },
    open_questions: [],
    merge_groups: [],
    node_decision: [],
  };
}
function contextFor(i: Index, chunks: Chunk[], b: Batch) {
  const ids = new Set(
    b.chunk_ids.flatMap((k) => {
      const c = chunks.find((c) => c.id === k);
      if (!c) throw new Error("unknown chunk " + k);
      return c.agent_ids;
    }),
  );
  return {
    batch: b,
    source: i.source,
    source_ids: [...ids],
    agents: i.agents
      .filter((a) => ids.has(String(a.id)))
      .map((a) => {
        const { displayPrompt, displayData, positions, viewport, prompt, usedPlugins, ...config } =
          obj(a.raw_trimmed);
        const tool_references = [
          ...new Set(
            [...String(displayPrompt ?? "").matchAll(/\{\{([^{}]+)\}\}/g)].map((m) => m[1].trim()),
          ),
        ];
        return { id: a.id, name: a.name, config, tool_references };
      }),
    tools: i.tools.filter((t) => ids.has(String(t.agent_id))),
    action_edges: i.action_edges.filter((e) => ids.has(String(e.from_agent))),
    explicit_edges: i.explicit_edges.filter(
      (e) => ids.has(String(e.from)) || ids.has(String(e.to)),
    ),
    coverage_required: coverageFor(i, ids),
  };
}
// Keep a deterministic routing cycle together. Model-selectable transfers stay in the evidence.
function components(chunks: Chunk[]) {
  const byId = new Map(chunks.flatMap((c) => c.agent_ids.map((id) => [id, c] as const))),
    stack: Chunk[] = [],
    onStack = new Set<Chunk>(),
    order = new Map<Chunk, number>(),
    low = new Map<Chunk, number>(),
    groups: Chunk[][] = [];
  function visit(c: Chunk) {
    const n = order.size;
    order.set(c, n);
    low.set(c, n);
    stack.push(c);
    onStack.add(c);
    for (const id of c.targets) {
      const other = byId.get(id);
      if (!other) continue;
      if (!order.has(other)) {
        visit(other);
        low.set(c, Math.min(low.get(c)!, low.get(other)!));
      } else if (onStack.has(other)) low.set(c, Math.min(low.get(c)!, order.get(other)!));
    }
    if (low.get(c) === n) {
      const group: Chunk[] = [];
      let item: Chunk;
      do {
        item = stack.pop()!;
        onStack.delete(item);
        group.push(item);
      } while (item !== c);
      groups.push(group.reverse());
    }
  }
  for (const c of chunks) if (!order.has(c)) visit(c);
  return groups.sort((a, b) => order.get(a[0])! - order.get(b[0])!);
}
async function inspect(args: string[]) {
  const raw = parseAgentJson(await readFile(file(args, "--input"), "utf8"));
  const availability = option(args, "--template-options-file")
    ? await readJson<unknown>(file(args, "--template-options-file"))
    : undefined;
  if (
    availability !== undefined &&
    (!Array.isArray(availability) ||
      availability.some(
        (t) => !/^[-]?\d+$/.test(String(t?.id)) || !["ENABLED", "DISABLED"].includes(t?.status),
      ))
  )
    throw new Error("--template-options-file requires template id and status");
  const enabled =
    availability === undefined
      ? undefined
      : new Set(
          rows(availability)
            .filter((t) => t.status === "ENABLED")
            .map((t) => Number(t.id)),
        );
  const index = analyzeMulti(raw, enabled);
  const dir = join(
    option(args, "--out-dir") ? file(args, "--out-dir") : stateRoot("agent-builder"),
    "migrate_" + slug(index.source.id) + "_" + slug(index.source.name),
  );
  const artifacts = {
    dir,
    index_full: join(dir, "index.full.json"),
    index_ai: join(dir, "index.ai.json"),
    overview: join(dir, "overview.mmd"),
    chunks: join(dir, "chunks.json"),
    migration_plan_template: join(dir, "migration_plan.template.json"),
    coverage_template: join(dir, "coverage.template.json"),
    progress: join(dir, "progress.json"),
    flow_understanding_seed: join(dir, "flow_understanding.seed.json"),
  };
  await locked(artifacts.progress, async () => {
    const hash = fingerprint({ raw, availability }),
      old = await existing<Progress>(artifacts.progress);
    if (old && old.fingerprint !== hash)
      throw new Error("source changed; choose a fresh task directory");
    const plan = emptyPlan();
    plan.coverage = Object.fromEntries(
      Object.entries(index.coverage_required).map(([k, records]) => [
        k,
        records.map((r) => ({ ...r, decision: "pending", mapped_to: [] })),
      ]),
    );
    plan.flow_skeleton = { entry: index.graph.entry_agent_id };
    if (!old || (await existing(artifacts.flow_understanding_seed)) === undefined)
      await save(artifacts.flow_understanding_seed, plan.flow_skeleton);
    await save(artifacts.index_full, index);
    // Context emission needs the complete prompt; keep bulky raw records in index.full.
    await save(artifacts.index_ai, {
      source: index.source,
      graph: index.graph,
      topology: index.topology,
      risk_items: index.risk_items,
      classifiers: index.coverage_required.classifiers,
      agents: index.agents.map(({ id, name }) => ({ id, name })),
      chunks: index.chunks,
      tools: index.tools.map(({ tool_key, agent_id, name }) => ({ tool_key, agent_id, name })),
      full_index_file: artifacts.index_full,
    });
    if (!old || (await existing(artifacts.coverage_template)) === undefined)
      await save(artifacts.coverage_template, plan.coverage);
    if (!old || (await existing(artifacts.migration_plan_template)) === undefined)
      await save(artifacts.migration_plan_template, plan);
    await save(artifacts.chunks, { chunks: index.chunks });
    const relations = [
      ...index.explicit_edges.map((e) => ({
        from: e.from,
        to: e.to,
        condition: "可选交接",
        model_selectable: true,
      })),
      ...index.action_edges
        .filter((e) => ["SWITCH_AGENT", "SWITCH_TO_AGENT"].includes(String(obj(e.action).type)))
        .map((e) => ({
          from: e.from_agent,
          to: String(obj(e.action).value),
          condition: e.match_status ?? "默认",
        })),
    ];
    const ids = new Set(index.agents.map((a) => a.id));
    await save(
      artifacts.overview,
      mappingDiagram({
        blocks: index.agents.map((a) => ({ id: a.id, responsibility: a.name })),
        relations: relations.filter((r) => ids.has(r.from) && ids.has(r.to)),
      }),
      true,
    );
    if (!old)
      await save(artifacts.progress, {
        fingerprint: hash,
        chunks: index.chunks.map((c) => ({ id: c.id, status: "pending" })),
        batches: [],
        active_batch_ids: [],
      });
  });
  return {
    source: index.source,
    agents: index.agents.length,
    tools: index.tools.length,
    action_edges: index.action_edges.length,
    chunks: index.chunks.length,
    artifacts,
  };
}
async function loadIndex(args: string[]) {
  const i = await readJson<Index & { full_index_file?: string }>(file(args, "--index-file"));
  return checkIndex(i.full_index_file ? await readJson<Index>(i.full_index_file) : i);
}
async function prepare(args: string[], op: string) {
  const i = await loadIndex(args),
    chunks = (await readJson<{ chunks: Chunk[] }>(file(args, "--chunks-file"))).chunks;
  if (op === "emit-chunk-context") {
    const id = required(args, "--chunk-id"),
      out = file(args, "--out-file");
    await save(
      out,
      contextFor(i, chunks, {
        id,
        chunk_ids: [id],
        status: "pending",
        outputs: { context: out, plan: "" },
      }),
    );
    return { context_file: out };
  }
  const p = file(args, "--progress-file");
  return locked(p, async () => {
    const progress = await readJson<Progress>(p);
    if (op === "emit-batch-context") {
      const b = progress.batches.find((b) => b.id === required(args, "--batch-id"));
      if (!b) throw new Error("unknown batch");
      const out = file(args, "--out-file");
      await save(out, contextFor(i, chunks, b));
      return { context_file: out };
    }
    const single = op === "prepare-batch",
      dir = single ? dirname(file(args, "--out-file")) : file(args, "--out-dir");
    const active = progress.batches.filter((b) => ["in_progress", "failed"].includes(b.status));
    for (const b of active) b.status = "in_progress";
    const pending = new Set(progress.chunks.filter((c) => c.status === "pending").map((c) => c.id));
    if (!active.length) {
      const groups = components(chunks.filter((c) => pending.has(c.id)));
      const maxChunks = budget(args, "--max-chunks", 4),
        maxActions = budget(args, "--max-action-edges", 12),
        maxChars = budget(args, "--max-evidence-chars", 20000);
      const parallel = single ? 1 : Math.min(5, budget(args, "--parallelism", 5));
      for (let n = 0; groups.length && n < parallel; n++) {
        let count = 0,
          chars = 0;
        const claimed: Chunk[] = [];
        while (groups.length) {
          const g = groups[0],
            a = g.reduce((s, c) => s + c.action_count, 0),
            e = g.reduce((s, c) => s + c.evidence_chars, 0);
          if (
            claimed.length &&
            (claimed.length + g.length > maxChunks ||
              count + a > maxActions ||
              chars + e > maxChars)
          )
            break;
          groups.shift();
          claimed.push(...g);
          count += a;
          chars += e;
        }
        const id = "batch_" + String(progress.batches.length + 1).padStart(3, "0");
        const b = {
          id,
          chunk_ids: claimed.map((c) => c.id),
          status: "in_progress",
          outputs: {
            context: single ? file(args, "--out-file") : join(dir, id + ".context.json"),
            plan: join(dir, id + ".plan.json"),
          },
        };
        progress.batches.push(b);
        active.push(b);
        for (const c of progress.chunks) if (b.chunk_ids.includes(c.id)) c.status = "in_progress";
      }
    }
    const workers = [];
    for (const b of active) {
      await save(b.outputs.context, contextFor(i, chunks, b));
      workers.push({
        batch_id: b.id,
        chunk_ids: b.chunk_ids,
        context_file: b.outputs.context,
        plan_file: b.outputs.plan,
      });
    }
    progress.active_batch_ids = active.map((b) => b.id);
    const manifest_file = resolve(
      option(args, "--manifest-file") ?? join(dir, "worker_manifest.json"),
    );
    await save(manifest_file, { batches: workers, progress_file: p });
    await save(p, progress);
    return { status: workers.length ? "prepared" : "no_pending_chunks", manifest_file, workers };
  });
}
async function nodePlan(args: string[]) {
  const ctx = await readJson<Context>(file(args, "--context-file")),
    id = option(args, "--source-id"),
    out = ctx.batch.outputs.plan;
  if (id && !ctx.source_ids.includes(id)) throw new Error("source not in batch: " + id);
  const { batch, ...evidence } = ctx;
  const signature = fingerprint({ batch_id: batch.id, chunk_ids: batch.chunk_ids, evidence });
  return locked(out, async () => {
    if (option(args, "--decision-file")) {
      if (!id) throw new Error("--source-id required with decision file");
      const d = await readJson<Row>(file(args, "--decision-file"));
      await save(decisionFile(ctx, id), {
        signature,
        plan: nodeFragment(ctx.coverage_required, id, d),
      });
    }
    const pending: string[] = [],
      submitted: string[] = [],
      plans: { id: string; plan: Plan }[] = [];
    for (const k of ctx.source_ids) {
      const item = await existing<{ signature: string; plan: Plan }>(decisionFile(ctx, k));
      if (!item) pending.push(k);
      else {
        if (item.signature !== signature) throw new Error("stale decision: context changed");
        submitted.push(k);
        plans.push({ id: ctx.batch.id, plan: item.plan });
      }
    }
    if (!pending.length && (option(args, "--decision-file") || (await existing(out)) === undefined))
      await save(out, { ...mergePlans(emptyPlan(), plans, false), partial: true });
    return {
      batch_id: ctx.batch.id,
      pending,
      submitted,
      status: pending.length ? "in_progress" : "plan_written",
      ...(!pending.length ? { plan_file: out } : {}),
      ...(id
        ? {
            target_options: targetOptions,
            tool_bindings: ctx.coverage_required.tools
              .filter((t) => String(t.agent_id) === id)
              .map((t) => ({ tool_id: t.old_tool_id, tool_name: t.old_tool_name })),
            refs: Object.entries(ctx.coverage_required).flatMap(([k, rs]) =>
              rs.filter((r) => String(r.agent_id) === id).map((r) => k + "/" + r[idFields[k]]),
            ),
          }
        : {}),
    };
  });
}
async function merge(args: string[]) {
  const p = file(args, "--progress-file"),
    base = await readJson<Plan>(file(args, "--base-plan-file")),
    manifest = await readJson<{ batches: { batch_id: string; plan_file: string }[] }>(
      file(args, "--manifest-file"),
    );
  return locked(p, async () => {
    const progress = await readJson<Progress>(p);
    for (const worker of manifest.batches) {
      const b = progress.batches.find((b) => b.id === worker.batch_id);
      if (!b || b.outputs.plan !== worker.plan_file)
        throw new Error("manifest / progress mismatch for " + worker.batch_id);
      const context = await readJson<Context>(b.outputs.context);
      validateBatchCoverage(await readJson<Plan>(worker.plan_file), context.coverage_required);
      b.status = "completed";
      for (const c of progress.chunks) if (b.chunk_ids.includes(c.id)) c.status = "completed";
    }
    const plans = await Promise.all(
      progress.batches
        .filter((b) => b.status === "completed")
        .map(async (b) => ({ id: b.id, plan: await readJson<Plan>(b.outputs.plan) })),
    );
    const complete = progress.chunks.every((c) => c.status === "completed"),
      result = mergePlans(base, plans, complete);
    const ready =
      complete &&
      !result.open_questions.some((q) => q.blocking !== false && !(q.resolved && q.resolution));
    const out = file(args, "--out-file");
    await save(out, { ...result, partial: !complete });
    if (option(args, "--open-questions-file"))
      await save(file(args, "--open-questions-file"), result.open_questions);
    if (ready && option(args, "--mermaid-file"))
      await save(file(args, "--mermaid-file"), mappingDiagram(result.sop_mapping), true);
    progress.active_batch_ids = progress.batches
      .filter((b) => b.status === "in_progress")
      .map((b) => b.id);
    await save(p, progress);
    return { plan_file: out, mapping_ready: ready, completed_batches: plans.length };
  });
}
async function confirmed(plan: Plan, planFile: string) {
  const review = await readJson<Row>(join(dirname(planFile), "mapping_review.json"));
  if (
    !plan.review_scope ||
    !review.user_turn ||
    !String(review.user_reply ?? "").trim() ||
    review.mapping_version !== mappingVersion(plan)
  )
    throw new Error("missing or stale mapping confirmation for this plan and draft scope");
}
async function fragments(args: string[]) {
  const path = file(args, "--plan-file"),
    index = file(args, "--index-file"),
    task = file(args, "--out-dir"),
    plan = await readJson<Plan>(path),
    groups = await readJson<Row>(file(args, "--groups-file"));
  validatePlan(plan, await loadIndex(args));
  await confirmed(plan, path);
  const blocks = new Map(plan.sop_mapping.blocks.map((b) => [String(b.id), b])),
    assigned = new Set<string>(),
    workers: Worker[] = [];
  const progress = await existing<Progress>(join(dirname(path), "progress.json"));
  const refs = join(
    process.env.CXCLAW_PLUGIN_ROOT ?? fileURLToPath(new URL("../../", import.meta.url)),
    "skills/agent-builder/references",
  );
  const nodeDir = join(refs, "chatflow/nodes"),
    nodeFiles = await readdir(nodeDir);
  for (const [name, list] of Object.entries(groups)) {
    if (!/^[\p{L}\p{N}_-]+$/u.test(name) || !strings(list).length)
      throw new Error("invalid fragment " + name);
    const docs = new Set(
      [
        "multi-agent/migration/principles.md",
        "chatflow/workflow.md",
        "chatflow/graph-spec.md",
        "chatflow/node-selection.md",
      ].map((x) => join(refs, x)),
    );
    const inputs = new Set([path, ...options(args, "--shared-input").map((x) => resolve(x))]),
      unmatched = new Set<string>();
    for (const id of strings(list)) {
      const b = blocks.get(id);
      if (!b || assigned.has(id)) throw new Error("unknown/duplicate block " + id);
      assigned.add(id);
      for (const node of strings(b.selected_nodes)) {
        let f = node.toLowerCase().split("(")[0].replaceAll("_", "-");
        if (f === "transfer") f = "transfer-to-human";
        if (nodeFiles.includes(f + ".md")) docs.add(join(nodeDir, f + ".md"));
        else unmatched.add(node);
      }
      const batches = strings(b.source_batch_ids);
      if (!batches.length) inputs.add(index);
      for (const k of batches) {
        const batch = progress?.batches.find((b) => b.id === k);
        if (!batch) throw new Error("missing batch paths for " + k);
        inputs.add(batch.outputs.plan);
        inputs.add(batch.outputs.context);
      }
    }
    for (const input of [index, ...docs, ...inputs])
      if (!(await stat(input)).isFile()) throw new Error("expected input file: " + input);
    workers.push({
      name,
      block_ids: strings(list),
      required_docs: [...docs],
      input_files: [...inputs],
      fragment_file: join(task, "blocks", name + ".source.json"),
      ...(unmatched.size ? { node_docs_dir: nodeDir, unmatched_types: [...unmatched] } : {}),
    });
  }
  if (!workers.length || assigned.size !== blocks.size)
    throw new Error("all SOP blocks must have exactly one fragment");
  await mkdir(join(task, "blocks"), { recursive: true });
  const manifest: Manifest = {
    workers,
    integration_file: join(task, "blocks/integration.json"),
    source_file: task + "_source.json",
    graph_file: task + "_graph.json",
    plan_file: path,
    index_file: index,
  };
  const manifest_file = join(task, "fragment_manifest.json");
  await save(manifest_file, manifest);
  return { manifest_file, workers };
}
async function build(args: string[], builder: BuilderStep) {
  const manifestFile = file(args, "--manifest-file"),
    m = await readJson<Manifest>(manifestFile),
    audit_file = join(dirname(manifestFile), "source_audit.json");
  return locked(m.graph_file, async () => {
    let stage = "validate-migration-plan";
    const completed: Row = {};
    try {
      const plan = await readJson<Plan>(m.plan_file),
        i = checkIndex(await readJson<Index>(m.index_file));
      validatePlan(plan, i);
      await confirmed(plan, m.plan_file);
      stage = "merge-source";
      await builder("merge-source", [
        ...m.workers.flatMap((w) => ["--fragment-file", w.fragment_file]),
        "--integration-file",
        m.integration_file,
        "--out-file",
        m.source_file,
      ]);
      completed.source_file = m.source_file;
      stage = "audit-migration-source";
      const source = await readJson<Row>(m.source_file),
        { targetNodes: _, ...audit } = auditSource(plan, source, i);
      await save(audit_file, audit);
      completed.audit_file = audit_file;
      if (audit.blocking) throw new Error(audit.errors.join("\n"));
      stage = "validate-prompt-block-rendering";
      validateRendering(plan, i, source);
      stage = "compile";
      const result = obj(
        await builder("compile", [
          "--source-file",
          m.source_file,
          "--graph-file",
          m.graph_file,
          ...(flag(args, "--offline") ? ["--offline"] : []),
        ]),
      );
      return {
        status: "built",
        ...completed,
        audit_summary: audit.summary,
        graph_file: m.graph_file,
        validation_warnings: result.warnings,
      };
    } catch (err) {
      throw new Error(
        JSON.stringify({
          status: "failed",
          stage,
          error: String(err instanceof Error ? err.message : err),
          ...completed,
        }),
      );
    }
  });
}
export function migrationOperation(args: string[]) {
  return option(args, "--operation") ?? args[0];
}
export async function runMigration(args: string[], builder: BuilderStep) {
  const op = migrationOperation(args);
  switch (op) {
    case "inspect":
      return inspect(args);
    case "emit-chunk-context":
    case "prepare-batch":
    case "prepare-batches":
    case "emit-batch-context":
      return prepare(args, op);
    case "node-plan":
      return nodePlan(args);
    case "merge-batch-plans":
      return merge(args);
    case "prepare-fragments":
      return fragments(args);
    case "build-fragments":
      return build(args, builder);
    case "emit-mapping-mermaid": {
      const p = await readJson<Plan>(file(args, "--plan-file")),
        out = file(args, "--out-file");
      if (p.partial) throw new Error("global mapping requires all batch plans");
      await save(out, mappingDiagram(p.sop_mapping), true);
      return { out_file: out, mapping_version: mappingVersion(p) };
    }
    case "validate-migration-plan":
    case "coverage-report": {
      const path = file(args, "--plan-file"),
        p = await readJson<Plan>(path),
        i = await loadIndex(args);
      validatePlan(p, i);
      if (flag(args, "--require-confirmed-mapping")) await confirmed(p, path);
      return {
        valid: true,
        coverage: Object.fromEntries(Object.entries(p.coverage).map(([k, rs]) => [k, rs.length])),
      };
    }
    case "audit-migration-source":
    case "validate-prompt-block-rendering": {
      const plan = await readJson<Plan>(file(args, "--plan-file")),
        i = await loadIndex(args),
        s = await readJson<Row>(file(args, "--source-file"));
      if (op === "validate-prompt-block-rendering") {
        validateRendering(plan, i, s);
        return { valid: true };
      }
      const { targetNodes: _, ...audit } = auditSource(plan, s, i);
      if (option(args, "--out-file")) await save(file(args, "--out-file"), audit);
      if (audit.blocking) throw new Error(audit.errors.join("\n"));
      return audit;
    }
    case "emit-handoff":
    case "verify-handoff": {
      const paths = ["--plan-file", "--index-file", "--source-file"];
      const fingerprints = Object.fromEntries(
        await Promise.all(paths.map(async (k) => [k, fingerprint(await readJson(file(args, k)))])),
      );
      if (op === "emit-handoff") await save(file(args, "--out-file"), fingerprints);
      else if (
        fingerprint(await readJson(file(args, "--handoff-file"))) !== fingerprint(fingerprints)
      )
        throw new Error("STALE_MIGRATION_PLAN");
      return { valid: true, fingerprints };
    }
    case "update-progress":
    case "update-batch-progress": {
      const p = file(args, "--progress-file");
      return locked(p, async () => {
        const progress = await readJson<Progress>(p),
          batch = op === "update-batch-progress";
        const id = required(args, batch ? "--batch-id" : "--chunk-id"),
          status = required(args, "--status");
        if (!["pending", "in_progress", "completed", "failed"].includes(status))
          throw new Error("invalid status");
        const entry = (batch ? progress.batches : progress.chunks).find((c) => c.id === id);
        if (!entry) throw new Error("unknown progress id " + id);
        entry.status = status;
        if (batch && "chunk_ids" in entry)
          for (const c of progress.chunks)
            if ((entry as Batch).chunk_ids.includes(c.id)) c.status = status;
        progress.active_batch_ids = progress.batches
          .filter((b) => b.status === "in_progress")
          .map((b) => b.id);
        await save(p, progress);
        return { id, status };
      });
    }
    default:
      throw new Error("unknown migration operation: " + op);
  }
}
