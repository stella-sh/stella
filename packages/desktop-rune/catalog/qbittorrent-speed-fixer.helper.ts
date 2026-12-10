// qBittorrent Speed Fixer's helper: finds qBittorrent's settings file on this computer (and its Web UI,
// when it's on and lets this computer in without a password), says what in them slows downloads, and
// changes the ones the person picks: through the Web UI while qBittorrent runs, or in the file while
// it's closed, after a backup that Undo puts back. It answers only the App (x-stella-helper-token).
import { copyFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { basename, dirname, join } from "node:path";

const TOKEN = process.env.STELLA_HELPER_TOKEN ?? "";
const HOME = homedir();
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";

function candidates(): string[] {
  const appdata = process.env.APPDATA || join(HOME, "AppData", "Roaming");
  const list = WIN
    ? [join(appdata, "qBittorrent", "qBittorrent.ini"), "C:\\Program Files\\qBittorrent\\profile\\qBittorrent\\config\\qBittorrent.ini"]
    : MAC
      ? [join(HOME, ".config", "qBittorrent", "qBittorrent.ini"), join(HOME, "Library", "Preferences", "qBittorrent", "qBittorrent.ini"), join(HOME, ".config", "qBittorrent", "qBittorrent.conf")]
      : [join(process.env.XDG_CONFIG_HOME || join(HOME, ".config"), "qBittorrent", "qBittorrent.conf"), join(HOME, ".var", "app", "org.qbittorrent.qBittorrent", "config", "qBittorrent", "qBittorrent.conf"), join(HOME, "snap", "qbittorrent-arnatious", "current", ".config", "qBittorrent", "qBittorrent.conf")];
  return list.filter((p) => existsSync(p));
}

// ───────── the file: Qt's INI, edited line by line so nothing else changes ─────────
type Ini = { lines: string[]; eol: string };
const readIni = (path: string): Ini => {
  const text = readFileSync(path, "utf8");
  return { lines: text.split(/\r?\n/), eol: text.includes("\r\n") ? "\r\n" : "\n" };
};
function iniGet(ini: Ini, section: string, key: string): string | undefined {
  let sec = "";
  for (const line of ini.lines) {
    const m = line.match(/^\s*\[(.+)\]\s*$/);
    if (m) { sec = m[1]!; continue; }
    if (sec !== section) continue;
    const at = line.indexOf("=");
    if (at > 0 && line.slice(0, at).trim() === key) return line.slice(at + 1).trim().replace(/^"(.*)"$/, "$1");
  }
  return undefined;
}
function iniSet(ini: Ini, section: string, key: string, value: string) {
  let sec = "";
  let lastInSection = -1;
  for (let i = 0; i < ini.lines.length; i++) {
    const line = ini.lines[i]!;
    const m = line.match(/^\s*\[(.+)\]\s*$/);
    if (m) { sec = m[1]!; if (sec === section) lastInSection = i; continue; }
    if (sec !== section) continue;
    if (line.trim()) lastInSection = i;
    const at = line.indexOf("=");
    if (at > 0 && line.slice(0, at).trim() === key) { ini.lines[i] = `${key}=${value}`; return; }
  }
  if (lastInSection < 0) {
    while (ini.lines.length && !ini.lines[ini.lines.length - 1]!.trim()) ini.lines.pop();
    ini.lines.push("", `[${section}]`, `${key}=${value}`, "");
  } else ini.lines.splice(lastInSection + 1, 0, `${key}=${value}`);
}

// ───────── what slows it down ─────────
type Change = { section: string; key: string; value: string; api: Record<string, unknown> };
type Finding = { id: string; title: string; now: string; why: string; fix?: string; changes?: Change[]; ok?: boolean };
const B = "BitTorrent";
const S = (k: string) => `Session\\${k}`;
const num = (v: string | undefined, d: number) => (v === undefined || v === "" || Number.isNaN(Number(v)) ? d : Number(v));
const bool = (v: string | undefined, d: boolean) => (v === undefined ? d : v === "true");
const kib = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(n % 1024 ? 1 : 0)} MiB/s` : `${n} KiB/s`);

/** The settings that matter, read from the file (the Web UI's live values win when it answers). */
function settingsFrom(ini: Ini, live: Record<string, unknown> | null) {
  const g = (k: string) => iniGet(ini, B, S(k));
  const s = {
    dl: num(g("GlobalDLSpeedLimit"), 0), up: num(g("GlobalUPSpeedLimit"), 0),
    altOn: bool(g("UseAlternativeGlobalSpeedLimit"), false), altDl: num(g("AlternativeGlobalDLSpeedLimit"), 10240),
    scheduler: bool(g("BandwidthSchedulerEnabled"), false),
    maxConn: num(g("MaxConnections"), 500), maxConnTorrent: num(g("MaxConnectionsPerTorrent"), 100),
    queueing: bool(g("QueueingSystemEnabled"), true), maxDown: num(g("MaxActiveDownloads"), 3), maxActive: num(g("MaxActiveTorrents"), 5),
    port: num(g("Port"), 0), randomPort: bool(g("UseRandomPort"), false),
    upnp: bool(iniGet(ini, "Network", "PortForwardingEnabled") ?? iniGet(ini, "Preferences", "Connection\\UPnP"), true),
    iface: g("Interface") ?? "", ifaceName: g("InterfaceName") ?? "",
    encryption: num(g("Encryption"), 0), dht: bool(g("DHTEnabled"), true), pex: bool(g("PeXEnabled"), true), lsd: bool(g("LSDEnabled"), true),
    anonymous: bool(g("AnonymousModeEnabled"), false),
  };
  if (live) {
    const n = (k: string, d: number) => (typeof live[k] === "number" ? (live[k] as number) : d);
    const b = (k: string, d: boolean) => (typeof live[k] === "boolean" ? (live[k] as boolean) : d);
    Object.assign(s, {
      dl: Math.round(n("dl_limit", s.dl * 1024) / 1024), up: Math.round(n("up_limit", s.up * 1024) / 1024),
      scheduler: b("scheduler_enabled", s.scheduler), maxConn: n("max_connec", s.maxConn), maxConnTorrent: n("max_connec_per_torrent", s.maxConnTorrent),
      queueing: b("queueing_enabled", s.queueing), maxDown: n("max_active_downloads", s.maxDown), maxActive: n("max_active_torrents", s.maxActive),
      port: n("listen_port", s.port), randomPort: b("random_port", s.randomPort), upnp: b("upnp", s.upnp),
      iface: typeof live.current_network_interface === "string" ? (live.current_network_interface as string) : s.iface,
      encryption: n("encryption", s.encryption), dht: b("dht", s.dht), pex: b("pex", s.pex), lsd: b("lsd", s.lsd), anonymous: b("anonymous_mode", s.anonymous),
    });
  }
  return s;
}

function findings(s: ReturnType<typeof settingsFrom>, altLive: boolean | null): Finding[] {
  const out: Finding[] = [];
  const up = (id: string, title: string, now: string, why: string, fix: string, changes: Change[]) => out.push({ id, title, now, why, fix, changes });
  const fine = (id: string, title: string, now: string) => out.push({ id, title, now, why: "", ok: true });
  if (s.dl > 0) up("dl", "Download speed is capped", kib(s.dl), "qBittorrent never downloads faster than this.", "Remove the cap", [{ section: B, key: S("GlobalDLSpeedLimit"), value: "0", api: { dl_limit: 0 } }]);
  else fine("dl", "No download cap", "Unlimited");
  if (s.up > 0 && s.up < 50) up("up", "Upload is capped very low", kib(s.up), "Peers send the most to those who send back. Below about 50 KiB/s, downloads slow down too.", "Raise it to 200 KiB/s", [{ section: B, key: S("GlobalUPSpeedLimit"), value: "200", api: { up_limit: 200 * 1024 } }]);
  const alt = altLive ?? s.altOn;
  if (alt) up("alt", "Slow mode (alternative speed limits) is on", kib(s.altDl), "The turtle button in the status bar is on, so the much lower alternative limits apply.", "Turn slow mode off", [{ section: B, key: S("UseAlternativeGlobalSpeedLimit"), value: "false", api: { __altOff: true } }]);
  if (s.scheduler) up("sched", "The speed scheduler is on", "Switches limits by time", "At the scheduled times qBittorrent switches to the slow limits by itself.", "Turn the scheduler off", [{ section: B, key: S("BandwidthSchedulerEnabled"), value: "false", api: { scheduler_enabled: false } }]);
  if ((s.maxConn > 0 && s.maxConn < 200) || (s.maxConnTorrent > 0 && s.maxConnTorrent < 50))
    up("conn", "Too few connections allowed", `${s.maxConn} in all, ${s.maxConnTorrent} per torrent`, "Fewer connections means fewer peers to download from.", "Allow 500 in all, 100 per torrent", [
      { section: B, key: S("MaxConnections"), value: "500", api: { max_connec: 500 } },
      { section: B, key: S("MaxConnectionsPerTorrent"), value: "100", api: { max_connec_per_torrent: 100 } },
    ]);
  else fine("conn", "Connections", `${s.maxConn < 0 ? "Unlimited" : s.maxConn} in all, ${s.maxConnTorrent < 0 ? "unlimited" : s.maxConnTorrent} per torrent`);
  if (s.queueing && s.maxDown >= 0 && s.maxDown < 3)
    up("queue", "Only a few torrents may download at once", `${s.maxDown} at a time`, "The rest sit as Queued, which can look like stalled.", "Allow 5 at a time", [
      { section: B, key: S("MaxActiveDownloads"), value: "5", api: { max_active_downloads: 5 } },
      { section: B, key: S("MaxActiveTorrents"), value: String(Math.max(10, s.maxActive)), api: { max_active_torrents: Math.max(10, s.maxActive) } },
    ]);
  const known = s.port >= 6881 && s.port <= 6889;
  const newPort = 49160 + Math.floor(Math.random() * 15000);
  if (!s.randomPort && (known || (s.port > 0 && s.port < 1024)))
    up("port", "The listening port is one internet providers often slow", String(s.port), "Ports 6881 to 6889 are BitTorrent’s old defaults, and some providers throttle them.", "Pick a new high port", [{ section: B, key: S("Port"), value: String(newPort), api: { listen_port: newPort } }]);
  else fine("port", "Listening port", s.randomPort ? "Random" : String(s.port || "Default"));
  if (!s.upnp && !s.iface) up("upnp", "Port forwarding (UPnP / NAT-PMP) is off", "Off", "Without it, peers behind other routers can’t reach you, so you find fewer peers.", "Turn it on", [{ section: "Network", key: "PortForwardingEnabled", value: "true", api: { upnp: true } }]);
  if (s.iface) {
    const have = Object.keys(networkInterfaces());
    const there = have.includes(s.iface);
    if (!there)
      up("iface", "Bound to a network that isn’t connected", s.ifaceName || s.iface, "qBittorrent only uses this network (often a VPN). When it’s down, every torrent stalls. Connect it, or let qBittorrent use any network.", "Use any network", [
        { section: B, key: S("Interface"), value: "", api: { current_network_interface: "" } },
        { section: B, key: S("InterfaceName"), value: "", api: {} },
      ]);
    else fine("iface", "Bound to a network", `${s.ifaceName || s.iface}, connected`);
  }
  if (s.encryption === 1) up("enc", "Encryption is required", "Require", "Many peers don’t use encryption, and with Require qBittorrent refuses them.", "Allow encryption instead", [{ section: B, key: S("Encryption"), value: "0", api: { encryption: 0 } }]);
  const off = [!s.dht && "DHT", !s.pex && "PeX", !s.lsd && "Local peer discovery"].filter(Boolean) as string[];
  if (off.length) up("disc", "Ways to find peers are off", off.join(", "), "These find peers beyond the tracker. Private trackers turn them off for their own torrents anyway.", "Turn them on", [
    { section: B, key: S("DHTEnabled"), value: "true", api: { dht: true } },
    { section: B, key: S("PeXEnabled"), value: "true", api: { pex: true } },
    { section: B, key: S("LSDEnabled"), value: "true", api: { lsd: true } },
  ]);
  if (s.anonymous) up("anon", "Anonymous mode is on", "On", "It hides details peers and some trackers expect, and can cost peers.", "Turn it off", [{ section: B, key: S("AnonymousModeEnabled"), value: "false", api: { anonymous_mode: false } }]);
  return out;
}

// ───────── qBittorrent itself ─────────
async function running(): Promise<boolean> {
  const cmd = WIN ? ["tasklist", "/FI", "IMAGENAME eq qbittorrent.exe", "/NH"] : ["ps", "-A", "-o", "comm="];
  try {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
    const text = (await new Response(p.stdout).text()).toLowerCase();
    return WIN ? text.includes("qbittorrent.exe") : text.split("\n").some((l) => /(^|\/)qbittorrent(-nox)?$/.test(l.trim()));
  } catch {
    return false;
  }
}

/** The Web UI, when it's on and lets this computer in without a password. */
async function webui(ini: Ini) {
  const on = bool(iniGet(ini, "Preferences", "WebUI\\Enabled"), false);
  if (!on) return null;
  const port = num(iniGet(ini, "Preferences", "WebUI\\Port"), 8080);
  const https = bool(iniGet(ini, "Preferences", "WebUI\\HTTPS\\Enabled"), false);
  const base = `${https ? "https" : "http"}://127.0.0.1:${port}`;
  try {
    const res = await fetch(`${base}/api/v2/app/preferences`, { signal: AbortSignal.timeout(2000), headers: { Referer: base } });
    if (!res.ok) return { base, open: false, prefs: null, alt: null, speed: null };
    const prefs = (await res.json()) as Record<string, unknown>;
    const alt = (await (await fetch(`${base}/api/v2/transfer/speedLimitsMode`, { headers: { Referer: base } })).text()).trim() === "1";
    const info = (await (await fetch(`${base}/api/v2/transfer/info`, { headers: { Referer: base } })).json()) as { dl_info_speed?: number; up_info_speed?: number; connection_status?: string };
    return { base, open: true, prefs, alt, speed: info };
  } catch {
    return null;
  }
}

const backups = (path: string) =>
  readdirSync(dirname(path)).filter((n) => n.startsWith(`${basename(path)}.stella-backup-`)).sort().reverse();

async function scan(chosen?: string) {
  const found = candidates();
  const path = chosen && existsSync(chosen) ? chosen : found[0];
  if (!path) return { found, path: null };
  const ini = readIni(path);
  const web = await webui(ini);
  const s = settingsFrom(ini, web?.open ? web.prefs : null);
  return {
    found, path, shown: path.startsWith(HOME + "/") ? `~${path.slice(HOME.length)}` : path, running: await running(), modified: statSync(path).mtimeMs,
    web: web ? { open: web.open, base: web.base, speed: web.speed } : null,
    findings: findings(s, web?.open ? web.alt : null),
    backups: backups(path).slice(0, 5),
  };
}

async function fix(path: string, ids: string[], how: "file" | "live") {
  const ini = readIni(path);
  const web = how === "live" ? await webui(ini) : null;
  const all = findings(settingsFrom(ini, web?.open ? web.prefs : null), web?.open ? web.alt : null).filter((f) => f.changes && ids.includes(f.id));
  if (how === "live") {
    if (!web?.open) throw new Error("qBittorrent’s Web UI didn’t answer. Close qBittorrent and fix the file instead.");
    const prefs: Record<string, unknown> = {};
    let altOff = false;
    for (const f of all) for (const c of f.changes!) for (const [k, v] of Object.entries(c.api)) k === "__altOff" ? (altOff = true) : (prefs[k] = v);
    const form = new URLSearchParams({ json: JSON.stringify(prefs) });
    const r = await fetch(`${web.base}/api/v2/app/setPreferences`, { method: "POST", body: form, headers: { Referer: web.base } });
    if (!r.ok) throw new Error(`qBittorrent refused the change (${r.status}).`);
    if (altOff && web.alt) await fetch(`${web.base}/api/v2/transfer/toggleSpeedLimitsMode`, { method: "POST", headers: { Referer: web.base } });
    return { fixed: all.map((f) => f.id), backup: null };
  }
  if (await running()) throw new Error("Close qBittorrent first. It writes its settings back when it quits, which would undo the fix.");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = `${path}.stella-backup-${stamp}`;
  copyFileSync(path, backup);
  for (const f of all) for (const c of f.changes!) iniSet(ini, c.section, c.key, c.value);
  writeFileSync(path, ini.lines.join(ini.eol));
  return { fixed: all.map((f) => f.id), backup: basename(backup) };
}

async function undo(path: string) {
  if (await running()) throw new Error("Close qBittorrent first, then Undo.");
  const last = backups(path)[0];
  if (!last) throw new Error("There’s no backup to put back.");
  copyFileSync(join(dirname(path), last), path);
  return { restored: last };
}

Bun.serve({
  port: Number(process.env.PORT) || 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    if (!TOKEN || req.headers.get("x-stella-helper-token") !== TOKEN) return new Response("forbidden", { status: 403 });
    const url = new URL(req.url);
    try {
      if (url.pathname === "/ok") return Response.json({ ok: true, version: 1 });
      const body = req.method === "POST" ? ((await req.json()) as { path?: string; ids?: string[]; how?: "file" | "live" }) : {};
      const known = (p?: string) => {
        if (!p || !(candidates().includes(p) || /qBittorrent\.(ini|conf)$/i.test(p)) || !existsSync(p)) throw new Error("That isn’t a qBittorrent settings file.");
        return p;
      };
      if (url.pathname === "/scan") return Response.json(await scan(body.path));
      if (url.pathname === "/fix") return Response.json(await fix(known(body.path), body.ids ?? [], body.how === "live" ? "live" : "file"));
      if (url.pathname === "/undo") return Response.json(await undo(known(body.path)));
    } catch (error) {
      return Response.json({ error: (error as Error)?.message || String(error) });
    }
    return new Response("not found", { status: 404 });
  },
});