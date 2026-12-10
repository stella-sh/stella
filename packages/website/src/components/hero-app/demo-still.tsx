import { chatItems, type DemoStep } from "@/lib/demo";
import { AppRowView } from "./rows";
import type { AppRow } from "./script";
import t from "./app-theme.generated.module.css";
import s from "./hero-app.module.css";
import st from "./demo-still.module.css";

/** A guide card's thumbnail: the ask and Stella's last reply, as the app draws them. */
export function DemoStill({ steps, theme = "light" }: { steps: DemoStep[]; theme?: "light" | "dark" }) {
  const items = chatItems(steps);
  const user = items.find((item) => item.kind === "user");
  const reply = items.findLast((item) => item.kind === "assistant");
  const rows: AppRow[] = [];
  if (user?.kind === "user") rows.push({ kind: "user", text: user.text });
  if (reply?.kind === "assistant") rows.push({ kind: "assistant", text: reply.text, ...(reply.files?.length ? { files: reply.files } : {}) });
  return (
    <div className={`${st.still} ${t[theme]}`} data-demo-still="" aria-hidden="true">
      <div className={st.column} data-demo-still-column="">
        {rows.map((row, i) => (
          <div key={i} className={s.row} data-kind={row.kind === "user" ? "user" : "assistant"} data-gap={i ? "20" : undefined}>
            <AppRowView row={row} />
          </div>
        ))}
      </div>
    </div>
  );
}