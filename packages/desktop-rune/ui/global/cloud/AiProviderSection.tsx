import { SettingsCard } from "../../settings/parts";
import { BrandIcon, Button, ConfirmDialog, DropdownMenu, Icon, IconButton, Icons, MenuItem, focusRingFor } from "../../kit";
import { useTokens, type Style } from "../../theme";
import { useAiAccounts } from "./ai-accounts.styles";
import { Children, Fragment, isValidElement, useId, useState, type ReactNode } from "react";

function textRuns(children: ReactNode, look: Style): ReactNode[] {
  const out: ReactNode[] = [];
  let run = "";
  const flush = () => {
    if (run) out.push(<text key={`t${out.length}`} {...look} shrink minW={0}>{run}</text>);
    run = "";
  };
  const walk = (nodes: ReactNode) =>
    Children.forEach(nodes, (child) => {
      if (child === null || child === undefined || typeof child === "boolean") return;
      if (typeof child === "string" || typeof child === "number") run += String(child);
      else if (isValidElement(child) && child.type === Fragment) walk((child.props as { children?: ReactNode }).children);
      else {
        flush();
        out.push(child);
      }
    });
  walk(children);
  flush();
  return out;
}
import { SettingsCardTitle } from "../../settings/settings-card-targets";
import { useViewState } from "@/platform/view-state/view-state";

export function AiProviderSection({
  id,
  brand,
  titleKey,
  action,
  children,
  notes,
  details,
  detailsLabel,
}: {
  id: string;
  brand: string;
  titleKey: string;
  action?: ReactNode;
  children: ReactNode;
  notes?: ReactNode;
  details?: ReactNode;
  detailsLabel?: string;
}) {
  const s = useAiAccounts();
  const focusRing = focusRingFor(useTokens());
  const [open, setOpen] = useViewState<boolean>(
    `settings.ai.${id}.open`,
    false,
    (value) => typeof value === "boolean",
  );
  return (
    <SettingsCard>
      <row {...s.aiProviderHead}>
        <row gap={10} align="center" grow={1} shrink minW={0}>
          <BrandIcon brand={brand} size={18} />
          <SettingsCardTitle titleKey={titleKey} variant="provider" flush />
        </row>
        {action ? <row shrink={false} minH={24} align="center">{action}</row> : null}
      </row>
      {children}
      {notes}
      {details && detailsLabel ? (
        <>
          <row role="button" focusable focusRing={focusRing} {...s.aiProviderMore} expanded={open} onPress={() => setOpen(!open)}>
            <box shrink={false} rotate={open ? Math.PI / 2 : 0} motion={s.aiProviderChevron.motion}>
              <Icon icon={Icons.stella.ChevronRight} size={14} color={s.aiProviderMoreText.color} />
            </box>
            <text {...s.aiProviderMoreText}>{detailsLabel}</text>
          </row>
          {open ? <col w="full" {...s.aiProviderDetails}>{textRuns(details, s.aiProviderDetailsText)}</col> : null}
        </>
      ) : null}
    </SettingsCard>
  );
}

export function AiPrimaryAccount({
  name,
  meta,
  status,
  trailing,
  link,
}: {
  name: ReactNode;
  meta?: ReactNode;
  status?: ReactNode;
  trailing?: ReactNode;
  link?: { label: string; onPress: () => void };
}) {
  const s = useAiAccounts();
  return (
    <row {...s.aiPrimary}>
      <col {...s.aiPrimaryText}>
        {typeof name === "string" || typeof name === "number" ? <text w="full" {...s.aiPrimaryName}>{String(name)}</text> : name}
        {meta ? <row w="full" {...s.aiPrimaryMeta}>{textRuns(meta, s.aiPrimaryMetaText)}</row> : null}
      </col>
      {link ? <Button size="sm" variant="ghost" iconRight={Icons.stella.ExternalLink} onPress={link.onPress}>{link.label}</Button> : null}
      {status ? <row shrink={false} {...s.aiPrimaryStatus}>{textRuns(status, s.aiPrimaryMetaText)}</row> : null}
      {trailing}
    </row>
  );
}

export function AiInUse({ label }: { label: string }) {
  const s = useAiAccounts();
  return (
    <row shrink={false} {...s.aiInUse}>
      <box {...s.aiInUseDot} />
      <text {...s.aiInUseText}>{label}</text>
    </row>
  );
}

export function AiNote({ children, action }: { children: ReactNode; action?: ReactNode }) {
  const s = useAiAccounts();
  return (
    <row {...s.aiNote} role="note">
      <col {...s.aiNoteText}>{textRuns(children, s.aiNoteTextLook)}</col>
      {action}
    </row>
  );
}

export function AiDetailsGroup({ label, children }: { label: string; children: ReactNode }) {
  const s = useAiAccounts();
  return (
    <col>
      <text w="full" {...s.aiDetailsGroupLabel}>{label}</text>
      {children}
    </col>
  );
}

export type AiConfirm = { title: string; body?: string; confirmLabel: string };

export type AiMenuItem = { key: string; label: string; onSelect: () => unknown; external?: boolean; confirm?: AiConfirm };

export function AiMoreMenu({ label, items, disabled }: { label: string; items: AiMenuItem[]; disabled?: boolean }) {
  const id = `ai-more-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<{ item: AiMenuItem; confirm: AiConfirm; open: boolean } | null>(null);
  return (
    <>
    <DropdownMenu
      id={id}
      open={open}
      onOpenChange={setOpen}
      align="end"
      sideOffset={6}
      trigger={(trigger) => <IconButton id={trigger.id} icon={Icons.stella.MoreHorizontal} size="sm" label={label} expanded={trigger.open} disabled={disabled} onPress={trigger.toggle} />}
    >
      {items.map((item) => (
        <MenuItem key={item.key} icon={item.external ? Icons.stella.ExternalLink : undefined} destructive={Boolean(item.confirm)} onSelect={() => {
            const confirm = item.confirm;
            if (confirm) setPending({ item, confirm, open: true });
            else void item.onSelect();
          }}>
          {item.label}
        </MenuItem>
      ))}
    </DropdownMenu>
    {pending ? (
      <ConfirmDialog id={`${id}-confirm`} open={pending.open} onOpenChange={(next) => setPending((current) => (current ? { ...current, open: next } : null))} title={pending.confirm.title} body={pending.confirm.body} confirmLabel={pending.confirm.confirmLabel} onConfirm={() => pending.item.onSelect()} />
    ) : null}
    </>
  );
}

export function AiRow({
  name,
  meta,
  inUseLabel,
  onUse,
  useLabel,
  menuLabel,
  menu = [],
  busy,
  children,
  extra,
}: {
  name: string;
  meta?: ReactNode;
  inUseLabel?: string;
  onUse?: () => void;
  useLabel?: string;
  menuLabel?: string;
  menu?: AiMenuItem[];
  busy?: boolean;
  children?: ReactNode;
  extra?: ReactNode;
}) {
  const s = useAiAccounts();
  return (
    <row {...s.aiRow}>
      <col {...s.aiRowText}>
        <text w="full" {...s.aiRowName} title={name}>{name}</text>
        {meta ? <row w="full" {...s.aiRowMeta}>{textRuns(meta, s.aiRowMetaText)}</row> : null}
        {extra}
      </col>
      <row {...s.aiRowControls}>
        {inUseLabel ? <AiInUse label={inUseLabel} /> : null}
        {onUse && useLabel ? (
          <Button size="sm" onPress={onUse} disabled={busy}>{useLabel}</Button>
        ) : null}
        {children}
        {menu.length > 0 ? <AiMoreMenu label={menuLabel ?? ""} items={menu} disabled={busy} /> : null}
      </row>
    </row>
  );
}

export function AiEmptyName({ children }: { children?: ReactNode }) {
  const s = useAiAccounts();
  return <text w="full" {...s.aiPrimaryName} {...s.aiPrimaryNameEmpty}>{Children.toArray(children).filter((c) => typeof c === "string" || typeof c === "number").join("")}</text>;
}
