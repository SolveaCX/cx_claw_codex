import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runResourceCommand, resourceHelp } from "./resources.js";
import {
  aggregate,
  intentsById,
  targets,
  type Row,
  type Snapshot,
} from "../workflows/insights/metrics.js";
import { decodeHTML } from "entities";
import { validateBatch } from "../workflows/insights/batch.js";
import { evidence, reasons } from "../workflows/insights/collect.js";
import type { SolveaClient } from "../solvea/client.js";
import type { Session } from "../types.js";

const oracle = JSON.parse(
  await readFile(new URL("./fixtures/insights-parity.json", import.meta.url), "utf8"),
);
const originalFetch = globalThis.fetch;
const log = console.log;
afterEach(() => {
  globalThis.fetch = originalFetch;
  console.log = log;
});
const flow = "TRANSFER_TO_HUMAN_BY_CHATFLOW";
test("registered insight actions collect, select, sample and deliver validated HTML", async () => {
  const dir = await mkdtemp(join(tmpdir(), "insights-test-"));
  const session = {
    tenant: {
      accountId: 5,
      environment: "staging",
      businessUrl: "https://fixture.example",
      businessToken: "fixture",
    },
  } as Session;
  const calls: { path: string; body: Row; query: URLSearchParams }[] = [];
  const counts = {
    totalTicketCount: 12,
    totalMessageCount: 60,
    aiReplyMessageCount: 2,
    aiIncomingResolvedTicketCount: 3,
    aiIncomingTicketCount: 6,
  };
  const graph = { agentId: 7, status: "PUBLISHED", version: 2, graph: { nodes: [], edges: [] } };
  const tree = [
    {
      key: flow,
      children: [
        {
          key: "TRANSFER_NODE_TRIGGERED",
          children: [{ key: "出口", totalCount: 10, totalRate: 45 }],
        },
      ],
    },
  ];
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input)),
      path = url.pathname,
      body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ path, body, query: url.searchParams });
    let value;
    switch (path) {
      case "/api_v2/gpt/bots":
        value = [
          { projectId: 22, id: 222 },
          { projectId: 11, id: 111 },
        ];
        break;
      case "/api_v2/gpt/project/11/config":
        value = { touchPoints: [{ key: "EMAIL" }] };
        break;
      case "/api_v2/gpt/project/11/strategies":
        value = [];
        break;
      case "/api_v2/as_bot/chat-report/tickets":
      case "/api_v2/as_bot/chat-report/messages":
        value = [counts];
        break;
      case "/api_v2/as_bot/chat-report/intents":
        value = [{ ...counts, intentId: 2, intentName: "<intent>" }];
        break;
      case "/api_v2/as_bot/chat-report/agents":
        value = [{ ...counts, agentId: 7, agentName: "订单助手", handoffTicketCount: 10 }];
        break;
      case "/api_v2/gpt/ap/queryAgent":
        value = [{ id: 7, type: "CHAT_FLOW", description: "订单" }];
        break;
      case "/api_v2/as_bot/statement/transcript/reason2":
        value = tree;
        break;
      case "/api_v2/gpt/chatflow/queryGraph/version":
        value = [graph, { ...graph, version: 9, status: "DRAFT" }];
        break;
      case "/api_v2/gpt/chatflow/queryGraph":
        value = graph;
        break;
      case "/api_v2/gpt/project/11/transcripts/filter":
        value = { list: [{ chatId: "s" + body.pageIndex }] };
        break;
      case "/api_v2/gpt/project/11/transcript/s1":
      case "/api_v2/gpt/project/11/transcript/s2":
        value = {
          chatId: path.slice(-2),
          messages: [
            {
              messageRole: "assistant",
              content: "A",
              context: {
                ext: { invoke_agent_id: 7, chatflow_run_info: [{ event: "target-run" }] },
              },
            },
            {
              messageRole: "assistant",
              content: "B",
              context: {
                ext: { invoke_agent_id: 8, chatflow_run_info: [{ event: "foreign-run" }] },
              },
            },
            { messageRole: path.endsWith("2") ? "human" : "customer", content: "订单" },
          ],
        };
        break;
      default:
        throw new Error(path);
    }
    return Response.json({ data: value });
  }) as typeof fetch;
  let output: Row = {};
  console.log = (v) => {
    output = JSON.parse(v);
  };
  const run = (action: string, ...args: string[]) =>
    runResourceCommand(session, "insights", action, ["--dir", dir, ...args]);
  try {
    expect(resourceHelp("insights", "snapshot")).toContain("--end-exclusive");
    await run(
      "snapshot",
      "--project-id",
      "11",
      "--start-date",
      "2026-11-30",
      "--end-exclusive",
      "2026-12-07",
    );
    expect(calls.find((c) => c.path.endsWith("/messages"))?.body).toEqual({
      startDate: "2026-11-30",
      endDate: "2026-12-06",
    });
    expect(calls.find((c) => c.path.endsWith("/strategies"))?.query.get("v4")).toBe("true");
    await run("targets", "--intent-id", "2");
    expect(Object.keys(output)).toEqual(["intents"]);
    expect(Object.keys(output.intents)).toEqual(["2"]);
    await run("targets");
    expect(output.reasonAgents).toBeUndefined();
    await writeFile(join(dir, "categories.json"), JSON.stringify({ "7": "订单问题" }));
    await run("targets");
    expect(output.reasonAgents.map((a: Row) => a.id)).toEqual(["7"]);
    expect(output.reasonAgents.map((a: Row) => a.id)).toEqual(oracle.reasonAgents);
    for (const dim of ["intents", "channels"]) {
      for (const [id, row] of Object.entries(oracle.targets[dim]))
        expect(output[dim][id]).toMatchObject(row as Row);
    }
    for (const action of ["schema", "agents", "routes"]) await run(action);
    await run("targets");
    const findings: Row[] = output.strategy.map((t: Row) => ({
      id: t.key,
      section: t.section,
      ...(t.key.startsWith("intent:") ? { intentId: t.metric.id } : { channel: t.metric.id }),
      reason: "无适用策略",
      suggestion: "补充订单策略",
      evidenceIds: t.evidence,
    }));
    expect(findings.map((f) => f.id)).toEqual(["intent:2", "channel:EMAIL"]);
    await Promise.all([run("evidence", "--agent-id", "7"), run("evidence", "--agent-id", "7")]);
    expect(calls.filter((c) => c.path.endsWith("/reason2"))).toHaveLength(1);
    expect(calls.find((c) => c.path.endsWith("/reason2"))?.body).toMatchObject({
      agentId: 7,
      projectId: 11,
      beginTimestamp: Date.parse("2026-11-30T00:00:00+08:00"),
      endTimestamp: Date.parse("2026-12-07T00:00:00+08:00") - 1,
    });
    expect(calls.find((c) => c.path.endsWith("/queryGraph"))?.body.version).toBe(2);
    const pages = calls.filter((c) => c.path.endsWith("/transcripts/filter")).length;
    await run("evidence", "--agent-id", "7");
    expect(calls.filter((c) => c.path.endsWith("/transcripts/filter"))).toHaveLength(pages);
    const e = JSON.parse(await readFile(output.file, "utf8"));
    expect(JSON.stringify(e)).not.toContain("foreign-run");
    expect(JSON.stringify(e)).toContain("target-run");
    expect(e.reasons[0].samples[0].chatId).toBe("s2");
    const out = join(dir, "report.html"),
      diagnosis = {
        findings: [
          ...findings,
          {
            id: "rep",
            section: "LOW_REPLY_AGENT",
            reason: "转人工",
            agentId: "7",
            evidenceIds: ["agent:7"],
            handoffAnalysis: [] as Row[],
          },
        ],
        limitations: [],
        improvements: [
          {
            priority: "P0",
            kind: "HANDLE_HANDOFF_REASON",
            findingIds: ["rep"],
            opportunityId: "agent:7",
            action: "完善订单查询",
            evidenceIds: ["agent:7"],
          },
          {
            priority: "P1",
            kind: "CONFIGURE_STRATEGY",
            findingIds: findings.map((f) => f.id),
            opportunityId: "intent:2",
            action: "补充订单策略",
            evidenceIds: ["intent:2"],
          },
        ],
      };
    const write = () => writeFile(join(dir, "diagnosis.json"), JSON.stringify(diagnosis));
    await write();
    await expect(run("render", "--output", out)).rejects.toThrow("Missing reason");
    diagnosis.findings.at(-1)!.handoffAnalysis.push({
      category: flow,
      reasonKey: "出口",
      analysis: "人工核对订单",
      suggestion: "完善订单查询",
      graphAnalysis: "当前发布图未找到对应出口",
    });
    await write();
    await run("render", "--output", out);
    const html = await readFile(out, "utf8");
    expect(html.indexOf(">P0</td>")).toBeLessThan(html.indexOf(">P1</td>"));
    for (const value of [
      "25.00%",
      "与意图范围可能重叠，不另计",
      "&lt;intent&gt;",
      "36.67",
      "当前发布图未找到对应出口",
      "s2",
    ])
      expect(html).toContain(value);
    const tables = [...html.matchAll(/<table>([\s\S]*?)<\/table>/g)].map(([, table]) =>
      [...table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map(([, row]) =>
        [...row.matchAll(/<t[hd](?:\s[^>]*)?>([\s\S]*?)<\/t[hd]>/g)].map(([, cell]) =>
          decodeHTML(cell).trim(),
        ),
      ),
    );
    expect(tables).toEqual(oracle.tables);
    await run("export");
    expect(output.reportHtml).toBe(html);
    expect(output.diagnosis).toEqual(oracle.diagnosis);
    await writeFile(join(dir, "request.json"), JSON.stringify({ tenantId: "wrong-tenant" }));
    await expect(run("export")).rejects.toThrow("differs from snapshot");
    await rm(join(dir, "request.json"));
    expect(output.diagnosis.findings.at(-1).handoffAnalysis[0]).toMatchObject({
      share: 45,
      count: 10,
      sampleChatIds: ["s2"],
    });
    await run("reasons", "--agent-id", "7");
    expect(output[0].sampleStatus).toBe("complete");
    await writeFile(
      join(dir, "batch.json"),
      JSON.stringify({
        role: "insights-classification",
        agentIds: ["7"],
        items: [{ agentId: "7", category: "订单问题" }],
        missing: [],
      }),
    );
    await run("validate-batch", "--data-file", join(dir, "batch.json"));
    expect(output.status).toBe("validated");
    const snap: Snapshot = JSON.parse(await readFile(join(dir, "snapshot.json"), "utf8"));
    snap.reports.intents[0].replies = 6;
    snap.routes = [{ id: "1", condition: null, action: { type: "TEMPLATE" } }];
    expect(targets(snap, { "7": "订单问题" }).strategy.map((t) => t.key)).toEqual([
      "channel:EMAIL",
    ]);
    snap.reports.agents.push({ ...snap.reports.agents[0], id: "10" });
    expect(targets(snap, { "7": "订单问题", "10": "订单问题" }).reasonAgents[0].id).toBe("10");
    const startCalls = calls.length;
    await runResourceCommand(session, "insights", "snapshot", [
      "--dir",
      join(dir, "local"),
      "--project-id",
      "11",
      "--dimension",
      "intents",
      "--start-date",
      "2026-11-30",
      "--end-exclusive",
      "2026-12-07",
    ]);
    expect(calls.slice(startCalls).map((c) => c.path)).not.toContain(
      "/api_v2/as_bot/chat-report/agents",
    );
    const localDir = join(dir, "local");
    await runResourceCommand(session, "insights", "targets", ["--dir", localDir]);
    expect(output.strategy.map((t: Row) => t.key)).toEqual(["intent:2"]);
    await expect(
      runResourceCommand(session, "insights", "render", ["--dir", localDir, "--output", out]),
    ).rejects.toThrow("all-dimension");
    await expect(
      run(
        "snapshot",
        "--project-id",
        "404",
        "--start-date",
        "2026-11-30",
        "--end-exclusive",
        "2026-12-07",
      ),
    ).rejects.toThrow("current tenant");
    diagnosis.improvements.pop();
    await write();
    await expect(run("render", "--output", out)).rejects.toThrow("Missing actions");
    session.tenant!.accountId = 6;
    await expect(run("render", "--output", out)).rejects.toThrow("current tenant");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("reason eligibility is based on counts after classification", () => {
  expect(
    reasons([
      {
        key: "RISK_CONTROL",
        children: [
          { key: "CUSTOM_INSPECTION", totalCount: 9 },
          { key: "A", totalCount: 7 },
          { key: "B", totalCount: 4 },
          { key: "LACK_OF_KNOWLEDGE", totalCount: 10 },
        ],
      },
    ]).map((r) => [r.key, r.count]),
  ).toEqual([
    ["系统质检", 11],
    ["知识缺失", 10],
  ]);
});

test("source counts aggregate numeric daily fields; channel queries distinguish absent fields from null", () => {
  const renamed = aggregate(
    [
      { intentId: 2, intentName: "旧名称", totalTicketCount: 2 },
      { intentId: 2, intentName: "新名称", totalTicketCount: 3 },
    ],
    "intents",
  );
  expect(renamed.map((m) => m.tickets)).toEqual([2, 3]);
  expect(intentsById(renamed)).toMatchObject([{ id: "2", name: "新名称", tickets: 5 }]);
  expect(aggregate([], "messages")).toEqual([]);
  expect(aggregate([{ totalMessageCount: 60 }], "messages")[0].replies).toBe(0);
  expect(
    aggregate([{ totalMessageCount: 60, aiReplyMessageCount: null }], "messages", true)[0].replies,
  ).toBe(0);
  expect(() => aggregate([{ totalMessageCount: 60 }], "messages", true)).toThrow(
    "aiReplyMessageCount",
  );
});

test("source parity: failed middle reason leaves other evidence usable and retries only itself", async () => {
  const dir = await mkdtemp(join(tmpdir(), "insights-recovery-"));
  const calls: string[] = [];
  let retry = false;
  const client = {
    async rawCall(method: string, path: string, body: Row) {
      if (path.endsWith("/queryAgent")) return [{ id: 7, type: "SINGLE_AGENT" }];
      if (path.endsWith("/reason2"))
        return [
          {
            key: flow,
            children: [
              {
                key: "TRANSFER_NODE_TRIGGERED",
                children: ["first", "middle", "last"].map((key) => ({
                  key,
                  totalCount: 10,
                  totalRate: 45,
                })),
              },
            ],
          },
        ];
      if (path.endsWith("/transcripts/filter")) {
        calls.push(body.name);
        return { list: body.name === "middle" && !retry ? [] : [{ chatId: body.name }] };
      }
      return {
        chatId: path.split("/").at(-1),
        messages: [{ messageRole: "human", content: "sample" }],
      };
    },
  } as unknown as SolveaClient;
  const snap = {
    projectId: 11,
    start: "2026-11-30",
    end: "2026-12-07",
    reports: { agents: [{ id: "7" }] },
  } as Snapshot;
  try {
    const first = await evidence(client, snap, "7", undefined, undefined, dir);
    expect(first.reasons.map((r) => r.sampleStatus)).toEqual(oracle.recovery.first);
    expect(first.reasons[1].sampleFailure).toMatchObject({ stage: "list-transcripts", page: 1 });
    retry = true;
    calls.length = 0;
    const second = await evidence(client, snap, "7", undefined, undefined, dir);
    expect(calls).toEqual(oracle.recovery.retry);
    expect(second.reasons.map((r) => r.sampleStatus)).toEqual(oracle.recovery.final);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("reason batches cover one agent and at most five assigned reasons", () => {
  const reasons = Array.from({ length: 5 }, (_, i) => ({ category: flow, reasonKey: String(i) }));
  const batch = {
    role: "insights-reasons",
    agentId: "7",
    reasons,
    result: {
      agentId: "7",
      items: [],
      missing: reasons.map((r) => ({
        target: flow + ":" + r.reasonKey,
        reason: "missing samples",
      })),
    },
  };
  expect(validateBatch(batch).missing).toHaveLength(5);
  expect(() => validateBatch({ ...batch, reasons: [...reasons, reasons[0]] })).toThrow();
  expect(() => validateBatch({ ...batch, result: { ...batch.result, agentId: "8" } })).toThrow(
    "agent",
  );
  expect(() => validateBatch({ ...batch, result: { ...batch.result, missing: [] } })).toThrow(
    "coverage",
  );
});
