import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { diagnosticView } from "./transcript.js";
import { save } from "./files.js";
import { SolveaClient } from "../../solvea/client.js";
import { emptyMetric, aggregate, type Row, type Snapshot } from "./metrics.js";

export function data(payload: any) {
  return payload && Object.hasOwn(payload, "data") ? payload.data : payload;
}
function rows(payload: unknown, label: string): Row[] {
  const list = data(payload);
  if (!Array.isArray(list) || list.some((r) => !r || typeof r !== "object"))
    throw new Error("Invalid " + label + " response");
  return list;
}
export async function project(client: SolveaClient, requested?: string | number) {
  const bots = rows(await client.projectInfo(), "projects");
  const projectId = Number(
    requested ?? process.env.SOLVEA_PROJECT_ID ?? bots[0]?.projectId ?? bots[0]?.project_id,
  );
  const selected = bots.filter((b) => Number(b.projectId ?? b.project_id) === projectId);
  if (!Number.isSafeInteger(projectId) || projectId <= 0 || !selected.length)
    throw new Error("Project is not available for current tenant: " + projectId);
  return projectId;
}
async function strategyRoutes(client: SolveaClient, base: string): Promise<Row[] | null> {
  try {
    const records = rows(
      await client.rawCall("GET", base + "/strategies", undefined, {
        v4: true,
        pageSize: 100,
        pageNum: 1,
      }),
      "strategies",
    );
    return records
      .filter((r) => r.status === "ENABLED" && r.trigger === "MESSAGE")
      .map((r) => {
        if (r.id == null || !r.action?.type) throw new Error("Invalid strategy");
        return {
          id: String(r.id),
          name: r.name,
          rank: r.rank,
          condition: r.condition,
          action: {
            type: r.action.type,
            agentId: r.action.agentId,
            templateId: r.action.templateId,
          },
        };
      });
  } catch {
    return null;
  }
}

export async function snapshot(
  client: SolveaClient,
  start: string,
  end: string,
  options: { channel?: string; projectId?: string; dimension?: string } = {},
): Promise<Snapshot> {
  const { channel, dimension = "all" } = options;
  if (
    dimension !== "all" &&
    dimension !== "agents" &&
    dimension !== "intents" &&
    dimension !== "channels"
  )
    throw new Error("Invalid --dimension");
  for (const day of [start, end])
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || new Date(day).toJSON()?.slice(0, 10) !== day)
      throw new Error("Invalid date " + day);
  if (end <= start) throw new Error("end-exclusive must follow start-date");
  const projectId = await project(client, options.projectId);
  const base = "/api_v2/gpt/project/" + projectId;
  const endDate = new Date(Date.parse(end) - 86400000).toISOString().slice(0, 10);
  async function query(
    name: "tickets" | "messages" | "agents" | "intents",
    touchPoint = channel,
    channelTotals = false,
  ) {
    const payload = await client.rawCall("POST", "/api_v2/as_bot/chat-report/" + name, {
      startDate: start,
      endDate,
      ...(touchPoint ? { touchPoint } : {}),
    });
    return aggregate(rows(payload, name), name, channelTotals);
  }
  const all = dimension === "all";
  const [tickets, messages, intents, agents] = await Promise.all([
    query("tickets"),
    query("messages"),
    all || dimension === "intents" ? query("intents") : [],
    all || dimension === "agents" ? query("agents") : [],
  ]);
  const channels = [];
  if (all || dimension === "channels") {
    const keys = channel
      ? [channel]
      : rows(data(await client.rawCall("GET", base + "/config"))?.touchPoints, "touchPoints").map(
          (r) => r.key,
        );
    for (const key of new Set(keys)) {
      if (typeof key !== "string" || !key)
        throw new Error("Invalid channel in project configuration");
      const [[t], [m]] = await Promise.all([
        query("tickets", key, true),
        query("messages", key, true),
      ]);
      channels.push({
        ...emptyMetric(key, key),
        tickets: t?.tickets ?? 0,
        resolved: t?.resolved ?? 0,
        messages: m?.messages ?? 0,
        replies: m?.replies ?? 0,
      });
    }
  }
  const routes = intents.length || channels.length ? await strategyRoutes(client, base) : null;
  let descriptions: Snapshot["descriptions"] = {};
  if (agents.some((a) => a.tickets > 0)) {
    try {
      const catalog = rows(
        await client.rawCall("POST", "/api_v2/gpt/ap/queryAgent", {
          projectId,
          needRelation: true,
          noMeta: true,
          category: "text",
        }),
        "agent catalog",
      );
      descriptions = Object.fromEntries(
        catalog
          .filter((r) => r?.id && r.description)
          .map((r) => [String(r.id), String(r.description)]),
      );
    } catch {
      descriptions = null;
    }
  }
  return {
    tenantId: client.tenantId,
    environment: client.environment,
    projectId,
    start,
    end,
    channel,
    routes,
    descriptions,
    dimension,
    reports: { tickets, messages, intents, agents, channels },
  };
}

const flow = "TRANSFER_TO_HUMAN_BY_CHATFLOW";
export type Reason = {
  category: string;
  key: string;
  count: number;
  share: number;
  script?: unknown;
  samples: Row[];
  sampleStatus: "pending" | "complete" | "failed" | "not_required";
  sampleFailure?: { stage: string; page?: number; chatId?: string; error: string };
};
export function reasons(tree: Row[]) {
  const result: Reason[] = [],
    knowledge: Row[] = [];
  function add(category: string, key: string, items: Row[]) {
    const count = items.reduce((s, i) => s + (i.totalCount ?? 0), 0);
    if (count < 10) return;
    const share = items.reduce((s, i) => s + (i.totalRate ?? 0), 0);
    let script;
    if (category === flow) {
      script = items[0].script ?? {
        bool: { must: [{ term: { "lastAgentToolReason.keyword": key } }] },
      };
      if (typeof script === "string") script = JSON.parse(script);
    }
    result.push({
      category,
      key,
      count,
      share: Number(share.toFixed(2)),
      script,
      samples: [],
      sampleStatus: category === flow ? "pending" : "not_required",
    });
  }
  for (const root of tree) {
    const category = String(root.key).toUpperCase().replaceAll(" ", "_"),
      children: Row[] = root.children ?? [];
    knowledge.push(
      ...(category === "LACK_OF_KNOWLEDGE"
        ? [root]
        : children.filter((r) => r.key === "LACK_OF_KNOWLEDGE")),
    );
    if (category === "RISK_CONTROL")
      for (const custom of [true, false])
        add(
          category,
          custom ? "自定义质检" : "系统质检",
          children.filter(
            (r) => r.key !== "LACK_OF_KNOWLEDGE" && (r.key === "CUSTOM_INSPECTION") === custom,
          ),
        );
    if (category === flow)
      for (const parent of children.filter((r) => r.key === "TRANSFER_NODE_TRIGGERED"))
        for (const row of parent.children ?? []) add(category, row.key, [row]);
  }
  add("LACK_OF_KNOWLEDGE", "知识缺失", knowledge);
  return result;
}

export async function evidence(
  client: SolveaClient,
  s: Snapshot,
  id: string,
  category?: string,
  key?: string,
  cacheDir?: string,
) {
  if (Boolean(category) !== Boolean(key))
    throw new Error("--category and --reason must be supplied together");
  if (!s.reports.agents.some((a) => a.id === id) || !/^\d+$/.test(id))
    throw new Error("Unknown snapshot agent " + id);
  const agentId = Number(id),
    projectId = s.projectId;
  const scope = {
    projectId,
    agentId,
    beginTimestamp: Date.parse(s.start + "T00:00:00+08:00"),
    endTimestamp: Date.parse(s.end + "T00:00:00+08:00") - 1,
    timeOffset: 8,
  };
  const fsKey = createHash("sha256")
    .update(JSON.stringify([scope, category, key]))
    .digest("hex");
  const manifestPath = cacheDir && join(cacheDir, fsKey + "-manifest.json");
  type Manifest = {
    agentId: string;
    agentType: string;
    reasons: Reason[];
    graph: Row | null;
    graphError?: string;
  };
  let manifest: Manifest | undefined;
  if (manifestPath) {
    try {
      manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (!manifest) {
    const detail = data(
      await client.rawCall("POST", "/api_v2/gpt/ap/queryAgent", {
        projectId,
        agentId,
        needRelation: true,
        squareAgent: false,
      }),
    );
    const agent = Array.isArray(detail) ? detail.find((a) => String(a.id) === id) : detail;
    if (!agent?.type || (agent.id != null && String(agent.id) !== id))
      throw new Error("Agent detail missing for " + id);
    const tree = rows(
      await client.rawCall("POST", "/api_v2/as_bot/statement/transcript/reason2", {
        ...scope,
        dateUnit: "DAY",
      }),
      "reason tree",
    );
    let eligible = reasons(tree);
    if (category || key) {
      eligible = eligible.filter((r) => r.category === category && r.key === key);
      if (!eligible.length) throw new Error("Requested reason absent from eligible reason tree");
    }
    manifest = { agentId: id, agentType: agent.type, reasons: eligible, graph: null };
    if (manifestPath) await save(manifestPath, JSON.stringify(manifest));
  }
  const { reasons: eligible } = manifest;

  if (
    !manifest.graph &&
    manifest.agentType === "CHAT_FLOW" &&
    eligible.some((r) => r.category === flow)
  ) {
    try {
      const api = "/api_v2/gpt/chatflow/queryGraph";
      const published = rows(
        await client.rawCall("POST", api + "/version", { agentId }),
        "graph versions",
      ).filter((r) => r.status === "PUBLISHED" && String(r.agentId) === id);
      const version = Math.max(...published.map((r) => Number(r.version)));
      if (!Number.isSafeInteger(version)) throw new Error("Missing published graph for " + id);
      const g = data(await client.rawCall("POST", api, { agentId, version }));
      if (
        g?.status !== "PUBLISHED" ||
        String(g.agentId) !== id ||
        Number(g.version) !== version ||
        !Array.isArray(g.graph?.nodes) ||
        !Array.isArray(g.graph?.edges)
      )
        throw new Error("Published graph mismatch for " + id);
      manifest.graph = { version, nodes: g.graph.nodes, edges: g.graph.edges };
      delete manifest.graphError;
    } catch (error) {
      manifest.graphError = error instanceof Error ? error.name : "GraphError";
    }
  }
  const path = "/api_v2/gpt/project/" + projectId;
  for (const r of eligible.filter((r) => r.category === flow)) {
    if (r.sampleStatus === "complete" && r.samples.length) continue;
    let progress: { stage: string; page?: number; chatId?: string } = { stage: "read-cache" };
    try {
      const signature = createHash("sha256")
        .update(JSON.stringify([scope, r.category, r.key, r.count, r.share, r.script]))
        .digest("hex");
      const cache = cacheDir && join(cacheDir, signature + ".json");
      if (cache) {
        try {
          const saved = JSON.parse(await readFile(cache, "utf8"));
          if (
            Array.isArray(saved) &&
            saved.length &&
            saved.every(
              (t) => typeof t.chatId === "string" && Array.isArray(t.messages) && t.messages.length,
            )
          ) {
            r.samples = saved;
            r.sampleStatus = "complete";
            delete r.sampleFailure;
            if (manifestPath) await save(manifestPath, JSON.stringify(manifest));
            continue;
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT" && !(err instanceof SyntaxError))
            throw err;
        }
      }
      for (const pageIndex of [1, 2]) {
        progress = { stage: "list-transcripts", page: pageIndex };
        const page = data(
          await client.rawCall("POST", path + "/transcripts/filter", {
            ...scope,
            debug: false,
            handoff: true,
            pageSize: 5,
            pageIndex,
            name: r.key,
            script: JSON.stringify(r.script),
          }),
        );
        const ids = [
          ...new Set(
            rows(page?.list, "transcript list")
              .filter((row) => row.chatId != null)
              .map((row) => String(row.chatId)),
          ),
        ].slice(0, 5);
        if (!ids.length) {
          if (pageIndex === 1) throw new Error("No samples for " + r.key);
          break;
        }
        if (
          pageIndex === 2 &&
          JSON.stringify(ids) === JSON.stringify(r.samples.map((t) => t.chatId))
        )
          break;
        const samples: Row[] = [];
        for (const chatId of ids) {
          progress = { stage: "get-transcript", page: pageIndex, chatId };
          const rawPath =
            cacheDir &&
            join(cacheDir, "raw", createHash("sha256").update(chatId).digest("hex") + ".json");
          let t;
          if (rawPath) {
            try {
              t = JSON.parse(await readFile(rawPath, "utf8"));
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "ENOENT" && !(err instanceof SyntaxError))
                throw err;
            }
          }
          if (String(t?.chatId) !== chatId || !Array.isArray(t.messages) || !t.messages.length) {
            t = data(
              await client.rawCall(
                "GET",
                path + "/transcript/" + encodeURIComponent(chatId),
                undefined,
                { isCompare: true },
              ),
            );
          }
          if (String(t?.chatId) !== chatId || !Array.isArray(t.messages) || !t.messages.length)
            throw new Error("Invalid transcript " + chatId);
          const view = diagnosticView(t, id);
          if (rawPath) await save(rawPath, JSON.stringify(t));
          samples.push({ ...view, rawPath });
        }
        r.samples = samples;
        if (
          r.samples.some((t) =>
            t.messages.some((m: Row) =>
              ["human", "user_agent", "agent", "人工"].includes(
                String(m.messageRole || m.role).toLowerCase(),
              ),
            ),
          )
        )
          break;
      }
      if (cache) await save(cache, JSON.stringify(r.samples));
      r.sampleStatus = "complete";
      delete r.sampleFailure;
    } catch (error) {
      r.samples = [];
      r.sampleStatus = "failed";
      r.sampleFailure = { ...progress, error: error instanceof Error ? error.name : "SampleError" };
    }
    if (manifestPath) await save(manifestPath, JSON.stringify(manifest));
  }
  if (manifestPath) await save(manifestPath, JSON.stringify(manifest));
  return manifest;
}
