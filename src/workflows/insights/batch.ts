import { z } from "zod";
import { categories } from "./metrics.js";

const id = z.string().trim().min(1);
const missing = z.array(z.strictObject({ target: id, reason: id }));
const strategyKey = z.strictObject({ dimension: z.enum(["intent", "channel"]), target: id });
const reasonKey = z.strictObject({
  category: z.enum(["RISK_CONTROL", "LACK_OF_KNOWLEDGE", "TRANSFER_TO_HUMAN_BY_CHATFLOW"]),
  reasonKey: id,
});
const batch = z.discriminatedUnion("role", [
  z.strictObject({
    role: z.literal("insights-classification"),
    agentIds: z.array(id),
    items: z.array(
      z.strictObject({ agentId: id, category: z.enum(categories as [string, ...string[]]) }),
    ),
    missing,
  }),
  z.strictObject({
    role: z.literal("insights-strategy"),
    targets: z.array(strategyKey),
    items: z.array(
      strategyKey.extend({
        reason: id,
        suggestion: id,
        evidenceIds: z.array(id).min(1),
        priority: z.enum(["P0", "P1"]).nullable(),
        kind: z.enum(["CONFIGURE_STRATEGY", "BUILD_AGENT", "TEMPLATE_REPLY"]).nullable(),
      }),
    ),
    missing,
  }),
  z.strictObject({
    role: z.literal("insights-evidence"),
    agentId: id,
    result: z.strictObject({
      agentId: id,
      manifestPath: id.nullable(),
      graphPath: id.nullable(),
      missing,
    }),
  }),
  z.strictObject({
    role: z.literal("insights-reasons"),
    agentId: id,
    reasons: z.array(reasonKey).min(1).max(5),
    result: z.strictObject({
      agentId: id,
      items: z.array(
        reasonKey.extend({
          displayReason: id.nullable(),
          graphAnalysis: id,
          analysis: id,
          suggestion: id,
        }),
      ),
      missing,
    }),
  }),
]);
function coverage(expected: string[], done: string[], unavailable: string[]) {
  const received = [...done, ...unavailable];
  if (
    new Set(expected).size !== expected.length ||
    new Set(received).size !== received.length ||
    received.length !== expected.length ||
    received.some((k) => !expected.includes(k))
  )
    throw new Error("Batch coverage mismatch: " + expected.join(", "));
}
export function validateBatch(input: unknown) {
  const b = batch.parse(input);
  if (b.role === "insights-classification")
    coverage(
      b.agentIds,
      b.items.map((i) => i.agentId),
      b.missing.map((m) => m.target),
    );
  if (b.role === "insights-strategy") {
    const key = (v: z.infer<typeof strategyKey>) => v.dimension + ":" + v.target;
    coverage(
      b.targets.map(key),
      b.items.map(key),
      b.missing.map((m) => m.target),
    );
  }
  if (b.role === "insights-evidence" || b.role === "insights-reasons") {
    if (b.agentId !== b.result.agentId)
      throw new Error("Assigned agent does not match batch result");
    if (b.role === "insights-evidence" && !b.result.manifestPath && !b.result.missing.length)
      throw new Error("Evidence batch requires a manifest or a missing target");
    if (b.role === "insights-reasons") {
      const key = (v: z.infer<typeof reasonKey>) => v.category + ":" + v.reasonKey;
      coverage(
        b.reasons.map(key),
        b.result.items.map(key),
        b.result.missing.map((m) => m.target),
      );
    }
  }
  return {
    role: b.role,
    status: "validated",
    missing: "result" in b ? b.result.missing : b.missing,
  };
}
