import { flag } from "../args.js";
import { jsonData, requireFlag, type JsonObject } from "../solvea/input.js";
import type { SolveaClient } from "../solvea/client.js";

type PageReport = {
  method: "GET" | "POST";
  path: string;
  required: string;
  optional?: string;
  confirm?: boolean;
};

export function performanceScope(data: JsonObject) {
  const dimension = (data.replyAgentQueryType ??= "AGENT");
  if (dimension !== "AGENT" && dimension !== "DEPARTMENT")
    throw new Error("Expected AGENT or DEPARTMENT");
  for (const key of ["agentIdList", "teamIdList"]) {
    const ids = (data[key] ??= []);
    if (!Array.isArray(ids) || ids.some((value) => !Number.isSafeInteger(value) || value < 1))
      throw new Error(`Invalid ${key}`);
    if (ids.length && (key === "agentIdList") !== (dimension === "AGENT"))
      throw new Error("Filter does not match replyAgentQueryType");
  }
  const channels = (data.channelList ??= []);
  if (!Array.isArray(channels)) throw new Error("Expected channelList array");
  const chat = new Set([
    "whatsapp",
    "line",
    "facebook",
    "facebook_messenger",
    "instagram",
    "zoom",
    "telegram",
  ]);
  const families = new Set(
    channels.map((channel) => {
      if (
        typeof channel !== "string" ||
        !channel ||
        channel !== channel.toLowerCase() ||
        channel === "voice" ||
        channel === "gorgias"
      )
        throw new Error("Use a page channel, including gorgias/email or gorgias/livechat");
      return channel.includes("livechat") || chat.has(channel) ? "CHAT" : "ASYNC";
    }),
  );
  if (families.size > 1) throw new Error("Cannot mix CHAT and ASYNC channels");
  const inferredFamily = families.values().next().value ?? "TOTAL";
  if (
    data.reportFamily !== undefined &&
    !["TOTAL", "ASYNC", "CHAT"].includes(String(data.reportFamily))
  )
    throw new Error("Expected reportFamily TOTAL, ASYNC or CHAT");
  if (data.reportFamily !== undefined && families.size && data.reportFamily !== inferredFamily)
    throw new Error("reportFamily does not match channelList");
  data.reportFamily ??= inferredFamily;
}

function checkRange(data: JsonObject, startKey: string, endKey: string, pattern: RegExp) {
  const start = String(data[startKey]);
  const end = String(data[endKey]);
  const duration = Date.parse(end) - Date.parse(start);
  if (!pattern.test(start) || !pattern.test(end) || !Number.isFinite(duration) || duration < 0)
    throw new Error(`Invalid ${startKey} or ${endKey}`);
  return duration;
}

function pageFilters(action: string, data: JsonObject) {
  for (const key of [
    "isMonitor",
    "useNewTag",
    "generateReport",
    "satisfied",
    "exportScopeSummary",
    "includeAiAssignee",
  ]) {
    if (key in data && typeof data[key] !== "boolean") throw new Error(`Expected boolean ${key}`);
  }
  for (const key of [
    "projectId",
    "page",
    "pageNum",
    "size",
    "pageSize",
    "treeId",
    "l1TagId",
    "l2TagId",
    "l3TagId",
    "l4TagId",
  ]) {
    if (key in data && (!Number.isSafeInteger(data[key]) || Number(data[key]) < 1))
      throw new Error(`Expected positive integer ${key}`);
  }
  if (
    "beginTimestamp" in data &&
    (!Number.isSafeInteger(data.beginTimestamp) ||
      !Number.isSafeInteger(data.endTimestamp) ||
      Number(data.beginTimestamp) > Number(data.endTimestamp) ||
      typeof data.timeOffset !== "number" ||
      data.timeOffset < -12 ||
      data.timeOffset > 14)
  )
    throw new Error("Invalid timestamp range or timeOffset");
  const zoned = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/;
  if ("startTime" in data) {
    const duration = checkRange(
      data,
      "startTime",
      "endTime",
      "timezone" in data ? zoned : /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/,
    );
    if (action === "new-ticket-export" && duration > 31 * 86400000)
      throw new Error("Export limited to 31 days");
  }
  if ("startDate" in data) checkRange(data, "startDate", "endDate", /^\d{4}-\d\d-\d\d$/);
  if (("start" in data || "end" in data) && !checkRange(data, "start", "end", zoned))
    throw new Error("Expected exclusive end after start");
  switch (action) {
    case "performance":
    case "performance-export":
      performanceScope(data);
      if (
        action === "performance-export" &&
        (!Array.isArray(data.exportColumns) ||
          !data.exportColumns.length ||
          typeof data.exportLabels !== "object" ||
          Array.isArray(data.exportLabels))
      )
        throw new Error("Expected visible exportColumns and exportLabels");
      break;
    case "new-ticket-export":
      if (
        !["DAY", "WEEK", "MONTH"].includes(String(data.dateType)) ||
        !["TICKET", "MESSAGE"].includes(String(data.dataType)) ||
        !["CHANNEL", "BRAND", "STORE"].includes(String(data.queryMetrics))
      )
        throw new Error("Invalid new ticket grouping");
      break;
    case "complaint-list":
      if (data.source !== undefined && !["INTERNAL", "SES"].includes(String(data.source)))
        throw new Error("Invalid complaint source");
      data.page ??= 1;
      data.pageSize ??= 20;
      break;
    case "customer-satisfaction-list":
    case "voc-reports":
      data.page ??= 1;
      data.size ??= 10;
      break;
    case "voc-config-save":
      Object.assign(data, { autoGenerate: false, sampleCount: 1000, batchSize: 50 });
      break;
    case "tag-test":
      if (data.type === "INBOX") {
        if (!data.startDate || !data.endDate || "path" in data)
          throw new Error("INBOX needs startDate and endDate only");
      } else if (data.type !== "FILE" || !data.path || "startDate" in data || "endDate" in data)
        throw new Error("FILE needs an uploaded path");
      break;
    case "survey-responses":
      if (data.ratingType !== "positive" && data.ratingType !== "negative")
        throw new Error("Invalid ratingType");
      data.pageNum ??= 1;
      data.pageSize = 10;
      break;
  }
}

export async function runPageReport(client: SolveaClient, action: string, args: string[]) {
  const spec = pageReports[action];
  if (spec.confirm) {
    requireFlag(args, "--confirm-report", action);
    if (flag(args, "--dry-run")) throw new Error("Cannot execute a report task in dry-run mode");
  }
  const data = await jsonData(args, false);
  const required = spec.required.split(" ").filter(Boolean);
  const allowed = new Set([...required, ...(spec.optional?.split(" ") ?? [])]);
  for (const key of Object.keys(data))
    if (!allowed.has(key)) throw new Error(`Unsupported field ${key}`);
  for (const key of required)
    if (data[key] == null || data[key] === "") throw new Error(`Missing ${key}`);
  pageFilters(action, data);
  const path = spec.path.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = data[key];
    if (
      (typeof value !== "string" && !Number.isSafeInteger(value)) ||
      [".", ".."].includes(String(value)) ||
      String(value).includes("/")
    )
      throw new Error(`Invalid ${key}`);
    if (action !== "customer-satisfaction-export") delete data[key];
    return encodeURIComponent(String(value));
  });
  const query =
    spec.method === "GET" ? (data as Record<string, string | number | boolean>) : undefined;
  return client.request(spec.method, path, query ? undefined : data, query, undefined, 1, "error");
}

const surveyFilters =
  "surveyTemplateId surveyVersionId surveyAnswerFilters teamIdList agentIdList includeAiAssignee channelIdList supportEmailIdList channelList platformList slaPolicyIdList slaMetricTypeList groupField dimensionType dateGrain";

export const pageReports: Record<string, PageReport> = {
  performance: {
    method: "POST",
    path: "/api_v2/as_bot/api/performance-snapshots/query",
    required: "startTime endTime timezone",
    optional: "replyAgentQueryType teamIdList agentIdList channelList",
  },
  "performance-status": {
    method: "GET",
    path: "/api_v2/as_bot/api/performance-snapshots/refresh",
    required: "",
  },
  "performance-refresh": {
    method: "POST",
    path: "/api_v2/as_bot/api/performance-snapshots/refresh",
    required: "timezone",
    confirm: true,
  },
  "performance-export": {
    method: "POST",
    path: "/api_v2/as_bot/api/performance-snapshots/export",
    required: "startTime endTime timezone exportColumns exportScopeSummary exportLabels",
    optional: "replyAgentQueryType teamIdList agentIdList channelList",
    confirm: true,
  },
  "new-ticket-export": {
    method: "POST",
    path: "/api_v2/tars/api/ticket-report/new-data/export",
    required: "startTime endTime timezone dateType queryMetrics dataType",
    optional: "channelList agentIdList supportEmailIdList platformList channelIdList marketList",
    confirm: true,
  },
  complaints: {
    method: "GET",
    path: "/api_v2/tars/api/email-complaints/report",
    required: "start end",
  },
  "complaint-list": {
    method: "GET",
    path: "/api_v2/tars/api/email-complaints",
    required: "",
    optional: "start end supportEmailId responseId source page pageSize",
  },
  "complaint-detail": {
    method: "GET",
    path: "/api_v2/tars/api/email-complaints/{id}",
    required: "id",
  },
  "complaint-responses": {
    method: "GET",
    path: "/api_v2/tars/api/email-complaints/tickets/{ticketNumber}/responses",
    required: "ticketNumber",
  },
  "customer-satisfaction": {
    method: "POST",
    path: "/api_v2/as_bot/statement/customer-satisfaction/summary",
    required: "projectId beginTimestamp endTimestamp timeOffset",
    optional: "botId touchPoint firstIntentId agentId dateUnit",
  },
  "customer-satisfaction-list": {
    method: "POST",
    path: "/api_v2/as_bot/statement/customer-satisfaction/message",
    required: "projectId beginTimestamp endTimestamp timeOffset",
    optional: "botId touchPoint firstIntentId agentId dateUnit page size satisfied",
  },
  "customer-satisfaction-export": {
    method: "POST",
    path: "/api_v2/gpt/label/project/{projectId}/download/message/customer-satisfaction",
    required: "projectId beginTimestamp endTimestamp timeOffset",
    optional: "botId touchPoint firstIntentId agentId dateUnit satisfied",
    confirm: true,
  },
  "voice-overview": {
    method: "POST",
    path: "/api_v2/as_bot/voice-report/overview",
    required: "projectId beginTimestamp endTimestamp timeOffset",
  },
  "voc-distribution": {
    method: "POST",
    path: "/api_v2/gpt/ai-tag/classify/distribution",
    required: "projectId startTime endTime",
    optional: "l1TagId l2TagId l3TagId l4TagId",
  },
  "voc-reports": {
    method: "POST",
    path: "/api_v2/gpt/api/voc/reports/list",
    required: "projectId",
    optional: "page size",
  },
  "voc-detail": { method: "POST", path: "/api_v2/gpt/api/voc/reports/detail", required: "id" },
  "voc-config": { method: "POST", path: "/api_v2/gpt/voc/config/get", required: "projectId" },
  "voc-config-save": {
    method: "POST",
    path: "/api_v2/gpt/voc/config/save",
    required: "projectId useNewTag generateReport",
    confirm: true,
  },
  "voc-build": {
    method: "POST",
    path: "/api_v2/gpt/voc/config/build-latest",
    required: "projectId startTime endTime",
    confirm: true,
  },
  "tag-monitor": {
    method: "GET",
    path: "/api_v2/gpt/label/project/{projectId}/getMonitor",
    required: "projectId",
  },
  "tag-monitor-set": {
    method: "GET",
    path: "/api_v2/gpt/label/project/{projectId}/updateMonitor",
    required: "projectId isMonitor",
    confirm: true,
  },
  "tag-test": {
    method: "POST",
    path: "/api_v2/gpt/label/project/{projectId}/analysis",
    required: "projectId type",
    optional: "startDate endDate path treeId",
    confirm: true,
  },
  "survey-options": {
    method: "GET",
    path: "/api_v2/as_bot/api/rpt-dashboard/support/satisfaction/options",
    required: "",
  },
  "survey-metrics": {
    method: "POST",
    path: "/api_v2/as_bot/api/rpt-dashboard/support/satisfaction/metrics",
    required: "startDate endDate timeZone",
    optional: surveyFilters,
  },
  "survey-chart": {
    method: "POST",
    path: "/api_v2/as_bot/api/rpt-dashboard/support/satisfaction/metrics/charts/{chartKey}",
    required: "startDate endDate timeZone chartKey",
    optional: surveyFilters,
  },
  "survey-responses": {
    method: "POST",
    path: "/api_v2/as_bot/api/rpt-dashboard/support/satisfaction/responses/page",
    required: "startDate endDate timeZone ratingType",
    optional: surveyFilters + " pageNum",
  },
  "survey-detail": {
    method: "GET",
    path: "/api_v2/as_bot/api/rpt-dashboard/support/satisfaction/tickets/{ticketId}/response",
    required: "ticketId",
    optional: "expectedSubmittedAt expectedScore responseId responseUpdatedAt",
  },
};
