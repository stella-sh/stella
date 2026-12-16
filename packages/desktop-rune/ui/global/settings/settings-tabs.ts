import { Icons, type IconData } from "@/kit";

export const SETTINGS_TAB_KEYS = [
  "general",
  "audio",
  "shortcuts",
  "connectors",
  "account",
  "privacy",
  "savedValues",
] as const;

export type SettingsTab = (typeof SETTINGS_TAB_KEYS)[number];

export type SettingsTabDef = {
  key: SettingsTab;
  labelKey: string;
  icon: IconData;
};

export const SETTINGS_TABS: SettingsTabDef[] = [
  { key: "general", labelKey: "settings.tabs.general", icon: Icons.stella.Settings },
  { key: "audio", labelKey: "settings.tabs.audio", icon: Icons.stella.AudioLines },
  { key: "shortcuts", labelKey: "settings.tabs.shortcuts", icon: Icons.stella.Keyboard },
  { key: "connectors", labelKey: "shell.connectors.title", icon: Icons.stella.Plug },
  { key: "account", labelKey: "settings.tabs.account", icon: Icons.stella.User },
  { key: "privacy", labelKey: "settings.tabs.privacy", icon: Icons.stella.Lock },
  {
    key: "savedValues",
    labelKey: "settings.secureValues.title",
    icon: Icons.stella.KeyRound,
  },
];

export const SETTINGS_TAB_GROUPS: {
  labelKey: string;
  tabs: SettingsTab[];
}[] = [
  {
    labelKey: "settings.groups.app",
    tabs: ["general", "audio", "shortcuts"],
  },
  {
    labelKey: "settings.groups.personal",
    tabs: ["connectors", "account", "privacy", "savedValues"],
  },
];

export const availableSettingsTabs = (website: boolean) =>
  website
    ? SETTINGS_TABS.filter(
        (tab) => tab.key !== "shortcuts" && tab.key !== "connectors" && tab.key !== "savedValues",
      )
    : SETTINGS_TABS;
