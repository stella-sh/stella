// The desktop a Linux test copy talks to (scripts/session.ts): a private D-Bus session bus with
// stand-ins for the services the app would otherwise reach on the user's own desktop. Without
// it a test copy registered global shortcuts with the user's compositor (Hyprland keeps them until
// its portal restarts), put tray icons in the user's bar, popped notifications on the user's
// screen and kept its safe-storage key in the user's keyring.
//
//   bun scripts/harness-desktop.ts <bus address> <state dir> [--theme dark|light]
//
// Serves, on that bus:
// - org.freedesktop.portal.Desktop: GlobalShortcuts (v1) and the host Registry. Bound shortcuts are
//   listed in state.json; `session.ts desktop shortcut <trigger|id>` presses one.
// - org.freedesktop.portal.Settings: the `org.freedesktop.appearance` keys (light/dark, accent, contrast,
//   reduced motion) as the user's real desktop portal reports them, read through this process's own
//   session bus and followed as they change, so a test copy looks like the computer it runs on.
//   `--theme` pins `color-scheme` instead; with no real portal answering, it is dark.
// - org.freedesktop.portal.FileChooser: open and save dialogs. Each is answered with the next path(s)
//   queued by `session.ts desktop file-dialog <path>...`, or cancelled when none is queued; every
//   dialog asked for is listed in state.json (`fileDialogs`).
// - org.freedesktop.Notifications: each notification is kept in state.json; `session.ts desktop
//   notification <id> [action]` clicks it.
// - org.kde.StatusNotifierWatcher (with a host registered): tray items are read live by
//   `session.ts desktop`; `session.ts desktop tray [--click <label>]` activates one or picks a menu item.
// - org.freedesktop.secrets: a Secret Service (plain transfer, one unlocked "login" collection)
//   kept in secrets.json beside state.json, so `secret-tool` and safeStorage work as on a desktop.
// Every other name is absent (no activation), as on a desktop without that service.
// Control: HTTP on <state dir>/control.sock (`session.ts desktop` uses it).

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Bus, DBusError, type Message, sessionBusAddress, v, Variant } from "@stella/node-shared/shared/dbus";

const [address, stateDir, ...options] = process.argv.slice(2);
const themeAt = options.indexOf("--theme");
const pinnedTheme = themeAt >= 0 ? options[themeAt + 1] : undefined;
if (!address || !stateDir || (pinnedTheme !== undefined && pinnedTheme !== "dark" && pinnedTheme !== "light")) {
  console.error("usage: harness-desktop.ts <bus address> <state dir> [--theme dark|light]");
  process.exit(2);
}
mkdirSync(stateDir, { recursive: true });

const bus = await Bus.connect(address);
const now = () => Date.now();
const ok = (sig = "", body: unknown[] = []) => ({ sig, body });
const plain = (x: unknown): unknown => {
  if (x instanceof Variant) return plain(x.value);
  if (x instanceof Uint8Array) return Buffer.from(x).toString("utf8");
  if (typeof x === "bigint") return Number(x);
  if (x instanceof Map) return Object.fromEntries([...x].map(([k, val]) => [String(k), plain(val)]));
  if (Array.isArray(x)) return x.map(plain);
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, val]) => [k, plain(val)]));
  return x;
};
const writeJson = (file: string, value: unknown, mode?: number) => {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 1), mode ? { mode } : undefined);
  renameSync(tmp, file);
};

// ---------------------------------------------------------------- properties

type Props = Record<string, () => Variant>;
const objects = new Map<string, Map<string, Props>>();
const expose = (objectPath: string, iface: string, props: Props) => {
  const ifaces = objects.get(objectPath) ?? new Map<string, Props>();
  ifaces.set(iface, props);
  objects.set(objectPath, ifaces);
};
bus.onCall((m) => {
  if (m.iface === "org.freedesktop.DBus.Introspectable" && m.member === "Introspect") return ok("s", ['<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd"><node/>']);
  if (m.iface === "org.freedesktop.DBus.Peer" && m.member === "Ping") return ok();
  if (m.iface !== "org.freedesktop.DBus.Properties") return undefined;
  const ifaces = objects.get(m.path ?? "");
  const props = ifaces?.get(m.body[0] as string);
  if (m.member === "GetAll") return ok("a{sv}", [props ? Object.fromEntries(Object.entries(props).map(([k, get]) => [k, get()])) : {}]);
  if (m.member === "Get") {
    const get = props?.[m.body[1] as string];
    if (!get) return new DBusError("org.freedesktop.DBus.Error.UnknownProperty", `No property ${m.body[0]}.${m.body[1]}`);
    return ok("v", [get()]);
  }
  if (m.member === "Set") return new DBusError("org.freedesktop.DBus.Error.PropertyReadOnly", "read-only");
  return undefined;
});

// ---------------------------------------------------------------- state

type Shortcut = { session: string; owner: string; id: string; description: string; trigger: string };
type Note = { id: number; app: string; summary: string; body: string; actions: string[]; hints: Record<string, unknown>; owner: string; at: number; closed?: string };
const shortcuts: Shortcut[] = [];
const notes: Note[] = [];
const tray: { service: string; owner: string; at: number }[] = [];
type FileDialog = { kind: string; title: string; at: number; answer: string[] | null };
const fileDialogs: FileDialog[] = [];
const fileAnswers: string[][] = [];
const appearance: Record<string, Variant> = {};
let appearanceSource = "";
const appearanceState = () => ({ source: appearanceSource, ...(plain(appearance) as Record<string, unknown>) });
const saveState = () => writeJson(path.join(stateDir, "state.json"), { shortcuts, notifications: notes, tray, fileDialogs, appearance: appearanceState() });

// ---------------------------------------------------------------- portal: FileChooser

const FC = "org.freedesktop.portal.FileChooser";
const FILE_DIALOGS = new Set(["OpenFile", "SaveFile", "SaveFiles"]);
bus.onCall((m) => {
  if (m.path !== "/org/freedesktop/portal/desktop" || m.iface !== FC || !FILE_DIALOGS.has(m.member ?? "")) return undefined;
  const [, title, options] = m.body as [string, string, Record<string, Variant>];
  const request = requestPath(m, options);
  const answer = fileAnswers.shift() ?? null;
  fileDialogs.push({ kind: m.member!, title: String(title ?? ""), at: now(), answer });
  saveState();
  // Response 0 with the chosen files' URIs, or 1: the user cancelled.
  setTimeout(() => bus.signal(request, "org.freedesktop.portal.Request", "Response", "ua{sv}",
    answer ? [0, { uris: v("as", answer.map((file) => pathToFileURL(file).href)) }] : [1, {}], m.sender), 5);
  return ok("o", [request]);
});

// ---------------------------------------------------------------- portal: GlobalShortcuts

const PORTAL = "/org/freedesktop/portal/desktop";
const GS = "org.freedesktop.portal.GlobalShortcuts";
const sessions = new Map<string, string>(); // session path → owner
const senderPart = (sender: string) => sender.replace(/^:/, "").replaceAll(".", "_");
const respond = (m: Message, requestPath: string, results: Record<string, Variant>) => {
  // After the method's reply: clients subscribe to the Request's Response before calling.
  setTimeout(() => bus.signal(requestPath, "org.freedesktop.portal.Request", "Response", "ua{sv}", [0, results], m.sender), 5);
};
const requestPath = (m: Message, options: Record<string, unknown>) => {
  const token = (options.handle_token as Variant | undefined)?.value ?? `t${now()}`;
  return `${PORTAL}/request/${senderPart(m.sender!)}/${token}`;
};
expose(PORTAL, GS, { version: () => v("u", 1) });
expose(PORTAL, FC, { version: () => v("u", 4) });
/** The XDG shortcuts form (`CTRL+SHIFT+y`) and accelerators (`Control+Shift+Y`) alike, normalized. */
const normalizeTrigger = (t: string) => {
  const parts = t.toLowerCase().replaceAll(" ", "").split("+").filter(Boolean);
  const key = parts.pop() ?? "";
  const alias: Record<string, string> = { control: "ctrl", commandorcontrol: "ctrl", cmdorctrl: "ctrl", option: "alt", super: "logo", meta: "logo", command: "logo", cmd: "logo" };
  const mods = [...new Set(parts.map((p) => alias[p] ?? p))].sort();
  return [...mods, key].join("+");
};

bus.onCall((m) => {
  if (m.path === PORTAL && m.iface === "org.freedesktop.host.portal.Registry" && m.member === "Register") return ok();
  if (m.path?.startsWith(`${PORTAL}/session/`) && m.iface === "org.freedesktop.portal.Session" && m.member === "Close") {
    sessions.delete(m.path);
    for (let i = shortcuts.length - 1; i >= 0; i--) if (shortcuts[i]!.session === m.path) shortcuts.splice(i, 1);
    saveState();
    return ok();
  }
  if (m.path?.startsWith(`${PORTAL}/request/`) && m.iface === "org.freedesktop.portal.Request" && m.member === "Close") return ok();
  if (m.path !== PORTAL || m.iface !== GS) return undefined;
  if (m.member === "CreateSession") {
    const options = m.body[0] as Record<string, Variant>;
    const request = requestPath(m, options);
    const session = `${PORTAL}/session/${senderPart(m.sender!)}/${options.session_handle_token?.value ?? `s${now()}`}`;
    sessions.set(session, m.sender!);
    expose(session, "org.freedesktop.portal.Session", { version: () => v("u", 1) });
    respond(m, request, { session_handle: v("s", session) });
    return ok("o", [request]);
  }
  if (m.member === "BindShortcuts") {
    const [session, list, , options] = m.body as [string, [string, Record<string, Variant>][], string, Record<string, Variant>];
    const request = requestPath(m, options);
    if (!sessions.has(session)) return new DBusError("org.freedesktop.portal.Error.NotFound", `no session ${session}`);
    const bound: [string, Record<string, Variant>][] = [];
    for (const [id, info] of list) {
      const description = String(info.description?.value ?? "");
      const trigger = String(info.preferred_trigger?.value ?? "");
      const existing = shortcuts.findIndex((s) => s.session === session && s.id === id);
      const entry = { session, owner: m.sender!, id, description, trigger };
      if (existing >= 0) shortcuts[existing] = entry; else shortcuts.push(entry);
      bound.push([id, { description: v("s", description), trigger_description: v("s", trigger) }]);
    }
    saveState();
    respond(m, request, { shortcuts: v("a(sa{sv})", bound) });
    return ok("o", [request]);
  }
  if (m.member === "ListShortcuts") {
    const [session, options] = m.body as [string, Record<string, Variant>];
    const request = requestPath(m, options);
    const list = shortcuts.filter((s) => s.session === session).map((s) => [s.id, { description: v("s", s.description), trigger_description: v("s", s.trigger) }]);
    respond(m, request, { shortcuts: v("a(sa{sv})", list) });
    return ok("o", [request]);
  }
  return undefined;
});

const pressShortcut = async (which: string) => {
  const want = normalizeTrigger(which);
  const hits = shortcuts.filter((s) => s.id === which || (s.trigger && normalizeTrigger(s.trigger) === want));
  for (const s of hits) {
    const at = BigInt(now());
    bus.signal(PORTAL, GS, "Activated", "osta{sv}", [s.session, s.id, at, {}], s.owner);
    await Bun.sleep(60);
    bus.signal(PORTAL, GS, "Deactivated", "osta{sv}", [s.session, s.id, at + 60n, {}], s.owner);
  }
  return hits;
};

// ---------------------------------------------------------------- notifications

const NOTE_PATH = "/org/freedesktop/Notifications";
const NOTE = "org.freedesktop.Notifications";
let noteId = 0;
bus.onCall((m) => {
  if (m.path !== NOTE_PATH || m.iface !== NOTE) return undefined;
  switch (m.member) {
    case "GetCapabilities": return ok("as", [["actions", "body", "body-markup", "persistence"]]);
    case "GetServerInformation": return ok("ssss", ["Stella test desktop", "Stella", "1", "1.2"]);
    case "Notify": {
      const [app, replaces, , summary, body, actions, hints] = m.body as [string, number, string, string, string, string[], Record<string, Variant>];
      const id = replaces || ++noteId;
      const note: Note = { id, app, summary, body, actions, hints: plain(hints) as Record<string, unknown>, owner: m.sender!, at: now() };
      const existing = notes.findIndex((n) => n.id === id);
      if (existing >= 0) notes[existing] = note; else notes.push(note);
      saveState();
      return ok("u", [id]);
    }
    case "CloseNotification": {
      const id = m.body[0] as number;
      const note = notes.find((n) => n.id === id);
      if (note && !note.closed) { note.closed = "app"; saveState(); bus.signal(NOTE_PATH, NOTE, "NotificationClosed", "uu", [id, 3]); }
      return ok();
    }
  }
  return undefined;
});
const clickNotification = (id: number, action: string) => {
  const note = notes.find((n) => n.id === id);
  if (!note) return null;
  bus.signal(NOTE_PATH, NOTE, "ActionInvoked", "us", [id, action]);
  bus.signal(NOTE_PATH, NOTE, "NotificationClosed", "uu", [id, 2]);
  note.closed = `clicked ${action}`;
  saveState();
  return note;
};

// ---------------------------------------------------------------- tray: StatusNotifierWatcher

const WATCHER_PATH = "/StatusNotifierWatcher";
const WATCHER = "org.kde.StatusNotifierWatcher";
expose(WATCHER_PATH, WATCHER, {
  RegisteredStatusNotifierItems: () => v("as", tray.map((t) => t.service)),
  IsStatusNotifierHostRegistered: () => v("b", true),
  ProtocolVersion: () => v("i", 0),
});
bus.onCall((m) => {
  if (m.path !== WATCHER_PATH || m.iface !== WATCHER) return undefined;
  if (m.member === "RegisterStatusNotifierHost") return ok();
  if (m.member === "RegisterStatusNotifierItem") {
    const arg = m.body[0] as string;
    // An item names its bus name, or (as some do) only its object path on the caller's connection.
    const service = arg.startsWith("/") ? `${m.sender}${arg}` : arg;
    if (!tray.some((t) => t.service === service)) tray.push({ service, owner: m.sender!, at: now() });
    saveState();
    bus.signal(WATCHER_PATH, WATCHER, "StatusNotifierItemRegistered", "s", [service]);
    return ok();
  }
  return undefined;
});
const itemAddress = (service: string) => {
  const slash = service.indexOf("/");
  return slash > 0 ? { dest: service.slice(0, slash), path: service.slice(slash) } : { dest: service, path: "/StatusNotifierItem" };
};
type MenuNode = { id: number; label?: string; type?: string; enabled?: boolean; visible?: boolean; toggle?: string; checked?: boolean; children: MenuNode[] };
const menuTree = (layout: unknown): MenuNode => {
  const [id, props, children] = layout as [number, Record<string, Variant>, Variant[]];
  const p = plain(props) as Record<string, unknown>;
  return {
    id,
    ...(p.label !== undefined ? { label: String(p.label).replaceAll("_", "") } : {}),
    ...(p.type ? { type: String(p.type) } : {}),
    ...(p.enabled === false ? { enabled: false } : {}),
    ...(p.visible === false ? { visible: false } : {}),
    ...(p["toggle-type"] ? { toggle: String(p["toggle-type"]), checked: p["toggle-state"] === 1 } : {}),
    children: children.map((c) => menuTree(c.value)),
  };
};
const readTray = async () => Promise.all(tray.map(async (t) => {
  const { dest, path: itemPath } = itemAddress(t.service);
  try {
    const [props] = await bus.call(dest, itemPath, "org.freedesktop.DBus.Properties", "GetAll", "s", ["org.kde.StatusNotifierItem"]);
    const p = plain(props) as Record<string, unknown>;
    const menuPath = String(p.Menu ?? "/MenuBar");
    const [, layout] = await bus.call(dest, menuPath, "com.canonical.dbusmenu", "GetLayout", "iias", [0, -1, []]);
    const tip = p.ToolTip as unknown[] | undefined;
    return { service: t.service, id: p.Id, title: p.Title, status: p.Status, iconName: p.IconName || undefined, hasIcon: Array.isArray(p.IconPixmap) && p.IconPixmap.length > 0, tooltip: Array.isArray(tip) ? tip[2] : undefined, menu: menuTree(layout).children };
  } catch (error) {
    return { service: t.service, gone: error instanceof Error ? error.message : String(error) };
  }
}));
const clickTray = async (label?: string) => {
  const [t] = tray;
  if (!t) return { error: "no tray item" };
  const { dest, path: itemPath } = itemAddress(t.service);
  if (!label) {
    await bus.call(dest, itemPath, "org.kde.StatusNotifierItem", "Activate", "ii", [0, 0]);
    return { activated: t.service };
  }
  const [props] = await bus.call(dest, itemPath, "org.freedesktop.DBus.Properties", "Get", "ss", ["org.kde.StatusNotifierItem", "Menu"]);
  const menuPath = String((props as Variant).value);
  const [, layout] = await bus.call(dest, menuPath, "com.canonical.dbusmenu", "GetLayout", "iias", [0, -1, []]);
  const find = (n: MenuNode): MenuNode | undefined => (n.label?.toLowerCase() === label.toLowerCase() ? n : n.children.map(find).find(Boolean));
  const item = find(menuTree(layout));
  if (!item) return { error: `no menu item "${label}"` };
  await bus.call(dest, menuPath, "com.canonical.dbusmenu", "Event", "isvu", [item.id, "clicked", v("i", 0), Math.floor(now() / 1000)]);
  return { clicked: item.label, id: item.id };
};

// ---------------------------------------------------------------- Secret Service

const SECRETS = "/org/freedesktop/secrets";
const COLLECTION = `${SECRETS}/collection/login`;
const SS = "org.freedesktop.Secret";
type Item = { id: number; label: string; attributes: Record<string, string>; secret: string; contentType: string; created: number; modified: number };
const secretsFile = path.join(stateDir, "secrets.json");
const items: Item[] = existsSync(secretsFile) ? JSON.parse(readFileSync(secretsFile, "utf8")) : [];
const saveSecrets = () => { writeJson(secretsFile, items, 0o600); chmodSync(secretsFile, 0o600); };
const itemPath = (i: Item) => `${COLLECTION}/${i.id}`;
const itemAt = (p: string) => items.find((i) => itemPath(i) === p || `${SECRETS}/aliases/default/${i.id}` === p);
const exposeItem = (i: Item) => expose(itemPath(i), `${SS}.Item`, {
  Locked: () => v("b", false),
  Label: () => v("s", i.label),
  Attributes: () => v("a{ss}", i.attributes),
  Created: () => v("t", BigInt(Math.floor(i.created / 1000))),
  Modified: () => v("t", BigInt(Math.floor(i.modified / 1000))),
});
items.forEach(exposeItem);
const collectionProps = {
  Items: () => v("ao", items.map(itemPath)),
  Label: () => v("s", "Login"),
  Locked: () => v("b", false),
  Created: () => v("t", 0n),
  Modified: () => v("t", 0n),
};
expose(COLLECTION, `${SS}.Collection`, collectionProps);
expose(`${SECRETS}/aliases/default`, `${SS}.Collection`, collectionProps);
expose(SECRETS, `${SS}.Service`, { Collections: () => v("ao", [COLLECTION]) });
const secretOf = (i: Item, session: string) => [session, new Uint8Array(), new TextEncoder().encode(i.secret), i.contentType];
const matches = (i: Item, attrs: Record<string, string>) => Object.entries(attrs).every(([k, val]) => i.attributes[k] === val);
let sessionId = 0;

bus.onCall((m) => {
  if (!m.path?.startsWith(SECRETS) || !m.iface?.startsWith(SS)) return undefined;
  const member = `${m.iface.slice(SS.length + 1)}.${m.member}`;
  switch (member) {
    case "Service.OpenSession":
      // Plain transfer only; libsecret falls back to it when the encrypted one isn't supported.
      if (m.body[0] !== "plain") return new DBusError("org.freedesktop.DBus.Error.NotSupported", "only plain");
      return ok("vo", [v("s", ""), `${SECRETS}/session/${++sessionId}`]);
    case "Session.Close": return ok();
    case "Service.ReadAlias": return ok("o", [m.body[0] === "default" ? COLLECTION : "/"]);
    case "Service.SetAlias": return ok();
    case "Service.CreateCollection": return ok("oo", [COLLECTION, "/"]);
    case "Service.SearchItems": return ok("aoao", [items.filter((i) => matches(i, m.body[0] as Record<string, string>)).map(itemPath), []]);
    case "Collection.SearchItems": return ok("ao", [items.filter((i) => matches(i, m.body[0] as Record<string, string>)).map(itemPath)]);
    case "Service.Unlock": case "Service.Lock": return ok("aoo", [m.body[0], "/"]);
    case "Service.GetSecrets": {
      const [paths, session] = m.body as [string[], string];
      const out: Record<string, unknown> = {};
      for (const p of paths) { const i = itemAt(p); if (i) out[p] = secretOf(i, session); }
      return ok("a{o(oayays)}", [out]);
    }
    case "Collection.CreateItem": {
      const [props, secret, replace] = m.body as [Record<string, Variant>, [string, Uint8Array, Uint8Array, string], boolean];
      const attributes = (props[`${SS}.Item.Attributes`]?.value ?? {}) as Record<string, string>;
      const label = String(props[`${SS}.Item.Label`]?.value ?? "");
      const value = new TextDecoder().decode(secret[2]);
      const same = replace ? items.find((i) => JSON.stringify(Object.entries(i.attributes).sort()) === JSON.stringify(Object.entries(attributes).sort())) : undefined;
      const item = same ?? { id: Math.max(0, ...items.map((i) => i.id)) + 1, label, attributes, secret: value, contentType: secret[3] || "text/plain", created: now(), modified: now() };
      Object.assign(item, { label, attributes, secret: value, contentType: secret[3] || "text/plain", modified: now() });
      if (!same) items.push(item);
      exposeItem(item);
      saveSecrets();
      return ok("oo", [itemPath(item), "/"]);
    }
    case "Collection.Delete": return ok("o", ["/"]);
    case "Item.GetSecret": { const i = itemAt(m.path); return i ? ok("(oayays)", [secretOf(i, m.body[0] as string)]) : new DBusError(`${SS}.Error.NoSuchObject`, m.path); }
    case "Item.SetSecret": {
      const i = itemAt(m.path);
      if (!i) return new DBusError(`${SS}.Error.NoSuchObject`, m.path);
      const secret = m.body[0] as [string, Uint8Array, Uint8Array, string];
      i.secret = new TextDecoder().decode(secret[2]); i.modified = now(); saveSecrets();
      return ok();
    }
    case "Item.Delete": {
      const at = items.findIndex((i) => itemPath(i) === m.path);
      if (at >= 0) { objects.delete(m.path); items.splice(at, 1); saveSecrets(); }
      return ok("o", ["/"]);
    }
  }
  return undefined;
});

// ---------------------------------------------------------------- portal: Settings (appearance)

const SETTINGS = "org.freedesktop.portal.Settings";
const APPEARANCE = "org.freedesktop.appearance";
/** Portal `color-scheme`: 1 prefers dark, 2 prefers light (0, no preference, draws light). */
const pinScheme = () => { if (pinnedTheme) appearance["color-scheme"] = v("u", pinnedTheme === "dark" ? 1 : 2); };
const setAppearance = (key: string, value: Variant) => {
  if (key === "color-scheme" && pinnedTheme) return;
  appearance[key] = value;
  saveState();
  bus.signal(PORTAL, SETTINGS, "SettingChanged", "ssv", [APPEARANCE, key, value]);
};
/** The real desktop's appearance keys, followed as they change; false when no real portal answers. */
const followRealDesktop = async (): Promise<boolean> => {
  const realAddress = sessionBusAddress();
  if (!realAddress || realAddress === address) return false;
  try {
    const real = await Bus.connect(realAddress, 2000);
    real.unref();
    await real.addMatch(`type='signal',interface='${SETTINGS}',member='SettingChanged',arg0='${APPEARANCE}'`);
    real.onSignal((m) => {
      if (m.iface !== SETTINGS || m.member !== "SettingChanged" || m.body[0] !== APPEARANCE) return;
      const value = m.body[2];
      if (value instanceof Variant) setAppearance(m.body[1] as string, value);
    });
    const [all] = await real.call("org.freedesktop.portal.Desktop", PORTAL, SETTINGS, "ReadAll", "as", [[APPEARANCE]], 2000);
    const keys = (all as Record<string, Record<string, Variant>>)[APPEARANCE] ?? {};
    for (const [key, value] of Object.entries(keys)) if (value instanceof Variant) appearance[key] = value;
    return true;
  } catch (error) {
    console.error(`harness desktop: the real desktop's appearance is unreadable (${error instanceof Error ? error.message : String(error)})`);
    return false;
  }
};
appearanceSource = (await followRealDesktop()) ? "desktop" : "default";
if (!("color-scheme" in appearance)) appearance["color-scheme"] = v("u", 1);
pinScheme();
if (pinnedTheme) appearanceSource = `--theme ${pinnedTheme}`;
expose(PORTAL, SETTINGS, { version: () => v("u", 2) });
const namespaceMatches = (pattern: string) => pattern === APPEARANCE || (pattern.endsWith("*") && APPEARANCE.startsWith(pattern.slice(0, -1)));
const notFound = () => new DBusError("org.freedesktop.portal.Error.NotFound", "Requested setting not found");
bus.onCall((m) => {
  if (m.path !== PORTAL || m.iface !== SETTINGS) return undefined;
  if (m.member === "ReadAll") {
    const patterns = m.body[0] as string[];
    return ok("a{sa{sv}}", [!patterns.length || patterns.some(namespaceMatches) ? { [APPEARANCE]: appearance } : {}]);
  }
  if (m.member === "ReadOne" || m.member === "Read") {
    const [namespace, key] = m.body as [string, string];
    const value = namespace === APPEARANCE ? appearance[key] : undefined;
    if (!value) return notFound();
    // The deprecated Read wraps the value in one more variant.
    return ok("v", [m.member === "Read" ? v("v", value) : value]);
  }
  return undefined;
});

// ---------------------------------------------------------------- owners leaving

await bus.addMatch("type='signal',sender='org.freedesktop.DBus',member='NameOwnerChanged'");
bus.onSignal((m) => {
  if (m.member !== "NameOwnerChanged") return;
  const [name, , owner] = m.body as [string, string, string];
  if (owner || !name.startsWith(":")) return;
  // A client gone: its portal sessions close, its tray items leave (notifications stay, as shown).
  let changed = false;
  for (const [session, who] of sessions) if (who === name) { sessions.delete(session); objects.delete(session); changed = true; }
  for (let i = shortcuts.length - 1; i >= 0; i--) if (shortcuts[i]!.owner === name) { shortcuts.splice(i, 1); changed = true; }
  for (let i = tray.length - 1; i >= 0; i--) if (tray[i]!.owner === name) {
    const [gone] = tray.splice(i, 1);
    bus.signal(WATCHER_PATH, WATCHER, "StatusNotifierItemUnregistered", "s", [gone!.service]);
    changed = true;
  }
  if (changed) saveState();
});

for (const name of ["org.freedesktop.portal.Desktop", NOTE, WATCHER, "org.freedesktop.secrets"]) await bus.own(name);
saveState();

// ---------------------------------------------------------------- control

const controlSock = path.join(stateDir, "control.sock");
rmSync(controlSock, { force: true });
Bun.serve({
  unix: controlSock,
  async fetch(req) {
    const url = new URL(req.url);
    const json = (value: unknown, status = 200) => Response.json(value, { status });
    try {
      if (url.pathname === "/state") return json({ shortcuts, notifications: notes, tray: await readTray(), fileDialogs, secrets: items.map((i) => ({ label: i.label, attributes: i.attributes })) });
      if (url.pathname === "/file-dialog") {
        const paths = url.searchParams.getAll("path");
        if (!paths.length) return json({ error: "no path" }, 400);
        fileAnswers.push(paths);
        return json({ queued: fileAnswers });
      }
      if (url.pathname === "/shortcut") {
        const hits = await pressShortcut(url.searchParams.get("which") ?? "");
        return hits.length ? json({ pressed: hits }) : json({ error: "no bound shortcut matches", bound: shortcuts }, 404);
      }
      if (url.pathname === "/notification") {
        const note = clickNotification(Number(url.searchParams.get("id")), url.searchParams.get("action") ?? "default");
        return note ? json({ clicked: note }) : json({ error: "no such notification" }, 404);
      }
      if (url.pathname === "/tray") return json(await clickTray(url.searchParams.get("click") ?? undefined));
      return json({ error: "unknown" }, 404);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  },
});
console.log(`harness desktop ready on ${address} as ${bus.uniqueName}`);
