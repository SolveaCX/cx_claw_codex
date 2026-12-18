import { flag, option } from "../args.js";
import { SolveaClient } from "../solvea/client.js";
import { enabled, jsonData, requireFlag } from "../solvea/input.js";
import type { Session } from "../types.js";

type Node = {
  id: number;
  name: string;
  description?: string | null;
  parentId?: number | null;
  level: number;
  children?: Node[];
};
type Row = { path: string[]; description?: string };
const endpoints = {
  tree: "tree",
  list: "page",
  create: "create",
  update: "update",
  delete: "delete",
  toggle: "switch",
  import: "create",
} as const;
const key = (path: string[]) => JSON.stringify(path);

function integer(value: unknown, field: string, max = Number.MAX_SAFE_INTEGER): number {
  if ((typeof value !== "number" && typeof value !== "string") || !/^\d+$/.test(String(value)))
    throw new Error(`${field} must be a positive safe integer`);
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0 || n > max)
    throw new Error(`${field} must be between 1 and ${max}`);
  return n;
}

function name(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("name must be non-empty text");
  return value.trim();
}

function indexTree(value: unknown) {
  const raw = value && typeof value === "object" && "data" in value ? value.data : value;
  if (!Array.isArray(raw)) throw new Error("VOC tree response must be an array; refusing writes");
  const ids = new Map<number, Node>();
  const paths = new Map<string, Node>();
  const visit = (nodes: Node[], parent: string[], parentId: number | null = null) => {
    for (const node of nodes) {
      if (!node || typeof node.id !== "number" || typeof node.level !== "number")
        throw new Error("Invalid VOC tree node");
      if ((node.parentId ?? null) !== parentId)
        throw new Error("Inconsistent VOC tree parent; refusing writes");
      integer(node.id, "tree id");
      integer(node.level, "tree level");
      const path = [...parent, name(node.name)];
      if (ids.has(node.id) || paths.has(key(path)))
        throw new Error("Ambiguous VOC tree; refusing writes");
      ids.set(node.id, node);
      paths.set(key(path), node);
      if (node.children != null) {
        if (!Array.isArray(node.children)) throw new Error("Invalid VOC tree children");
        visit(node.children, path, node.id);
      }
    }
  };
  visit(raw, []);
  return { ids, paths };
}

function importRows(value: unknown): Row[] {
  if (!Array.isArray(value) || !value.length || value.length > 200)
    throw new Error("tags must contain 1–200 rows");
  const rows = new Map<string, Row>();
  for (const raw of value) {
    if (
      !raw ||
      typeof raw !== "object" ||
      !Array.isArray(raw.path) ||
      !raw.path.length ||
      raw.path.length > 3
    )
      throw new Error("Each tag requires a path of 1–3 names (L1–L3)");
    if (Object.keys(raw).some((k) => !["path", "description"].includes(k)))
      throw new Error("Import rows accept only path and description");
    const path = raw.path.map(name);
    if (raw.description !== undefined && typeof raw.description !== "string")
      throw new Error("description must be text");
    if (rows.has(key(path))) throw new Error(`Duplicate import path: ${key(path)}`);
    rows.set(key(path), {
      path,
      ...(raw.description !== undefined ? { description: raw.description } : {}),
    });
  }
  // Materialize ancestors before writing so the entire import can be validated first.
  for (const row of [...rows.values()]) {
    for (let depth = 1; depth < row.path.length; depth++) {
      const path = row.path.slice(0, depth);
      if (!rows.has(key(path))) rows.set(key(path), { path });
    }
  }
  if (rows.size > 200)
    throw new Error("Import including ancestors exceeds 200 nodes; split the file");
  return [...rows.values()].sort((a, b) => a.path.length - b.path.length);
}

export async function runVocTagAction(
  session: Session,
  action: string | undefined,
  args: string[],
) {
  if (!action || !Object.hasOwn(endpoints, action))
    throw new Error(`unknown voc-tag action: ${action}`);
  const data = await jsonData(args, false);
  const allowed =
    action === "import"
      ? ["projectId", "tags"]
      : action === "list"
        ? ["projectId", "name", "level", "pageNo", "pageSize"]
        : action === "tree"
          ? ["projectId", "parentId"]
          : action === "create"
            ? ["projectId", "name", "description", "parentId"]
            : action === "update"
              ? ["projectId", "id", "name", "description", "parentId"]
              : ["projectId", "id"];
  for (const field of Object.keys(data))
    if (!allowed.includes(field)) throw new Error(`Unsupported ${action} field: ${field}`);
  const projectId = integer(option(args, "--project-id") ?? data.projectId, "projectId");
  const client = new SolveaClient(session);
  const call = (endpoint: string, body: unknown, write = false) =>
    client.request(
      "POST",
      `/api_v2/gpt/ai-tag/${endpoint}`,
      body,
      undefined,
      undefined,
      write ? 1 : 3,
    );
  const tree = async () => indexTree(await call("tree", { projectId }));
  const print = (value: unknown) => console.log(JSON.stringify(value ?? null, null, 2));
  const parentValue = option(args, "--parent-id") ?? data.parentId;
  const parentId =
    parentValue === undefined || parentValue === null || parentValue === "null"
      ? null
      : integer(parentValue, "parentId");

  if (action === "tree") {
    print(await call("tree", { projectId, parentId }));
    return;
  }
  if (action === "list") {
    const body: Record<string, unknown> = {
      projectId,
      pageNo: integer(option(args, "--page") ?? data.pageNo ?? 1, "pageNo"),
      pageSize: integer(option(args, "--page-size") ?? data.pageSize ?? 50, "pageSize", 200),
    };
    const filter = option(args, "--name") ?? data.name;
    if (filter !== undefined) body.name = name(filter);
    const level = option(args, "--level") ?? data.level;
    if (level !== undefined) body.level = integer(level, "level");
    print(await call("page", body));
    return;
  }
  if (action === "import") {
    const rows = importRows(data.tags);
    if (flag(args, "--commit") && flag(args, "--dry-run"))
      throw new Error("Choose --commit or --dry-run, not both");
    let current = await tree();
    for (const row of rows) {
      if (current.paths.has(key(row.path))) continue;
      for (let depth = row.path.length - 1; depth > 0; depth--) {
        const ancestor = current.paths.get(key(row.path.slice(0, depth)));
        if (ancestor) {
          if (ancestor.level + row.path.length - depth > 3)
            throw new Error("Manual creation supports only L1–L3");
          break;
        }
      }
    }
    const plan = rows.map((row) => ({
      ...row,
      action: current.paths.has(key(row.path)) ? "skip" : "create",
    }));
    if (!flag(args, "--commit")) {
      print({ projectId, dryRun: true, plan });
      return;
    }
    const completed: Array<Row & { id: number; action: string }> = [];
    for (const [position, row] of rows.entries()) {
      try {
        // Reconcile every step: creates return void and a previous run may have partially succeeded.
        current = await tree();
        const existing = current.paths.get(key(row.path));
        if (existing) {
          completed.push({ ...row, id: existing.id, action: "skipped" });
          continue;
        }
        const parent =
          row.path.length > 1 ? current.paths.get(key(row.path.slice(0, -1))) : undefined;
        if (row.path.length > 1 && !parent) throw new Error("Parent missing after reconciliation");
        if (parent && parent.level >= 3) throw new Error("Manual creation supports only L1–L3");
        await call(
          "create",
          {
            projectId,
            parentId: parent?.id ?? null,
            name: row.path.at(-1),
            description: row.description ?? "",
          },
          true,
        );
        const created = (await tree()).paths.get(key(row.path));
        if (!created)
          throw new Error(
            "Create returned success but tag is not visible; reconcile before retrying",
          );
        completed.push({ ...row, id: created.id, action: "created" });
      } catch (error) {
        print({
          projectId,
          complete: false,
          completed,
          uncertain: row,
          remaining: rows.slice(position + 1),
        });
        throw new Error(
          `VOC import stopped; reconcile uncertain row before retrying: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    print({ projectId, complete: true, completed });
    return;
  }
  if (action === "delete")
    requireFlag(args, "--confirm-delete", "voc-tag delete (cascades to descendants)");
  const enable =
    action === "toggle" ? enabled(args, "voc-tag toggle (cascades to descendants)") : undefined;
  const id = action === "create" ? undefined : integer(option(args, "--id") ?? data.id, "id");
  const current = await tree();
  const existing = id === undefined ? undefined : current.ids.get(id);
  if (id !== undefined && !existing)
    throw new Error("Tag does not belong to the selected tenant/project");
  if (action === "delete" || action === "toggle") {
    print(await call(endpoints[action], { id, ...(action === "toggle" ? { enable } : {}) }, true));
    return;
  }
  const targetParent =
    parentValue === undefined && existing ? (existing.parentId ?? null) : parentId;
  const parent = targetParent === null ? undefined : current.ids.get(targetParent);
  if (targetParent !== null && !parent)
    throw new Error("Parent does not belong to the selected tenant/project");
  if (parent && parent.level >= 3 && (!existing || targetParent !== (existing.parentId ?? null)))
    throw new Error("Manual creation/move supports only L1–L3");
  for (
    let ancestor = parent;
    ancestor;
    ancestor = ancestor.parentId == null ? undefined : current.ids.get(ancestor.parentId)
  ) {
    if (ancestor.id === id) throw new Error("Cannot move a tag under itself or its descendants");
  }
  const tagName = name(option(args, "--name") ?? data.name ?? existing?.name);
  const description =
    option(args, "--description") ?? data.description ?? existing?.description ?? "";
  if (typeof description !== "string") throw new Error("description must be text");
  if (
    [...current.ids.values()].some(
      (node) => node.id !== id && (node.parentId ?? null) === targetParent && node.name === tagName,
    )
  )
    throw new Error("A sibling with that name already exists");
  print(
    await call(
      endpoints[action as "create" | "update"],
      {
        ...(id === undefined ? {} : { id }),
        projectId,
        name: tagName,
        description,
        parentId: targetParent,
      },
      true,
    ),
  );
}
