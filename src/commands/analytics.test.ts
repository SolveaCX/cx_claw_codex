import { afterEach, describe, expect, test } from "bun:test";
import type { Session } from "../types.js";
import { isFlatAnalyticsCommand, runAnalyticsAction } from "./analytics.js";
import { pageReports } from "./page-reports.js";
import { runResourceCommand } from "./resources.js";
import { readFileSync } from "node:fs";

const originalFetch = globalThis.fetch;
const originalLog = console.log;
afterEach(() => {
  globalThis.fetch = originalFetch;
  console.log = originalLog;
});

const session: Session = {
  accessToken: "access",
  refreshToken: "refresh",
  accessExpiry: Date.now() + 60_000,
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
    businessToken: "tenant-token",
    expiresAt: Date.now() + 60_000,
  },
};

describe("analytics resource commands", () => {
  test("matches the strategy card and first-match drilldown including strategy zero", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const result = { totalCount: 28, rows: [{ rate: 19.07 }] };
    globalThis.fetch = (async (input, init) => {
      requests.push({ url: String(input), init });
      return Response.json(result);
    }) as typeof fetch;
    console.log = (text) => expect(JSON.parse(text)).toEqual(result);
    for (const action of ["strategy-top", "strategies"]) {
      const top = action === "strategy-top";
      await runResourceCommand(session, "analytics", action, [
        "--start-date",
        "2026-12-01",
        "--end-date",
        "2026-12-02",
        ...(top ? [] : ["--strategy-id", "0"]),
        "--time-type",
        "TICKET_CREATED_AT",
      ]);
      const request = requests.at(-1)!;
      expect(request.url).toEndWith(`/api_v2/as_bot/chat-report/strategies${top ? "/top" : ""}`);
      expect(request.init?.method).toBe("POST");
      expect(JSON.parse(String(request.init?.body))).toEqual({
        startDate: "2026-12-01",
        endDate: "2026-12-02",
        timeType: "MESSAGE_CREATED_AT",
        ...(top ? { topN: 4 } : { strategyId: 0 }),
      });
    }
  });

  test("refuses strategy filters on unfiltered ranking", async () => {
    await expect(
      runAnalyticsAction(session, "strategy-top", [
        "--start-date",
        "2026-12-01",
        "--end-date",
        "2026-12-02",
        "--strategy-id",
        "7",
      ]),
    ).rejects.toThrow("--strategy-id requires strategies");
  });

  const cases: Array<{
    action: string;
    method: string;
    path: string;
    data: Record<string, unknown>;
    expected: Record<string, unknown>;
    confirm: boolean;
  }> = JSON.parse(readFileSync(new URL("./fixtures/page-reports.json", import.meta.url), "utf8"));
  test("request fixtures cover every page action", () => {
    expect(new Set(cases.map((item) => item.action))).toEqual(new Set(Object.keys(pageReports)));
  });
  for (const item of cases) {
    test(`page request: ${item.action} ${JSON.stringify(item.data.channelList ?? item.data.type ?? "")}`, async () => {
      const requests: Array<{ url: URL; init?: RequestInit }> = [];
      globalThis.fetch = (async (input, init) => {
        requests.push({ url: new URL(String(input)), init });
        return Response.json({});
      }) as typeof fetch;
      console.log = () => {};
      const args = ["--data", JSON.stringify(item.data)];
      if (item.confirm) {
        await expect(runResourceCommand(session, "report", item.action, args)).rejects.toThrow(
          "--confirm-report",
        );
        expect(requests).toHaveLength(0);
        args.push("--confirm-report");
      }
      await runResourceCommand(session, "report", item.action, args);
      expect(requests).toHaveLength(1);
      const { url, init } = requests[0];
      expect(url.pathname).toBe(item.path);
      expect(init?.method).toBe(item.method);
      if (item.method === "GET") {
        expect(init?.body).toBeUndefined();
        expect(Object.fromEntries(url.searchParams)).toEqual(
          Object.fromEntries(
            Object.entries(item.expected).map(([key, value]) => [key, String(value)]),
          ),
        );
      } else expect(JSON.parse(String(init?.body))).toEqual(item.expected);
    });
  }
  test("rejects mixed channel families, conflicting dimensions and tenant overrides", async () => {
    for (const extra of [
      { channelList: ["whatsapp", "email"] },
      { teamIdList: [1] },
      { tenantId: 2 },
    ]) {
      await expect(
        runResourceCommand(session, "report", "performance", [
          "--data",
          JSON.stringify({ ...cases[0].data, ...extra }),
        ]),
      ).rejects.toThrow(/Cannot mix|Filter does not match|Unsupported field/);
    }
  });
  test("route actions directly to formal Agent report endpoints", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input, init) => {
      requests.push({ url: String(input), init });
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;
    console.log = () => {};

    const actions = {
      tickets: "tickets",
      messages: "messages",
      intents: "intents",
      agents: "agents",
      satisfaction: "satisfaction",
      "first-response": "first-response",
      "return-retention": "return-retention",
      "inspection-results": "inspection-results",
      "inspection-results-by-type": "inspection-results/by-type",
      "intent-top": "intents/top",
      "agent-top": "agents/top",
      "api-calls": "api-calls",
      "api-calls-summary": "api-calls/summary",
    };
    for (const [action, endpoint] of Object.entries(actions)) {
      requests.length = 0;
      await runAnalyticsAction(session, action, [
        "--start-date",
        "2026-10-01",
        "--end-date",
        "2026-10-20",
        "--bot-id",
        "723",
        "--channel",
        "EMAIL",
      ]);
      const request = requests.at(-1);
      expect(request?.url).toEndWith(`/api_v2/as_bot/chat-report/${endpoint}`);
      expect(request?.init?.method).toBe("POST");
      expect(JSON.parse(String(request?.init?.body))).toEqual({
        startDate: "2026-10-01",
        endDate: "2026-10-20",
        botId: 723,
        touchPoint: "EMAIL",
      });
    }
  });

  test("uses GET for inbox scripts", async () => {
    let request: { url: string; init?: RequestInit } | undefined;
    globalThis.fetch = (async (input, init) => {
      request = { url: String(input), init };
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;
    console.log = () => {};

    await runAnalyticsAction(session, "inbox-scripts", []);
    expect(request?.url).toEndWith("/api_v2/as_bot/chat-report/inbox-scripts");
    expect(request?.init?.method).toBe("GET");
    expect(request?.init?.body).toBeUndefined();
  });

  test("forwards ranking, tool and time-field filters", async () => {
    let request: { url: string; init?: RequestInit } | undefined;
    globalThis.fetch = (async (input, init) => {
      request = { url: String(input), init };
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;
    console.log = () => {};

    await runAnalyticsAction(session, "api-calls-summary", [
      "--start-date",
      "2026-11-01",
      "--end-date",
      "2026-11-12",
      "--top-n",
      "5",
      "--tool-id",
      "101",
      "--time-type",
      "TICKET_CREATED_AT",
    ]);

    expect(request?.url).toEndWith("/api_v2/as_bot/chat-report/api-calls/summary");
    expect(JSON.parse(String(request?.init?.body))).toEqual({
      startDate: "2026-11-01",
      endDate: "2026-11-12",
      topN: 5,
      toolId: 101,
      timeType: "TICKET_CREATED_AT",
    });
  });

  test("rejects flat and unknown actions", async () => {
    expect(isFlatAnalyticsCommand("analytics-messages")).toBe(true);
    expect(isFlatAnalyticsCommand("chat-report-messages")).toBe(true);
    expect(isFlatAnalyticsCommand("analytics")).toBe(false);
    await expect(runAnalyticsAction(session, "analytics-messages", [])).rejects.toThrow(
      "unknown analytics action",
    );
    await expect(runAnalyticsAction(session, "unknown", [])).rejects.toThrow(
      "unknown analytics action",
    );
  });
});
