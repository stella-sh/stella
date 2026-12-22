import { useState, useSyncExternalStore } from "react";
import type { TogetherPerson } from "@stella/contracts/backend/together";
import type { TogetherRoom, TogetherSnapshot } from "@stella/views/together";
import { useT } from "@/shared/i18n";
import { Button, Popover, TextField } from "../kit";
import { fixed, fontSize, look, useTokens } from "../theme";
import { stellaMark } from "../theme/brand";

const NAME = look(fontSize.sm, 500);
const INITIAL = look(fontSize.xs, 600);
const FACE = 22;
const [, SKY, BLUE, VIOLET, PINK] = stellaMark.aurora;
const FACE_COLORS = [SKY, VIOLET, PINK, BLUE] as const;
const MAX_SHOWN = 5;
const NAME_MAX = 24;

const EMPTY: TogetherSnapshot = { connection: "connecting", you: null, people: [] };
const noSubscription = () => () => undefined;

export const useTogetherSnapshot = (room: TogetherRoom | null): TogetherSnapshot =>
  useSyncExternalStore(room?.subscribe ?? noSubscription, room?.snapshot ?? (() => EMPTY));

export const personColor = (n: number): string => FACE_COLORS[n % FACE_COLORS.length]!;

export function Face({ color, letter, size = FACE }: { color: string; letter?: string; size?: number }) {
  return (
    <box w={size} h={size} radius={size / 2} fill={color} center shrink={false}>
      {letter ? (
        <text {...INITIAL} color={fixed.white}>
          {letter}
        </text>
      ) : null}
    </box>
  );
}

function RenameSelf({ id, name, onRename }: { id: string; name: string | null; onRename: (name: string) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(name ?? "");
  const save = () => {
    const next = draft.trim();
    if (next) onRename(next);
    setOpen(false);
  };
  return (
    <Popover
      id={id}
      open={open}
      onOpenChange={(next) => {
        if (next) setDraft(name ?? "");
        setOpen(next);
      }}
      align="start"
      sideOffset={6}
      width={260}
      trigger={(p) => (
        <Button id={p.id} variant="ghost" size="sm" onPress={p.toggle}>
          {name ?? t("shell.display.viewShare.addName")}
        </Button>
      )}
    >
      <row gap={8} align="center">
        <col grow={1} minW={0}>
          <TextField id={`${id}-name`} label={t("shell.display.viewShare.addName")} hideLabel value={draft} maxLength={NAME_MAX} autoFocus onValueChange={setDraft} onSubmit={save} />
        </col>
        <Button id={`${id}-save`} variant="primary" onPress={save}>
          {t("common.save")}
        </Button>
      </row>
    </Popover>
  );
}

/** Who has the App open right now. */
export function TogetherPeople({ id, snapshot, onRename }: { id: string; snapshot: TogetherSnapshot; onRename?: (name: string) => void }) {
  const t = useT();
  const tk = useTokens();
  const mine = (person: TogetherPerson) => person.id === snapshot.you || (!onRename && person.host);
  const people = [...snapshot.people].sort((a, b) => Number(mine(b)) - Number(mine(a)) || a.n - b.n);
  const labelOf = (person: TogetherPerson) =>
    mine(person) ? t("shell.display.viewShare.you") : person.host ? t("shell.display.viewShare.owner") : (person.name ?? t("shell.display.viewShare.guest", { n: person.n }));
  if (snapshot.connection === "lost") {
    return (
      <text {...NAME} color={tk.c.textWeak} nowrap truncate>
        {t("shell.display.viewShare.reconnecting")}
      </text>
    );
  }
  const shown = people.slice(0, MAX_SHOWN);
  return (
    <row id={id} role="list" align="center" gap={12} minW={0}>
      {shown.map((person) => {
        const label = labelOf(person);
        const letter = [...(person.name ?? (person.host ? label : String(person.n)))][0]?.toUpperCase();
        return (
          <row key={person.id} role="listitem" align="center" gap={6} minW={0}>
            <Face color={personColor(person.n)} letter={letter} />
            {onRename && person.id === snapshot.you ? (
              <RenameSelf id={`${id}-me`} name={person.name} onRename={onRename} />
            ) : (
              <text {...NAME} color={tk.c.textBase} nowrap truncate>
                {label}
              </text>
            )}
          </row>
        );
      })}
      {people.length > shown.length ? (
        <text {...NAME} color={tk.c.textWeak} nowrap>{`+${people.length - shown.length}`}</text>
      ) : null}
    </row>
  );
}
