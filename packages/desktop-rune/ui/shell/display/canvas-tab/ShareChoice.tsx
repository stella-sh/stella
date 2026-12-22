import type { ReactNode } from "react";
import { useT } from "@/shared/i18n";
import { IconButton, Icons } from "../../../kit";
import { fontSize, look, mixOklch, radius, useTokens } from "../../../theme";
import { Face, personColor } from "../../../views/Together";
import type { ShareControl } from "./CanvasShareBar";

const TITLE = look(fontSize.base, 600, { lh: 1.4 });
const HINT = look(fontSize.sm, 400, { lh: 1.4 });
const PICTURE_W = 84;
const PICTURE_H = 56;
const PERSON = 18;
const ME = personColor(0);
const THEM = personColor(1);

function Sheet({ x, y, w, h, ticks }: { x: number; y: number; w: number; h: number; ticks: readonly (string | null)[] }) {
  const { c } = useTokens();
  return (
    <col absolute={{ left: x, top: y }} w={w} h={h} radius={radius.xs} fill={c.background} border={c.borderStrong} borderWidth={1} px={5} justify="center" gap={5}>
      {ticks.map((tick, index) => (
        <row key={index} align="center" gap={4}>
          <box w={6} h={6} {...(tick ? { fill: tick } : { border: c.borderStrong, borderWidth: 1 })} />
          <box grow={1} h={2} radius={radius.full} fill={c.borderStrong} />
        </row>
      ))}
    </col>
  );
}

const At = ({ x, y, children }: { x: number; y: number; children: ReactNode }) => <box absolute={{ left: x, top: y }}>{children}</box>;

/** One sheet, both people on it, both their ticks in it. */
const TogetherPicture = () => (
  <box w={PICTURE_W} h={PICTURE_H} shrink={false}>
    <Sheet x={17} y={4} w={50} h={44} ticks={[ME, THEM, null]} />
    <At x={6} y={34}>
      <Face color={ME} size={PERSON} />
    </At>
    <At x={60} y={34}>
      <Face color={THEM} size={PERSON} />
    </At>
  </box>
);

/** Two sheets, one person each, each with their own tick. */
const CopyPicture = () => (
  <box w={PICTURE_W} h={PICTURE_H} shrink={false}>
    <Sheet x={2} y={4} w={34} h={34} ticks={[ME, null]} />
    <Sheet x={48} y={4} w={34} h={34} ticks={[null, THEM]} />
    <At x={10} y={36}>
      <Face color={ME} size={PERSON} />
    </At>
    <At x={56} y={36}>
      <Face color={THEM} size={PERSON} />
    </At>
  </box>
);

function Choice({ id, title, hint, picture, control, disabled = false }: { id: string; title: string; hint: string; picture: ReactNode; control: ShareControl; disabled?: boolean }) {
  const t = useT();
  const tk = useTokens();
  const on = control.status === "public";
  const blocked = disabled || control.busy || control.status === "loading";
  return (
    <row w="full" align="center" radius={radius.lg} {...(blocked ? {} : { hover: mixOklch(tk.c.foreground, 5, "transparent") })}>
      <row
        id={id}
        role="button"
        label={`${title}. ${hint}`}
        grow={1}
        minW={0}
        align="center"
        gap={14}
        pad={10}
        opacity={disabled ? 0.55 : 1}
        {...(blocked ? { disabled: true } : { onPress: on ? control.copyLink : control.copyPublicLink })}
      >
        {picture}
        <col grow={1} minW={0} gap={2}>
          <text {...TITLE} color={tk.c.textStrong}>
            {title}
          </text>
          <text {...HINT} color={tk.c.textWeak}>
            {hint}
          </text>
        </col>
      </row>
      <row w={68} shrink={false} align="center" justify="end" gap={2} pr={8}>
        {on ? (
          <>
            <IconButton id={`${id}-copy`} size="sm" icon={Icons.stella.Copy} label={t("shell.display.canvasShare.copyLink")} onPress={control.copyLink} />
            <IconButton id={`${id}-stop`} size="sm" icon={Icons.stella.Lock} label={t("shell.display.canvasShare.stopSharing")} disabled={control.busy} busy={control.busy} onPress={control.stopSharing} />
          </>
        ) : disabled ? null : (
          <IconButton id={`${id}-link`} size="sm" icon={Icons.stella.Link} label={t("contextMenu.copyPublicLink")} disabled={blocked} busy={control.busy} onPress={control.copyPublicLink} />
        )}
      </row>
    </row>
  );
}

/** The two ways to share an App, each drawn as what happens to it. */
export function ShareChoice({ id, together, copy, refused }: { id: string; together: ShareControl; copy: ShareControl; refused: boolean }) {
  const t = useT();
  return (
    <col id={id} w="full" gap={2}>
      <Choice
        id={`${id}-together`}
        title={t("shell.display.viewShare.useTogether")}
        hint={t(refused ? "shell.display.viewShare.togetherRefused" : "shell.display.viewShare.useTogetherHint")}
        picture={<TogetherPicture />}
        control={together}
        disabled={refused && together.status !== "public"}
      />
      <Choice id={`${id}-copy-choice`} title={t("shell.display.viewShare.sendCopy")} hint={t("shell.display.viewShare.sendCopyHint")} picture={<CopyPicture />} control={copy} />
    </col>
  );
}