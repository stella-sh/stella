import { useEffect, useId, useRef, useState } from "react";
import { rune } from "@/chat/engine";
import { useT } from "@/shared/i18n";
import { look, radius, useTokens } from "@/theme";

/**
 * A row's name as a field while it is renamed, its name selected without the extension. Enter or leaving the field
 * keeps the new name, Escape the old one.
 */
export function RenameField({ name, folder, text, onDone }: { name: string; folder: boolean; text: ReturnType<typeof look>; onDone: (name: string | null) => void }) {
  const tk = useTokens();
  const t = useT();
  const id = `rename:${useId()}`;
  const [value, setValue] = useState(name);
  const done = useRef(false);
  const finish = (next: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(next);
  };
  useEffect(() => {
    const dot = folder ? -1 : name.lastIndexOf(".");
    void rune().input.select(id, 0, dot > 0 ? dot : name.length);
  }, [folder, id, name]);
  return (
    <row grow={1} minW={0} h={24} px={5} align="center" radius={radius.sm} fill={tk.c.background} border={tk.c.interactive}>
      <input
        id={id}
        autoFocus
        grow={1}
        minW={0}
        {...text}
        color={tk.c.textStrong}
        label={t("contextMenu.rename")}
        spellcheck={false}
        value={value}
        keys={["Escape"]}
        onInput={setValue}
        onSubmit={() => finish(value)}
        onKey={() => finish(null)}
        onFocus={(focused) => {
          if (!focused) finish(value);
        }}
      />
    </row>
  );
}