import { SettingsRow } from "../../settings/parts";
import { Avatar, DropdownMenu, Icon, IconButton, Icons, MenuItem, MenuSeparator, focusRingFor } from "../../kit";
import { useTokens } from "../../theme";
import { useEngineAccounts } from "./engine-accounts.styles";
import { useSettings } from "../../settings/settings.styles";
import { useState, type ReactNode } from "react";
import { useT } from "@/shared/i18n";

export type EngineAccountMenuItem = { key: string; label: string; onSelect: () => void };

export type EngineAccountPlace = {
  key: string;
  label: string;
  signedIn: boolean;
  inUse?: boolean;
};

const K = "settings.engineAccounts";

export const accountInitials = (row: { email?: string; label: string }): string => {
  const source = (row.email ?? row.label).split("@")[0] ?? "";
  const words = source.split(/[^A-Za-z0-9]+/u).filter(Boolean);
  const letters =
    words.length >= 2 ? `${words[0]![0]}${words[1]![0]}` : source.slice(0, 2);
  return letters.toUpperCase() || "?";
};

export const formatPlan = (plan: string | undefined): string | undefined =>
  plan ? `${plan.charAt(0).toUpperCase()}${plan.slice(1)}` : undefined;

export function EngineAccountPlaces({ places }: { places: EngineAccountPlace[] }) {
  const s = useEngineAccounts();
  const t = useT();
  if (places.length === 0) return null;
  return (
    <row {...s.engineAccountPlaces}>
      {places.map((place) => {
        const label = t(
          place.inUse
            ? `${K}.placeInUse`
            : place.signedIn
              ? `${K}.placeSignedIn`
              : `${K}.placeSignedOut`,
          { place: place.label },
        );
        return (
          <text {...s.engineAccountPlace} key={place.key} label={label} title={label} {...((place.inUse || undefined) ? s.engineAccountPlaceInUse : null)}>
            {place.label}
          </text>
        );
      })}
    </row>
  );
}

export function EngineAccountHeader({
  title,
  description,
  control,
}: {
  title: string;
  description?: ReactNode;
  control?: ReactNode;
}) {
  const sSettings = useSettings();
  return (
    <SettingsRow>
      <col {...sSettings.settingsRowInfo}>
        <text w="full" {...sSettings.settingsRowLabel}>{title}</text>
        {description ? (typeof description === "string" ? <text w="full" {...sSettings.settingsRowSublabel}>{description}</text> : description) : null}
      </col>
      {control ? <row {...sSettings.settingsRowControl}>{control}</row> : null}
    </SettingsRow>
  );
}

export function EngineAccountRowView({
  id,
  title,
  initials,
  subtitle,
  places = [],
  active,
  activeLabel,
  leading,
  busy,
  onPick,
  items,
  tail = [],
}: {
  id: string;
  title: string;
  initials: string;
  subtitle?: string;
  places?: EngineAccountPlace[];
  active: boolean;
  activeLabel?: string;
  leading?: ReactNode;
  busy: boolean;
  onPick?: () => void;
  items: EngineAccountMenuItem[];
  tail?: EngineAccountMenuItem[];
}) {
  const s = useEngineAccounts();
  const sSettings = useSettings();
  const t = useT();
  const [menuOpen, setMenuOpen] = useState(false);
  const focusRing = focusRingFor(useTokens());
  const identity = (
    <>
      {leading ?? <Avatar fallback={initials} size="small" />}
      <col w="full" {...s.engineAccountIdentityText}>
        <text w="full" {...sSettings.settingsRowLabel}>{title}</text>
        {subtitle ? <text w="full" {...sSettings.settingsRowSublabel}>{subtitle}</text> : null}
        <EngineAccountPlaces places={places} />
      </col>
    </>
  );
  return (
    <SettingsRow>
      {onPick && !active ? (
        <row role="button" focusable={!busy} focusRing={focusRing} {...sSettings.settingsRowInfo} {...s.engineAccountIdentity} {...s.engineAccountIdentityPick} onPress={busy ? undefined : onPick} disabled={busy} title={t(`${K}.useAccount`)} label={`${t(`${K}.useAccount`)}: ${title}`} {...((busy) ? s.engineAccountIdentityPickDisabled : null)}>
          {identity}
        </row>
      ) : (
        <row {...sSettings.settingsRowInfo} {...s.engineAccountIdentity}>{identity}</row>
      )}
      <row {...s.engineAccountControls} {...sSettings.settingsRowControl}>
        {active ? (
          <row {...s.engineAccountBadge}>
            <Icon icon={Icons.stella.Check} size={14} color={s.engineAccountBadge.color} />
            <text {...s.engineAccountBadgeText}>{activeLabel ?? t(`${K}.active`)}</text>
          </row>
        ) : null}
        {items.length + tail.length > 0 ? (
          <DropdownMenu
            id={`engine-account-more:${id}`}
            open={menuOpen}
            onOpenChange={setMenuOpen}
            align="end"
            sideOffset={6}
            trigger={(trigger) => <IconButton id={trigger.id} icon={Icons.stella.MoreHorizontal} size="sm" label={t(`${K}.moreLabel`, { name: title })} expanded={trigger.open} disabled={busy} onPress={trigger.toggle} />}
          >
            {items.map((item) => (
              <MenuItem key={item.key} onSelect={item.onSelect}>
                {item.label}
              </MenuItem>
            ))}
            {items.length > 0 && tail.length > 0 ? <MenuSeparator /> : null}
            {tail.map((item) => (
              <MenuItem key={item.key} onSelect={item.onSelect}>
                {item.label}
              </MenuItem>
            ))}
          </DropdownMenu>
        ) : null}
      </row>
    </SettingsRow>
  );
}
