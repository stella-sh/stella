import Link from "next/link";
import { MODEL_STRIP_LABELS, type ModelStripLabels } from "./model-strip-labels";
import s from "./model-strip.module.css";

export type ModelId = "claude" | "gemini" | "chatgpt";

const MODELS: { id: ModelId; name: string; logo: string }[] = [
  { id: "claude", name: "Claude", logo: "/landing/logos/claude-mark.svg" },
  { id: "gemini", name: "Gemini", logo: "/landing/logos/gemini.svg" },
  { id: "chatgpt", name: "ChatGPT", logo: "/landing/logos/chatgpt.svg" },
];

function ModelList({
  recommended,
  className,
  labels = MODEL_STRIP_LABELS,
}: {
  recommended?: ModelId;
  className?: string;
  labels?: ModelStripLabels;
}) {
  return (
    <ul className={`${s.list} ${className ?? ""}`}>
      {MODELS.map((m) => (
        <li key={m.id} className={s.model} data-on={m.id === recommended ? "1" : undefined}>
          <span className={s.logo} style={{ ["--logo" as string]: `url(${m.logo})` }} aria-hidden="true" />
          <span className={s.name}>{m.name}</span>
          {m.id === recommended ? <span className={s.pick}>{labels.recommended}</span> : null}
        </li>
      ))}
    </ul>
  );
}

export function ModelStrip({
  recommended,
  className,
  labels = MODEL_STRIP_LABELS,
}: {
  recommended?: ModelId;
  className?: string;
  labels?: ModelStripLabels;
}) {
  return (
    <div className={`${s.strip} ${className ?? ""}`}>
      <span className={s.label}>{labels.runsOn}</span>
      <ModelList recommended={recommended} labels={labels} />
    </div>
  );
}

const PLAN_BODY = "Jobs like this go best on a top model. Sign in with the plan you already pay for, at no extra cost.";

export function PlanCallout({
  recommended,
  body = PLAN_BODY,
  className,
}: {
  recommended?: ModelId;
  body?: string;
  className?: string;
}) {
  return (
    <div className={`${s.plan} ${className ?? ""}`}>
      <p className={s.planTitle}>Runs on your Claude, Gemini or ChatGPT plan.</p>
      <p className={s.planBody}>{body}</p>
      <ModelList recommended={recommended} className={s.planList} />
      <p className={s.planNone}>
        No plan? <Link href="/pricing#ai">Free options</Link> work too: a Gemini key from Google, OpenRouter&rsquo;s free models or a local model.
      </p>
    </div>
  );
}
