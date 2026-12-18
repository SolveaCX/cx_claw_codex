import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Session } from "../types.js";
import { runResourceCommand, resources, resourceHelp } from "./resources.js";

const originalFetch = globalThis.fetch;
const originalLog = console.log;
const session: Session = {
  accessToken: "access",
  refreshToken: "refresh",
  accessExpiry: Date.now() + 60000,
  employeeId: "employee",
  email: "employee@example.com",
  channel: "dev",
  tenant: {
    accountId: 5,
    accountCode: "test",
    accountName: "Test",
    environment: "staging",
    purpose: "test",
    businessUrl: "https://apps-staging.example",
    businessToken: "test-token",
    expiresAt: Date.now() + 60000,
  },
};
type Node = {
  id: number;
  name: string;
  parentId: number | null;
  level: number;
  description?: string;
  children?: Node[];
};
let nodes: Node[];
let requests: Array<{ path: string; body: any; headers: Headers }>;
let output: any[];
let failCreate: boolean;
const args = (data: unknown) => ["--data", JSON.stringify(data)];
const run = (action: string, extra: string[] = []) =>
  runResourceCommand(session, "voc-tag", action, ["--project-id", "7", ...extra]);

beforeEach(() => {
  nodes = [
    {
      id: 1,
      name: "Shipping",
      parentId: null,
      level: 1,
      description: "original",
      children: [{ id: 2, name: "Delay", parentId: 1, level: 2 }],
    },
  ];
  requests = [];
  output = [];
  failCreate = false;
  console.log = (value) => output.push(JSON.parse(value));
  globalThis.fetch = (async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body = JSON.parse(String(init?.body));
    requests.push({ path, body, headers: new Headers(init?.headers) });
    expect(init?.method).toBe("POST");
    expect(init?.signal).toBeDefined();
    if (path.endsWith("/tree")) return Response.json({ data: nodes });
    if (path.endsWith("/create")) {
      if (failCreate) return Response.json({ message: "failed" }, { status: 503 });
      const flat = (list: Node[]): Node[] => list.flatMap((n) => [n, ...flat(n.children ?? [])]);
      const all = flat(nodes);
      const parent = all.find((n) => n.id === body.parentId);
      const n = {
        ...body,
        id: Math.max(0, ...all.map((n) => n.id)) + 1,
        level: (parent?.level ?? 0) + 1,
      };
      if (parent) (parent.children ??= []).push(n);
      else nodes.push(n);
      return new Response(null, { status: 200 });
    }
    return Response.json({ success: true });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  console.log = originalLog;
});

test("explicit action registry and kebab-case command names", () => {
  expect(Object.keys(resources["voc-tag"])).toEqual([
    "tree",
    "list",
    "create",
    "update",
    "delete",
    "toggle",
    "import",
  ]);
  for (const [resource, actions] of Object.entries(resources)) {
    expect(resource).toMatch(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
    for (const [action, definition] of Object.entries(actions)) {
      expect(action).toMatch(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
      if ("command" in definition && definition.command)
        expect(definition.command).toMatch(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
    }
  }
  expect(resourceHelp("voc-tag", "import")).toContain("--commit");
});

test("tree preserves deeper levels and sends project/parent; list uses page contract", async () => {
  nodes[0].children![0].children = [{ id: 3, name: "Generated", parentId: 2, level: 4 }];
  await run("tree", ["--parent-id", "1"]);
  expect(requests[0].body).toEqual({ projectId: 7, parentId: 1 });
  expect(output[0].data[0].children[0].children[0].level).toBe(4);
  await run("list", ["--page", "2", "--page-size", "25", "--name", "Shipping", "--level", "1"]);
  expect(requests.at(-1)?.path).toBe("/api_v2/gpt/ai-tag/page");
  expect(requests.at(-1)?.body).toEqual({
    projectId: 7,
    pageNo: 2,
    pageSize: 25,
    name: "Shipping",
    level: 1,
  });
  expect(requests[0].headers.get("cookie")).toBe("_token_staging=test-token");
});

test("create/update use new endpoints and preserve omitted fields", async () => {
  await run("create", ["--parent-id", "2", "--name", " Late "]);
  expect(requests.at(-1)?.body).toEqual({
    projectId: 7,
    parentId: 2,
    name: "Late",
    description: "",
  });
  expect(requests.at(-1)?.path).toBe("/api_v2/gpt/ai-tag/create");
  await run("update", ["--id", "1", "--name", "Delivery"]);
  expect(requests.at(-1)?.path).toBe("/api_v2/gpt/ai-tag/update");
  expect(requests.at(-1)?.body).toEqual({
    id: 1,
    projectId: 7,
    parentId: null,
    name: "Delivery",
    description: "original",
  });
  await run("update", ["--id", "2", "--parent-id", "null"]);
  expect(requests.at(-1)?.body.parentId).toBeNull();
});

test("delete and toggle use scoped preflight and cascading endpoint contracts", async () => {
  await run("toggle", ["--id", "1", "--disable"]);
  expect(requests.at(-1)?.path).toBe("/api_v2/gpt/ai-tag/switch");
  expect(requests.at(-1)?.body).toEqual({ id: 1, enable: false });
  await run("delete", ["--id", "1", "--confirm-delete"]);
  expect(requests.at(-1)?.path).toBe("/api_v2/gpt/ai-tag/delete");
  expect(requests.at(-1)?.body).toEqual({ id: 1 });
});

test("rejects missing acknowledgements, foreign ids, unsafe IDs, tenant overrides and invalid actions", async () => {
  await expect(run("delete", ["--id", "1"])).rejects.toThrow("--confirm-delete");
  await expect(run("toggle", ["--id", "1", "--enable", "--disable"])).rejects.toThrow(
    "exactly one",
  );
  await expect(run("delete", ["--id", "999", "--confirm-delete"])).rejects.toThrow(
    "selected tenant/project",
  );
  await expect(run("create", ["--parent-id", "999", "--name", "x"])).rejects.toThrow(
    "selected tenant/project",
  );
  await expect(run("update", ["--id", "9007199254740993"])).rejects.toThrow("between");
  await expect(run("create", args({ tenantId: 99, name: "x" }))).rejects.toThrow("Unsupported");
  await expect(run("unknown")).rejects.toThrow("unknown voc-tag action");
  expect(requests.every((r) => r.path.endsWith("/tree"))).toBe(true);
});

test("rejects deep creation, cycles and siblings; allows in-place deep edits", async () => {
  nodes[0].children![0].level = 3;
  nodes[0].children![0].children = [{ id: 3, name: "Deep", parentId: 2, level: 4 }];
  await expect(run("create", ["--parent-id", "2", "--name", "x"])).rejects.toThrow("L1–L3");
  await expect(run("update", ["--id", "1", "--parent-id", "2"])).rejects.toThrow();
  await expect(run("create", ["--name", "Shipping"])).rejects.toThrow("sibling");
  await run("update", ["--id", "3", "--description", "updated"]);
  expect(requests.at(-1)?.body).toEqual({
    id: 3,
    projectId: 7,
    name: "Deep",
    description: "updated",
    parentId: 2,
  });
});

test("import previews only; commit resolves void create responses and is resumable", async () => {
  const input = args({
    tags: [
      { path: ["Returns", "Refund", "Status"], description: "where" },
      { path: ["Shipping"], description: "must not overwrite" },
    ],
  });
  await run("import", input);
  expect(output[0].dryRun).toBe(true);
  expect(output[0].plan).toHaveLength(4);
  expect(requests.every((r) => r.path.endsWith("/tree"))).toBe(true);
  await run("import", [...input, "--commit"]);
  expect(output.at(-1).complete).toBe(true);
  expect(requests.filter((r) => r.path.endsWith("/create")).map((r) => r.body.parentId)).toEqual([
    null,
    3,
    4,
  ]);
  expect(nodes[0].description).toBe("original");
  const count = requests.filter((r) => r.path.endsWith("/create")).length;
  await run("import", [...input, "--commit"]);
  expect(requests.filter((r) => r.path.endsWith("/create"))).toHaveLength(count);
});

test("import validates the entire file before writes", async () => {
  for (const tags of [
    [],
    [{ path: ["a", "b", "c", "d"] }],
    [{ path: ["a"] }, { path: [" a "] }],
    [{ path: ["a"], description: 3 }],
    Array.from({ length: 201 }, (_, i) => ({ path: [String(i)] })),
  ]) {
    await expect(run("import", [...args({ tags }), "--commit"])).rejects.toThrow();
  }
  expect(requests).toHaveLength(0);
});

test("failed writes are not retried and report completed/uncertain/remaining", async () => {
  failCreate = true;
  await expect(
    run("import", [
      ...args({ tags: [{ path: ["Shipping"] }, { path: ["Returns", "Refund"] }] }),
      "--commit",
    ]),
  ).rejects.toThrow("reconcile uncertain row");
  expect(requests.filter((r) => r.path.endsWith("/create"))).toHaveLength(1);
  expect(output.at(-1).completed[0].action).toBe("skipped");
  expect(output.at(-1).uncertain.path).toEqual(["Returns"]);
  expect(output.at(-1).remaining).toHaveLength(1);
});

test("malformed tree response blocks writes", async () => {
  globalThis.fetch = (async () => Response.json({ data: {} })) as unknown as typeof fetch;
  await expect(run("delete", ["--id", "1", "--confirm-delete"])).rejects.toThrow("tree response");
});
