// The activity tool, shared by every host (desktop runtime, cloud tasks): `steps`, a task's step
// checklist.
// Claude Code tasks use their own TaskCreate / TaskUpdate instead of `steps`, read from their stream.
import type { StepOp } from "@stella/contracts/backend/activity";

export const STEPS_TOOL_NAME = "steps";

export const STEPS_TOOL_DESCRIPTION =
  "Your step checklist, shown live to the user under this task. For work of 3+ steps, call once with `plan` (3–6 short steps); at each step's end call with `done` (its number) and a ≤12-word `outcome`, alongside your next action. `skip` drops a step; a new `plan` replaces the list and keeps finished steps. Skip it for one-shot work.";

export const STEPS_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    plan: {
      type: "array",
      description: "The steps, in order (replaces the list).",
      items: {
        type: "object",
        properties: {
          subject: { type: "string", description: "Imperative, e.g. \"Run the tests\"." },
          activeForm: { type: "string", description: "While running, e.g. \"Running the tests\"." },
        },
        required: ["subject"],
      },
    },
    done: { type: "integer", description: "Number (1-based) of the step just finished." },
    outcome: { type: "string", description: "With `done`: what it found or produced, ≤12 words; never just that the step finished." },
    skip: { type: "integer", description: "Number (1-based) of a step no longer needed." },
  },
};

/** A `steps` call's arguments as ops: a new plan first, then skips and the finished step. */
export const stepsArgsToOps = (args: Record<string, unknown>): StepOp[] | { error: string } => {
  // Claude Code's own task tools, read by the host into ops (never offered to a model).
  if (Array.isArray(args.ops)) return args.ops as StepOp[];
  const ops: StepOp[] = [];
  if (Array.isArray(args.plan)) {
    ops.push({
      plan: args.plan.map((entry) =>
        typeof entry === "string"
          ? { subject: entry }
          : {
              subject: String((entry as Record<string, unknown>)?.subject ?? ""),
              ...(typeof (entry as Record<string, unknown>)?.activeForm === "string"
                ? { activeForm: (entry as Record<string, unknown>).activeForm as string }
                : {}),
            },
      ),
    });
  }
  if (typeof args.skip === "number") ops.push({ skip: args.skip });
  if (typeof args.done === "number") {
    ops.push({ done: args.done, ...(typeof args.outcome === "string" ? { outcome: args.outcome } : {}) });
  }
  return ops.length > 0 ? ops : { error: "Give `plan`, `done` or `skip`." };
};

/** What a `steps` call answers: short, so it costs almost nothing. */
export const stepsResultText = (steps: ReadonlyArray<{ subject: string; status: string }>): string => {
  const done = steps.filter((step) => step.status === "done").length;
  const total = steps.filter((step) => step.status !== "skipped").length;
  const current = steps.findIndex((step) => step.status === "in_progress");
  return current >= 0 ? `${done}/${total} done; now step ${current + 1}: ${steps[current]!.subject}` : `${done}/${total} done.`;
};
