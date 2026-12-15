import { decodeHTML } from "entities";
import type { Row } from "./metrics.js";

function pick(row: Row, fields: string[]) {
  return Object.fromEntries(
    fields.filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]]),
  );
}
function runSummary(raw: unknown) {
  const events = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!Array.isArray(events)) throw new Error("Invalid chatflow run");
  return events.map((event) => {
    const data = event.eventData ?? {};
    const summary: Row = {
      event: event.event,
      ...pick(data, [
        "node_id",
        "node_title",
        "node_type",
        "status",
        "out_handle",
        "output_handle",
        "flow_id",
        "flow_version",
        "error",
        "goto",
      ]),
    };
    for (const [field, limit] of [
      ["inputs", 1500],
      ["outputs", 4000],
    ] as const) {
      const v = data[field];
      if (v == null) continue;
      if (JSON.stringify(v).length <= limit) {
        summary[field] = v;
        continue;
      }
      const detail =
        typeof v === "object"
          ? pick(v, [
              "reason",
              "error",
              "status",
              "matched_case_id",
              "intent_result",
              "success",
              "code",
              "output_handle",
              "goto",
            ])
          : {};
      summary[field] = {
        omittedLargeFields: true,
        availableInRawDetail: true,
        ...Object.fromEntries(
          Object.entries(detail).filter(([, value]) => JSON.stringify(value).length <= limit),
        ),
      };
    }
    return summary;
  });
}
export function diagnosticView(detail: Row, agentId: string) {
  return {
    chatId: String(detail.chatId),
    targetAgentId: agentId,
    messages: detail.messages.map((message: Row) => {
      const item = pick(message, [
        "id",
        "role",
        "messageRole",
        "turn",
        "content",
        "type",
        "handoff",
        "reason",
        "reasonList",
        "reasonDesc",
        "reasonsDescList",
      ]);
      if (typeof item.content === "string" && item.content.includes("<"))
        item.content = decodeHTML(
          item.content
            .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
            .replace(/<[^>]+>/g, " "),
        ).trim();
      const context = message.context ?? {},
        ext = context.ext ?? {};
      if (String(ext.invoke_agent_id ?? agentId) === agentId) {
        const view = pick(ext, [
          "invoke_agent_id",
          "invoke_agent_type",
          "invoke_agent_name",
          "chatflow_run_info",
          "graph_finished",
          "agent_transfer_tool_name",
          "agent_transfer_arguments",
          "agent_transfer_tool_reason",
        ]);
        if (view.chatflow_run_info != null)
          view.chatflow_run_info = runSummary(view.chatflow_run_info);
        const metadata = pick(context.metadata ?? {}, [
          "ai_fields",
          "__active_flow_version",
          "real_time_inspection_tags",
        ]);
        item.context = {
          ...pick(context, ["strategyAction", "strategyId", "strategyName", "toolCalls"]),
          ext: view,
          metadata:
            JSON.stringify(metadata).length <= 4000
              ? metadata
              : {
                  availableInRawDetail: true,
                  __active_flow_version: metadata.__active_flow_version,
                },
        };
      }
      return item;
    }),
  };
}
