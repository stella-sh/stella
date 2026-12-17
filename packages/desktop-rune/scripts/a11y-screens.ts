const fromSettingsMenu = (item: string) => ({
  name: item,
  steps: [["key", "Escape"], ["tap", "--key", "shell-topbar-account-settings-trigger"], ["tap", "--key", `settings-menu-${item}`, "--nth", "0"]],
});

/** The main screens the accessibility check opens, in order, with the session.ts steps that get there from the one before. */
export const SCREENS: Array<{ name: string; steps: string[][] }> = [
  { name: "home", steps: [] },
  { name: "welcome-tip", steps: [["wait", "--key", "multi-plan-tip-dialog", "--timeout", "30000"]] },
  { name: "add-menu", steps: [["key", "Escape"], ["wait", "--key", "multi-plan-tip-dialog", "--gone"], ["tap", "--role", "button", "--label", "Add"]] },
  { name: "window-menu", steps: [["key", "Escape"], ["tap", "--key", "shell-topbar-window-controls-trigger"]] },
  { name: "notifications", steps: [["key", "Escape"], ["tap", "--key", "notification-bell"]] },
  { name: "schedule", steps: [["key", "Escape"], ["tap", "--key", "topbar-schedule-button"]] },
  { name: "models", steps: [["key", "Escape"], ["tap", "--key", "work-models-button"]] },
  { name: "stella-menu", steps: [["key", "Escape"], ["tap", "--key", "dock-btn-stella"]] },
  { name: "looks-menu", steps: [["key", "Escape"], ["tap", "--key", "starter-look-menu-trigger"]] },
  { name: "files-menu", steps: [["key", "Escape"], ["tap", "--key", "dock-btn-files"]] },
  { name: "files", steps: [["tap", "--key", "dock-files-browse-all"]] },
  { name: "email", steps: [["key", "Escape"], ["tap", "--key", "dock-app-email"]] },
  { name: "music", steps: [["key", "Escape"], ["tap", "--key", "dock-app-music"]] },
  { name: "settings-menu", steps: [["key", "Escape"], ["tap", "--key", "shell-topbar-account-settings-trigger"]] },
  { name: "settings-general", steps: [["tap", "--key", "settings-menu-settings"]] },
  ...["audio", "shortcuts", "connectors", "account", "privacy", "savedValues"].map((tab) => ({ name: `settings-${tab}`, steps: [["tap", "--key", `settings-tab-${tab}`]] })),
  { name: "devices", steps: [["key", "Escape"], ["tap", "--key", "shell-topbar-account-settings-trigger"], ["tap", "--key", "account-menu-devices"]] },
  { name: "phone", steps: [["tap", "--key", "devices-add-phone"]] },
  ...["theme", "feedback"].map(fromSettingsMenu),
  { name: "chat", steps: [["key", "Escape"], ["tap", "--key", "composer-input", "--nth", "0"], ["type", "--text", "Plan my week", "--enter"], ["wait", "--text", "Plan my week"]] },
  // Last: it puts another look on.
  fromSettingsMenu("looks"),
];
