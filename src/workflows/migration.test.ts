import { test, expect } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runAgentBuilder } from "./agent-builder.js";
import { compileChatflowSource } from "./chatflow-compiler.js";
import { nodeFragment, validatePlan, validateRendering } from "./migration-plan.js";
import { analyzeMulti } from "./migration-evidence.js";

test("resume source decisions, confirm LR mapping and build only validated fragments", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cx-migration-"));
  const put = async (name: string, obj: unknown) => {
    const path = join(dir, name);
    await writeFile(path, JSON.stringify(obj));
    return path;
  };
  const run = async (...args: string[]) =>
    JSON.parse(JSON.stringify(await runAgentBuilder(undefined, "migration", args)));
  try {
    const src = await put("input.json", {
      id: 42,
      name: "Claims",
      meta: {
        multiAgentGraph: {
          entryAgentId: "10",
          agents: [
            { id: "10", name: "Intake", prompt: "Ask for order details." },
            { id: "20", name: "Finish", prompt: "Confirm receipt." },
          ],
          agentEdges: [{ fromAgentId: "10", toAgentId: "20" }],
        },
      },
    });
    const { artifacts: a } = await run("inspect", "--input", src, "--out-dir", dir);
    const savedSeed = { entry: "10", notes: "keep the analyst's decisions" };
    await writeFile(a.flow_understanding_seed, JSON.stringify(savedSeed));
    await run("inspect", "--input", src, "--out-dir", dir);
    expect(JSON.parse(await readFile(a.flow_understanding_seed, "utf8"))).toEqual(savedSeed);
    const empty = await put("empty.json", {});
    await expect(
      run("validate-migration-plan", "--plan-file", empty, "--index-file", a.index_full),
    ).rejects.toThrow();
    const claim = [
      "prepare-batches",
      "--index-file",
      a.index_ai,
      "--chunks-file",
      a.chunks,
      "--progress-file",
      a.progress,
      "--out-dir",
      join(dir, "batches"),
      "--max-chunks",
      "1",
    ];
    const wave = await run(...claim);
    expect(wave.workers.length).toBe(2);
    expect((await run(...claim)).workers).toEqual(wave.workers);
    const ids = ["10", "20"],
      keys = ["intake", "finish_reply"];
    for (const [i, w] of wave.workers.entries()) {
      const args = ["node-plan", "--context-file", w.context_file, "--source-id", ids[i]],
        view = await run(...args);
      const d = {
        source_id: ids[i],
        sop_mapping: {
          blocks: [{ id: keys[i], responsibility: keys[i], selected_nodes: ["REPLY"] }],
          relations:
            i === 0 ? [{ from: keys[i], to_source_id: "20", condition: "details received" }] : [],
        },
        decisions: [
          {
            refs: view.refs,
            decision: "preserved",
            reason: "Retain customer behavior",
            mapped_to: [keys[i]],
            reviewed_full_prompt: true,
            discovered_blocks: [],
            control_semantics: [],
          },
        ],
      };
      expect((await run(...args, "--decision-file", await put(i + ".json", d))).status).toBe(
        "plan_written",
      );
      expect((await run(...args)).pending).toEqual([]);
    }
    const plan = join(dir, "plan.json");
    await run(
      "merge-batch-plans",
      "--base-plan-file",
      a.migration_plan_template,
      "--manifest-file",
      wave.manifest_file,
      "--progress-file",
      a.progress,
      "--out-file",
      plan,
    );
    const content = JSON.parse(await readFile(plan, "utf8"));
    content.review_scope = { name: "Claims", save: "draft" };
    await put("plan.json", content);
    const diagram = join(dir, "flow.mmd");
    const shown = await run("emit-mapping-mermaid", "--plan-file", plan, "--out-file", diagram);
    expect(await readFile(diagram, "utf8")).toContain("flowchart LR");
    expect(content.sop_mapping.relations[0].to).toBe("finish_reply");
    const missingReview = await put("missing-review.json", {
      ...content,
      coverage: { ...content.coverage, prompt_reviews: [] },
    });
    await expect(
      run(
        "validate-prompt-block-rendering",
        "--plan-file",
        missingReview,
        "--index-file",
        a.index_full,
        "--source-file",
        empty,
      ),
    ).rejects.toThrow("missing prompt_reviews");
    const validate = [
      "validate-migration-plan",
      "--plan-file",
      plan,
      "--index-file",
      a.index_full,
      "--require-confirmed-mapping",
    ];
    await expect(run(...validate)).rejects.toThrow();
    await put("mapping_review.json", {
      mapping_version: shown.mapping_version,
      user_turn: 2,
      user_reply: "确认",
    });
    expect((await run(...validate)).valid).toBe(true);
    // Use the analyzer's real progress location, not an inferred batch naming convention.
    await writeFile(join(dir, "progress.json"), await readFile(a.progress));
    const groups = await put("groups.json", { one: ["intake"], two: ["finish_reply"] });
    const ready = await run(
      "prepare-fragments",
      "--plan-file",
      plan,
      "--index-file",
      a.index_full,
      "--groups-file",
      groups,
      "--out-dir",
      join(dir, "implementation"),
    );
    const m = JSON.parse(await readFile(ready.manifest_file, "utf8"));
    for (const [i, w] of m.workers.entries()) {
      for (const path of [...w.input_files, ...w.required_docs]) await readFile(path);
      await writeFile(
        w.fragment_file,
        JSON.stringify({
          nodes: [{ type: "reply", key: keys[i], prompt: "Message" }],
          edges: i === 1 ? [{ from: keys[i], to: "$finish" }] : [],
        }),
      );
    }
    await writeFile(
      m.integration_file,
      JSON.stringify({ entry: "intake", edges: [{ from: "intake", to: "intake" }] }),
    );
    const build = ["build-fragments", "--manifest-file", ready.manifest_file, "--offline"];
    await writeFile(m.graph_file, "stale");
    await expect(run(...build)).rejects.toThrow(/merge-source.*intake/);
    expect(await readFile(m.graph_file, "utf8")).toBe("stale");
    await writeFile(
      m.integration_file,
      JSON.stringify({ entry: "intake", edges: [{ from: "intake", to: "finish_reply" }] }),
    );
    const receipt = await run(...build);
    expect(receipt.graph_file).toBe(m.graph_file);
    expect(receipt.validation_warnings.join(" ")).toContain("offline");
    expect(JSON.parse(await readFile(m.graph_file, "utf8")).nodes.length).toBe(4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("CODE output shortcuts, arrays and display chips bind the same generated ID", () => {
  const chip = encodeURIComponent(JSON.stringify(["CODE", "dedup", "count"]));
  const source = {
    entry: "dedup",
    nodes: [
      {
        key: "use",
        type: "agent",
        prompt: `Count {#LibraryBlock type=contextVariable selector=${chip} name="count" #}`,
        context_variables: [{ code: "dedup", field: "count" }, ["CODE", "dedup", "count"]],
      },
      {
        key: "dedup",
        type: "code",
        source_code: "return {'count': 1}",
        outputs: [{ field_name: "count", field_type: "Number" }],
      },
    ],
    edges: [
      { from: "dedup", to: "use" },
      { from: "use", to: "$finish" },
    ],
  };
  const graph = JSON.parse(JSON.stringify(compileChatflowSource(source))),
    producer = graph.nodes.find((n: { data: { category: string } }) => n.data.category === "CODE"),
    agent = graph.nodes.find((n: { data: { category: string } }) => n.data.category === "AGENT")
      .data.config.agentData;
  expect(agent.contextVariables).toEqual([["CODE", producer.id, "count"]]);
  expect(decodeURIComponent(agent.displayPrompt)).toContain(producer.id);
  source.nodes[0].context_variables = [{ code: "dedup", field: "missing" }];
  expect(() => compileChatflowSource(source)).toThrow(/unknown CODE output/);
});
test("classifiers, template and human handoff in one action group retain evidence and order", () => {
  const index = analyzeMulti(
    {
      meta: {
        multiAgentGraph: {
          agents: [
            {
              id: "a",
              prompt: "transfer_to_agent tool (template_id: -664)",
              meta: {
                classifierPlugin: {
                  id: 9,
                  meta: {
                    classifierConfig: { intents: [{ id: "r", name: "Refund" }] },
                    toolAfterExecuteActions: [
                      {
                        matchStatus: "r",
                        actions: [
                          { type: "TEMPLATE_REPLY", value: 10 },
                          { type: "TRANSFER_TO_HUMAN", reason: "Refund" },
                        ],
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    },
    new Set([10]),
  );
  expect(index.coverage_required.classifiers[0].categories).toMatchObject([
    { id: "r", name: "Refund" },
  ]);
  expect(index.action_edges.map((a) => a.sequence)).toEqual([0, 1]);
  expect(index.action_edges[1].action).toMatchObject({
    handoff_reply: { transfer_type: "TEMPLATE", template_id: 10 },
  });
});

test("inspect keeps adjacent numeric 64-bit source IDs and flags a dangling handoff", async () => {
  const dir = await mkdtemp(join(tmpdir(), "multi-long-id-"));
  try {
    const input = join(dir, "source.json");
    await writeFile(
      input,
      '{"entryAgentId":6889307551785503000,"agents":[{"id":6889307551785503000},{"id":6889307551785503001}],"agentEdges":[{"fromAgentId":6889307551785503000,"toAgentId":6889307551785503001},{"fromAgentId":887,"toAgentId":6889307551785503000}]}',
    );
    const receipt = JSON.parse(
      JSON.stringify(
        await runAgentBuilder(undefined, "migration", [
          "inspect",
          "--input",
          input,
          "--out-dir",
          dir,
        ]),
      ),
    );
    const index = JSON.parse(await readFile(receipt.artifacts.index_full, "utf8"));
    expect(index.topology.reachable_agent_ids).toEqual([
      "6889307551785503000",
      "6889307551785503001",
    ]);
    expect(index.risk_items).toMatchObject([{ kind: "missing_route_endpoint", from: "887" }]);
    expect(index.coverage_required.explicit_edges[1].agent_id).toBe("6889307551785503000");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("protected tool decisions survive a saved plan and require the declared render target", () => {
  const index = analyzeMulti({
    entryAgentId: "desk",
    agents: [{ id: "desk", prompt: "Use lookup tool.", usedPlugins: [{ id: 8, name: "lookup" }] }],
  });
  const required = index.coverage_required;
  const review = required.prompt_reviews[0];
  const ref = (review.protected_refs as { protected_ref_id: string }[])[0];
  const plan = nodeFragment(required, "desk", {
    source_id: "desk",
    sop_mapping: { blocks: [{ id: "lookup", selected_nodes: ["TOOL"] }], relations: [] },
    decisions: [
      {
        refs: [
          "agents/desk",
          "tools/" + required.tools[0].old_tool_key,
          "resources/" + required.resources[0].resource_id,
        ],
        decision: "preserved",
        mapped_to: ["lookup"],
        reason: "Route order lookup",
      },
      {
        refs: ["prompt_reviews/" + review.contract_id],
        decision: "preserved",
        reviewed_full_prompt: true,
        control_semantics: [],
        reason: "Keep lookup",
        mapped_to: ["lookup"],
        discovered_blocks: [
          {
            protected_ref_id: ref.protected_ref_id,
            mapped_to: ["lookup"],
            target_type: "TOOL_NODE",
          },
        ],
      },
    ],
  });
  const persisted = JSON.parse(JSON.stringify(plan));
  validatePlan(persisted, index);
  const source = {
    entry: "lookup",
    nodes: [{ key: "lookup", type: "tool", tool_id: 8 }],
    edges: [],
  };
  validateRendering(persisted, index, source);
  persisted.coverage.prompt_reviews[0].discovered_blocks[0].rendered_to = ["missing"];
  expect(() => validateRendering(persisted, index, source)).toThrow("missing prompt block target");
});
