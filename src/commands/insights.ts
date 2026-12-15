import { link, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import lockfile from "proper-lockfile";
import { existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { randomUUID } from "node:crypto";
import { option } from "../args.js";
import type { Session } from "../types.js";
import { SolveaClient } from "../solvea/client.js";
import { snapshot, project, evidence } from "../workflows/insights/collect.js";
import { targets, type Snapshot } from "../workflows/insights/metrics.js";
import { validateBatch } from "../workflows/insights/batch.js";
import { save } from "../workflows/insights/files.js";
import { prepareReport, type Evidence } from "../workflows/insights/prepare-report.js";
import { diagnosisSchema, diagnosisFormat } from "../workflows/insights/diagnosis.js";
import { render } from "../workflows/insights-report.js";

export async function runInsightsAction(session: Session, action: string, args: string[]) {
  const required = (name: string) => option(args, name, true)!;
  if (action === "validate-batch") {
    const input = JSON.parse(await readFile(required("--data-file"), "utf8"));
    console.log(JSON.stringify(validateBatch(input), null, 2));
    return;
  }
  if (action === "schema") {
    console.log(JSON.stringify(diagnosisFormat(), null, 2));
    return;
  }
  const dir = resolve(required("--dir")),
    client = new SolveaClient(session);
  const read = async (name: string) => JSON.parse(await readFile(join(dir, name), "utf8"));
  let result;
  if (action === "snapshot") {
    const s = await snapshot(client, required("--start-date"), required("--end-exclusive"), {
      channel: option(args, "--channel"),
      dimension: option(args, "--dimension"),
      projectId: option(args, "--project-id"),
    });
    await mkdir(dir, { recursive: true });
    const file = join(dir, "snapshot.json");
    // Publish once so two concurrent diagnoses cannot replace each other's scope.
    const temporary = join(dir, randomUUID() + ".tmp");
    try {
      await writeFile(temporary, JSON.stringify({ ...s, run: randomUUID() }), { mode: 0o600 });
      await link(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    result = {
      file,
      projectId: s.projectId,
      dimension: s.dimension,
      agents: s.reports.agents.filter((a) => a.tickets > 0),
      descriptions: s.descriptions,
    };
  } else {
    const s: Snapshot & { run: string } = await read("snapshot.json");
    if (
      !/^[-0-9a-f]{36}$/.test(s.run) ||
      s.environment !== client.environment ||
      s.tenantId !== client.tenantId
    )
      throw new Error("Snapshot does not belong to current tenant/project");
    await project(client, s.projectId);
    if (!s.dimension)
      throw new Error(
        "Snapshot predates scoped metrics; collect a new snapshot in a new directory",
      );
    if (action === "agents") {
      result = s.reports.agents
        .filter((m) => m.tickets > 0)
        .sort((a, b) => b.tickets - a.tickets || (a.id < b.id ? -1 : 1))
        .map((m) => ({
          agentId: m.id,
          name: m.name,
          tickets: m.tickets,
          description: s.descriptions?.[m.id] ?? null,
        }));
    } else if (action === "routes") {
      result = { status: s.routes === null ? "UNAVAILABLE" : "AVAILABLE", routes: s.routes ?? [] };
    } else if (action === "reasons") {
      const id = required("--agent-id");
      if (!/^\d+$/.test(id)) throw new Error("Invalid agent ID");
      const e = await read("evidence-" + id + ".json");
      if (e.run !== s.run || e.agentId !== id)
        throw new Error("Evidence belongs to another diagnosis");
      result = e.reasons.map(({ script, samples, ...r }: Evidence["reasons"][number]) => ({
        ...r,
        reasonKey: r.key,
        sampleChatIds: samples.map((t) => t.chatId),
      }));
    } else if (action === "evidence") {
      const id = required("--agent-id"),
        category = option(args, "--category"),
        key = option(args, "--reason");
      if (!/^\d+$/.test(id)) throw new Error("Invalid agent ID");
      // Separate CLI processes can resume the same representative's manifest.
      const release = await lockfile.lock(join(dir, "samples-" + s.run + "-" + id), {
        realpath: false,
        retries: { retries: 600, minTimeout: 250, maxTimeout: 1000 },
      });
      try {
        const e = await evidence(client, s, id, category, key, join(dir, "samples-" + s.run));
        const file = join(
          dir,
          category ? "evidence-" + id + "-" + randomUUID() + ".json" : "evidence-" + id + ".json",
        );
        await save(file, JSON.stringify({ ...e, run: s.run }));
        result = {
          file,
          reasons: e.reasons.map(({ category, key, count, sampleStatus, sampleFailure }) => ({
            category,
            key,
            count,
            sampleStatus,
            sampleFailure,
          })),
          missing: [
            ...(e.graphError ? [{ target: id, reason: "published-graph: " + e.graphError }] : []),
            ...e.reasons
              .filter((r) => r.sampleStatus === "failed")
              .map((r) => ({ target: r.key, category: r.category, reason: r.sampleFailure })),
          ],
        };
      } finally {
        await release();
      }
    } else {
      if (action !== "targets" && (s.dimension !== "all" || s.channel))
        throw new Error("Full report requires an all-channel, all-dimension snapshot");
      if (
        action !== "targets" &&
        ["tickets", "messages", "agents", "channels", "intents"].some(
          (k) => !Array.isArray(s.reports[k as keyof typeof s.reports]),
        )
      )
        throw new Error("Full report requires all five source dimensions");
      const hasCategories = existsSync(join(dir, "categories.json"));
      const assignments =
        hasCategories || (action !== "targets" && s.reports.agents.some((a) => a.tickets > 0))
          ? await read("categories.json")
          : undefined;
      const coverage = targets(s, assignments);
      if (action === "targets") {
        const intentId = option(args, "--intent-id");
        const { representatives, reasonAgents, ...strategyCoverage } = coverage;
        result = intentId
          ? {
              intents: Object.fromEntries(
                Object.entries(coverage.intents).filter(([id]) => id === intentId),
              ),
            }
          : {
              ...strategyCoverage,
              ...(hasCategories ? { representatives, reasonAgents } : {}),
              ...(s.dimension === "all" ? { diagnosisSchema: diagnosisFormat() } : {}),
            };
      } else if (action === "render" || action === "export") {
        const materials = new Map<string, Evidence>();
        for (const a of coverage.reasonAgents) {
          const e = await read("evidence-" + a.id + ".json");
          if (e.run !== s.run) throw new Error("Wrong evidence scope for agent " + a.id);
          materials.set(a.id, e);
        }
        const diagnosis = diagnosisSchema.parse(await read("diagnosis.json"));
        const requestFile = option(args, "--request-file");
        const request = requestFile
          ? JSON.parse(await readFile(requestFile, "utf8"))
          : existsSync(join(dir, "request.json"))
            ? await read("request.json")
            : undefined;
        if (
          request &&
          (String(request.tenantId) !== String(s.tenantId) ||
            (request.projectId && String(request.projectId) !== String(s.projectId)) ||
            request.currentStart !== s.start ||
            request.currentEndExclusive !== s.end)
        )
          throw new Error("Report request differs from snapshot tenant, project or period");
        const reportHtml = render(
          prepareReport(s, assignments ?? {}, coverage, diagnosis, materials),
          request?.health?.score ?? request?.health?.healthScore,
        );
        if (action === "export") result = { status: "SUCCESS", diagnosis, reportHtml };
        else {
          const file = resolve(option(args, "--output") ?? join(dir, "report.html"));
          if (!file.toLowerCase().endsWith(".html")) throw new Error("Output must be an HTML file");
          await save(file, reportHtml);
          result = { status: "SUCCESS", file };
        }
      } else throw new Error("Unknown insights action " + action);
    }
  }
  console.log(JSON.stringify(result, null, 2));
}
