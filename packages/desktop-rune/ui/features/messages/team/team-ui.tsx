import { memo, useCallback, useMemo, useState, type ReactNode } from "react";
import type { SocialPerson, SocialRole } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { Button, Checkbox, Icon, Icons, TextField } from "../../../kit";
import { fontSize, look, mixOklch, radius, useTokens } from "../../../theme";
import { PersonAvatar } from "../PersonAvatar";
import { errorText } from "./team-admin";
import { handleText } from "../person-name";

export const LABEL = look(fontSize.sm, 600, { lh: 1.4 });
export const BODY = look(fontSize.sm, 400, { lh: 1.45 });
export const NAME = look(fontSize.base, 600, { lh: 1.3 });
export const META = look(fontSize.xs, 400, { lh: 1.35 });
export const SECTION = look(fontSize.xs, 600, { lh: 1.3, em: 0.01 });

export const useCardFill = () => {
  const tk = useTokens();
  return mixOklch(tk.c.foreground, tk.dark ? 5 : 3.5, "transparent");
};

export const useRowHover = () => {
  const tk = useTokens();
  return mixOklch(tk.c.foreground, tk.dark ? 6 : 4.5, "transparent");
};

/** Runs one action at a time and keeps its error for the dialog to show. */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async (key: string, action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(key);
    setError(null);
    try {
      await action();
      return true;
    } catch (cause) {
      setError(errorText(cause));
      return false;
    } finally {
      setBusy(null);
    }
  }, []);
  return { busy, error, setError, run };
}

export function ErrorLine({ error }: { error: string | null }) {
  const tk = useTokens();
  if (!error) return null;
  return (
    <text {...BODY} color={tk.c.destructive} w="full" role="alert">
      {error}
    </text>
  );
}

export function FieldLabel({ children, trailing }: { children: ReactNode; trailing?: ReactNode }) {
  const tk = useTokens();
  return (
    <row w="full" align="center" justify="between" gap={8}>
      <text {...LABEL} color={tk.c.textStrong}>
        {children}
      </text>
      {trailing}
    </row>
  );
}

export function SectionLabel({ children, trailing }: { children: ReactNode; trailing?: ReactNode }) {
  const tk = useTokens();
  return (
    <row w="full" h={28} align="center" justify="between" gap={8} shrink={false}>
      <text {...SECTION} color={tk.c.textWeaker} nowrap>
        {children}
      </text>
      {trailing}
    </row>
  );
}

export function Hairline() {
  const tk = useTokens();
  return <box w="full" h={1} fill={tk.c.borderWeak} shrink={false} />;
}

export function RoleBadge({ role }: { role: SocialRole }) {
  const t = useT();
  const tk = useTokens();
  if (role === "member") return null;
  const owner = role === "owner";
  return (
    <box h={18} px={6} center radius={radius.full} fill={owner ? mixOklch(tk.c.primary, tk.dark ? 22 : 14, "transparent") : mixOklch(tk.c.foreground, tk.dark ? 10 : 7, "transparent")} shrink={false}>
      <text {...META} weight={600} color={owner ? tk.c.primary : tk.c.textBase} nowrap>
        {owner ? t("messages.team.roles.owner") : t("messages.team.roles.admin")}
      </text>
    </box>
  );
}

/** One person: picture, name and @handle, with whatever the row offers on the right. */
export const PersonRow = memo(function PersonRow({ id, person, badge, note, trailing, onPress, selected }: { id: string; person: SocialPerson; badge?: ReactNode; note?: string; trailing?: ReactNode; onPress?: () => void; selected?: boolean }) {
  const tk = useTokens();
  const hover = useRowHover();
  return (
    <row
      id={id}
      role={onPress ? "button" : undefined}
      focusable={onPress ? true : undefined}
      selected={selected}
      label={onPress ? person.name : undefined}
      w="full"
      minH={48}
      px={10}
      py={6}
      gap={10}
      align="center"
      radius={radius.lg}
      hover={hover}
      hoverGroup
      focusRing={onPress ? { width: 2, offset: 0, color: tk.c.ring, radius: radius.lg } : undefined}
      onPress={onPress}
    >
      <PersonAvatar id={person.id} name={person.name} src={person.avatarUrl} size={32} presence={person.presence} ring={tk.c.overlayTop} />
      <col grow={1} shrink minW={0}>
        <row w="full" gap={6} align="center">
          <text {...NAME} weight={550} color={tk.c.textStrong} shrink minW={0} nowrap truncate>
            {person.name}
          </text>
          {badge}
        </row>
        <text {...BODY} color={tk.c.textWeak} nowrap truncate>
          {note ?? handleText(person.handle)}
        </text>
      </col>
      {trailing}
    </row>
  );
});

export function SearchField({ id, value, onValueChange, placeholder, autoFocus }: { id: string; value: string; onValueChange: (value: string) => void; placeholder: string; autoFocus?: boolean }) {
  return <TextField id={id} value={value} placeholder={placeholder} label={placeholder} hideLabel icon={Icons.stella.Search} autoFocus={autoFocus} onValueChange={onValueChange} />;
}

export const matchesPerson = (person: Pick<SocialPerson, "name" | "handle">, query: string): boolean => {
  const q = query.trim().replace(/^@/u, "").toLowerCase();
  if (!q) return true;
  return person.name.toLowerCase().includes(q) || person.handle.toLowerCase().includes(q);
};

/** Lowercase, words joined by dashes, only what a channel name may hold. */
export function CopyField({ id, value, placeholder }: { id: string; value: string | null; placeholder?: string }) {
  const t = useT();
  const tk = useTokens();
  const card = useCardFill();
  const [copied, setCopied] = useState(false);
  return (
    <row w="full" gap={8} align="center" h={36} pl={12} pr={4} radius={radius.lg} fill={card} border={tk.c.borderWeak}>
      <text {...BODY} size={fontSize.base} color={value ? tk.c.textBase : tk.c.textWeaker} grow={1} minW={0} nowrap truncate selectable>
        {value ?? placeholder ?? ""}
      </text>
      <Button
        id={id}
        variant="ghost"
        size="sm"
        disabled={!value}
        icon={copied ? Icons.stella.Check : Icons.stella.Copy}
        onPress={() => {
          if (!value) return;
          void copyTextToClipboard(value).then((ok) => {
            if (!ok) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
          });
        }}
      >
        {copied ? t("messages.team.copied") : t("messages.team.copyLink")}
      </Button>
    </row>
  );
}

/** Pick people from a list, with a search field and the chosen ones counted. */
export function PeoplePicker({ id, people, selected, onToggle, max, empty, autoFocus, notes }: { id: string; people: SocialPerson[]; selected: ReadonlySet<string>; onToggle: (personId: string) => void; max?: number; empty: string; autoFocus?: boolean; notes?: ReadonlyMap<string, string> }) {
  const t = useT();
  const tk = useTokens();
  const [query, setQuery] = useState("");
  const shown = useMemo(() => people.filter((p) => matchesPerson(p, query)), [people, query]);
  const full = max !== undefined && selected.size >= max;
  return (
    <col w="full" gap={8} grow={1} minH={0}>
      <SearchField id={`${id}-search`} value={query} onValueChange={setQuery} placeholder={t("messages.team.searchPeople")} autoFocus={autoFocus} />
      <col w="full" grow={1} minH={0} scrollY gap={1} mx={-10} px={0}>
        {shown.length === 0 ? (
          <text {...BODY} color={tk.c.textWeak} px={10} py={10}>
            {people.length === 0 ? empty : t("messages.team.noMatches")}
          </text>
        ) : (
          shown.map((person) => {
            const on = selected.has(person.id);
            const off = !on && full;
            return (
              <PersonRow
                key={person.id}
                id={`${id}-person-${person.handle}`}
                person={person}
                note={notes?.get(person.id)}
                selected={on}
                onPress={off ? undefined : () => onToggle(person.id)}
                trailing={<Checkbox checked={on} disabled={off} label={person.name} hideLabel onCheckedChange={() => onToggle(person.id)} />}
              />
            );
          })
        )}
      </col>
    </col>
  );
}

export function EmptyLine({ children }: { children: ReactNode }) {
  const tk = useTokens();
  return (
    <row w="full" py={18} justify="center">
      <text {...BODY} color={tk.c.textWeak}>
        {children}
      </text>
    </row>
  );
}

export function LockNote({ children }: { children: ReactNode }) {
  const tk = useTokens();
  return (
    <row w="full" gap={6} align="center">
      <Icon icon={Icons.stella.Lock} size={13} color={tk.c.textWeaker} />
      <text {...BODY} color={tk.c.textWeak} shrink>
        {children}
      </text>
    </row>
  );
}
/** People an add couldn't take: one plain line each, never a reason (a block must stay deniable). */
export function NotAddedLine({ names }: { names: readonly string[] }) {
  const tk = useTokens();
  const t = useT();
  if (names.length === 0) return null;
  return (
    <col w="full" gap={2} role="status">
      {names.map((name, i) => (
        <text key={`${name}-${i}`} {...BODY} color={tk.c.textWeak} w="full">
          {t("messages.team.cantAdd", { name })}
        </text>
      ))}
    </col>
  );
}
