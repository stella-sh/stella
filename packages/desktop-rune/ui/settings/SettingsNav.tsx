import { DropdownMenu, Icon, Icons, MenuItem, focusRingFor, withStroke } from "../kit";
import { useTokens } from "../theme";
import { useSettings } from "./settings.styles";
import { AiryDotItem } from "./AiryControls";
import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "@/shared/i18n";
import {
  SETTINGS_TAB_GROUPS,
  type SettingsTab,
  type SettingsTabDef,
} from "@/global/settings/settings-tabs";

interface SettingsNavProps {
  tabs: SettingsTabDef[];
  activeTab: SettingsTab | null;
  onSelect: (tab: SettingsTab) => void;
  label: string;
}

const tabButtonProps = (tab: SettingsTab, isActive: boolean) => ({
  id: `settings-tab-${tab}`,
  role: "tab",
  selected: isActive,
  tabIndex: isActive ? 0 : -1,
});

export const SettingsRailNav = memo(function SettingsRailNav({
  tabs,
  activeTab,
  onSelect,
  label,
}: SettingsNavProps) {
  const s = useSettings();
  const t = useT();
  const focusRing = focusRingFor(useTokens());
  const grouped = useMemo(() => {
    const tabsByKey = new Map(tabs.map((tab) => [tab.key, tab]));
    return SETTINGS_TAB_GROUPS.map((group) => ({
      labelKey: group.labelKey,
      tabs: group.tabs
        .map((key) => tabsByKey.get(key))
        .filter((tab): tab is SettingsTabDef => tab !== undefined),
    })).filter((group) => group.tabs.length > 0);
  }, [tabs]);
  return (
    <col {...s.settingsRailNav} role="tablist" label={label}>
      {grouped.map((group) => (
        <col {...s.settingsRailGroup} key={group.labelKey}>
          <text w="full" {...s.settingsRailGroupLabel}>
            {t(group.labelKey)}
          </text>
          {group.tabs.map(({ key, labelKey, icon }) => {
            const isActive = activeTab === key;
            const color = isActive ? s.settingsRailItemActive.color : s.settingsRailItem.color;
            return (
              <row {...s.settingsRailItem} key={key} {...tabButtonProps(key, isActive)} focusable focusRing={focusRing} label={t(labelKey)} hoverGroup onPress={() => onSelect(key)} {...(isActive ? s.settingsRailItemActive : null)}>
                <box {...s.settingsRailItemIcon} {...(isActive ? { opacity: 1, hoverOpacity: undefined } : null)}>
                  <Icon icon={icon} size={16} strokeWidth={1.75} color={color} />
                </box>
                <text {...s.settingsRailItem} {...(isActive ? s.settingsRailItemActive : null)} {...s.settingsRailItemLabel} py={0} px={0} w={undefined} gap={undefined} radius={undefined} hoverColor={undefined}>{t(labelKey)}</text>
                {isActive ? <box {...s.settingsRailDot} /> : null}
              </row>
            );
          })}
        </col>
      ))}
    </col>
  );
});

const BAR_GAP = 18;
const MORE_KEY = "__more";

export const SettingsBarNav = memo(function SettingsBarNav({
  tabs,
  activeTab,
  onSelect,
  label,
}: SettingsNavProps) {
  const s = useSettings();
  const t = useT();
  const focusRing = focusRingFor(useTokens());
  const [moreOpen, setMoreOpen] = useState(false);
  const [available, setAvailable] = useState(0);
  const widths = useRef(new Map<string, number>());
  const [measured, setMeasured] = useState(0);
  const [visibleCount, setVisibleCount] = useState(tabs.length);
  const noteWidth = (key: string) => (r: { w: number }) => {
    if (widths.current.get(key) === r.w) return;
    widths.current.set(key, r.w);
    setMeasured((n) => n + 1);
  };

  useLayoutEffect(() => {
    if (available <= 0) return;
    const items = tabs.map((tab) => widths.current.get(tab.key) ?? 0);
    const moreWidth = widths.current.get(MORE_KEY) ?? 0;
    const total = items.reduce((sum, width, index) => sum + width + (index > 0 ? BAR_GAP : 0), 0);
    if (total <= available) {
      setVisibleCount(items.length);
      return;
    }
    let used = moreWidth;
    let count = 0;
    for (const width of items) {
      if (used + BAR_GAP + width > available) break;
      used += BAR_GAP + width;
      count += 1;
    }
    setVisibleCount(count);
  }, [tabs, t, available, measured]);

  const visible = tabs.slice(0, visibleCount);
  const overflow = tabs.slice(visibleCount);
  const overflowActive = overflow.some((tab) => tab.key === activeTab);

  return (
    <col w="full" {...s.settingsBarNavWrap}>
      <row {...s.settingsBarNav} role="tablist" label={label} onSize={(r) => setAvailable(r.w)}>
        {visible.map(({ key, labelKey }) => {
          const isActive = activeTab === key;
          return <AiryDotItem bar key={key} id={`settings-tab-${key}`} role="tab" label={t(labelKey)} active={isActive} onPress={() => onSelect(key)} tabProps={tabButtonProps(key, isActive)} />;
        })}
        {overflow.length > 0 ? (
          <DropdownMenu
            id="settings-tab-more"
            open={moreOpen}
            onOpenChange={setMoreOpen}
            align="end"
            sideOffset={6}
            trigger={({ id, open, toggle }) => (
              <row id={id} role="button" focusable focusRing={focusRing} expanded={open} onPress={toggle} {...s.settingsBarItem} {...s.settingsBarMore} {...(overflowActive ? s.settingsBarItemActive : null)}>
                <text {...s.settingsBarItem} {...(overflowActive ? s.settingsBarItemActive : null)} pt={0} pb={0}>{t("settings.nav.more")}</text>
                <Icon icon={Icons.stella.ChevronDown} size={14} strokeWidth={1.75} color={(overflowActive ? s.settingsBarItemActive.color : s.settingsBarItem.color) as string} />
              </row>
            )}
          >
            {overflow.map(({ key, labelKey, icon }) => (
              <MenuItem key={key} icon={withStroke(icon, 1.75)} strong={activeTab === key} onSelect={() => onSelect(key)}>
                {t(labelKey)}
              </MenuItem>
            ))}
          </DropdownMenu>
        ) : null}
      </row>
      <row {...s.settingsBarMeasure} inert>
        {tabs.map(({ key, labelKey }) => (
          <text {...s.settingsBarItem} key={key} onLayout={noteWidth(key)}>
            {t(labelKey)}
          </text>
        ))}
        <row {...s.settingsBarItem} {...s.settingsBarMore} onLayout={noteWidth(MORE_KEY)}>
          <text {...s.settingsBarItem} pt={0} pb={0}>{t("settings.nav.more")}</text>
          <Icon icon={Icons.stella.ChevronDown} size={14} strokeWidth={1.75} color={s.settingsBarItem.color as string} />
        </row>
      </row>
    </col>
  );
});
