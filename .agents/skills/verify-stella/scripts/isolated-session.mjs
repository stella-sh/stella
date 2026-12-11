#!/usr/bin/env node
// Run a command in a fully isolated Linux desktop session: HOME, every XDG base folder and the runtime
// folder under a throwaway root outside the real home, its own D-Bus session bus, and (with --keyring) its
// own unlocked gnome-keyring. For any ad-hoc test of a keyring, Secret Service, portal or other program
// that writes under XDG folders: nothing it does reaches the user's real keyring, config or session.
//
//   node .agents/skills/verify-stella/scripts/isolated-session.mjs [--keyring [--password <pw>]] [--root <dir>] [--keep] -- <command> [args…]
//
// The environment starts empty (as `env -i`) plus PATH, locale, TERM and USER: agent shells export
// XDG_DATA_HOME and friends pointing at the real home, which outlive a HOME change; pass what the command
// needs after `--` with `env NAME=value …`. --root (default: a new folder in /var/tmp, deleted on exit unless
// --keep; a given root is kept) gets home/, run/ and dbus.conf; with --keyring it must be outside the real home.
// Exits with the command's status; every process it started (bus, keyring) is stopped by PID on exit.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isolatedXdgEnv, keyringDaemonRefusal, realUserHome } from "../cli/isolation.mjs";

const fail = (message) => {
  process.stderr.write(`isolated-session: ${message}\n`);
  process.exit(2);
};

if (process.platform !== "linux") fail("Linux only (macOS and Windows have no XDG session to isolate).");

const argv = process.argv.slice(2);
const dash = argv.indexOf("--");
if (dash < 0 || dash === argv.length - 1) fail("usage: isolated-session.mjs [--keyring [--password <pw>]] [--root <dir>] [--keep] -- <command> [args…]");
const opts = argv.slice(0, dash);
const command = argv.slice(dash + 1);
const flag = (name) => opts.includes(name);
const value = (name) => {
  const i = opts.indexOf(name);
  return i >= 0 ? opts[i + 1] : undefined;
};

const realHome = realUserHome();
const tempBase = existsSync("/var/tmp") ? "/var/tmp" : "/tmp";
const givenRoot = value("--root");
const root = givenRoot ? path.resolve(givenRoot) : mkdtempSync(path.join(tempBase, "stella-iso-"));
const ownsRoot = !givenRoot;
const keep = flag("--keep");

const home = path.join(root, "home");
const runtime = path.join(root, "run");
for (const dir of [home, runtime]) mkdirSync(dir, { recursive: true, mode: 0o700 });

const env = {};
for (const key of ["PATH", "LANG", "LANGUAGE", "TZ", "TERM", "USER", "LOGNAME", "SHELL", "COLORTERM"]) if (process.env[key]) env[key] = process.env[key];
for (const [key, val] of Object.entries(process.env)) if (key.startsWith("LC_") && val) env[key] = val;
Object.assign(env, isolatedXdgEnv(home, runtime));
for (const key of ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) mkdirSync(env[key], { recursive: true, mode: 0o700 });

const pids = [];
const stopAll = () => {
  for (const pid of pids.reverse()) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  pids.length = 0;
  if (ownsRoot && !keep) rmSync(root, { recursive: true, force: true });
};
const bail = (message) => {
  stopAll();
  fail(message);
};

// A keyring's data folder must not resolve inside the real home: checked before anything starts.
const probe = flag("--keyring") && keyringDaemonRefusal({ ...env, DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(runtime, "bus")}` });
if (probe) bail(`refusing --keyring: ${probe}. Pass a --root outside ${realHome} (the default is a new folder in ${tempBase}).`);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Own session bus. No service folders: nothing is activated on demand, so a test sees only what it starts.
const socket = path.join(runtime, "bus");
const conf = path.join(root, "dbus.conf");
writeFileSync(conf, `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:path=${socket}</listen><auth>EXTERNAL</auth>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>
`);
const bus = spawn("dbus-daemon", [`--config-file=${conf}`, "--nofork", "--nopidfile"], { env, stdio: ["ignore", "ignore", "inherit"] });
let busError;
bus.on("error", (error) => {
  busError = error.message;
});
if (bus.pid) pids.push(bus.pid);
for (let i = 0; i < 100 && !busError && !existsSync(socket); i++) await sleep(30);
if (busError || !existsSync(socket)) bail(`the session bus did not start${busError ? `: ${busError}` : ""}`);
env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${socket}`;

const nameHasOwner = (name) =>
  spawnSync("dbus-send", [`--bus=${env.DBUS_SESSION_BUS_ADDRESS}`, "--print-reply", "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.NameHasOwner", `string:${name}`], { env, encoding: "utf8" }).stdout?.includes("boolean true");

if (flag("--keyring")) {
  const refusal = keyringDaemonRefusal(env);
  if (refusal) bail(`refusing to start gnome-keyring-daemon: ${refusal}`);
  const password = value("--password") ?? "stella-test";
  const daemon = spawn("gnome-keyring-daemon", ["--foreground", "--unlock", "--components=secrets", `--control-directory=${path.join(runtime, "keyring")}`], { env, stdio: ["pipe", "ignore", "inherit"] });
  let daemonError;
  daemon.on("error", (error) => {
    daemonError = error.message;
  });
  if (daemon.pid) pids.push(daemon.pid);
  daemon.stdin.end(password);
  for (let i = 0; i < 100 && !daemonError && !nameHasOwner("org.freedesktop.secrets"); i++) await sleep(50);
  if (daemonError || !nameHasOwner("org.freedesktop.secrets")) bail(`gnome-keyring-daemon did not take org.freedesktop.secrets${daemonError ? `: ${daemonError}` : ""}`);
}

process.stderr.write(`isolated-session: root ${root}${ownsRoot && !keep ? " (deleted on exit)" : ""}\n`);
const child = spawn(command[0], command.slice(1), { env, stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
const status = await new Promise((resolve) => {
  child.on("error", (error) => {
    process.stderr.write(`isolated-session: ${command[0]}: ${error.message}\n`);
    resolve(127);
  });
  child.on("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
});
stopAll();
process.exit(status);
