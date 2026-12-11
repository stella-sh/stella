import { steadyNow } from "@stella/contracts/server-clock";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { Bus, type Message } from "@stella/node-shared/shared/dbus.js";
import { forkTimeoutFiber } from "../cli/effect-runtime.js";

const POLL_MS = 1_000;
const SIGNAL_DEBOUNCE_MS = 50;
const DBUS_SETUP_TIMEOUT_MS = 2_000;
const DEFAULT_SYSTEM_BUS_SOCKET = "/run/dbus/system_bus_socket";
const NETWORK_MANAGERS = [
  "org.freedesktop.NetworkManager",
  "org.freedesktop.network1",
] as const;
const NETWORK_MANAGER_SET = new Set<string>(NETWORK_MANAGERS);
const LINUX_NETWORK_MATCH_RULES = [
  "type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='org.freedesktop.NetworkManager'",
  "type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='org.freedesktop.network1'",
  "type='signal',interface='org.freedesktop.NetworkManager'",
  "type='signal',interface='org.freedesktop.DBus.Properties',path_namespace='/org/freedesktop/NetworkManager'",
  "type='signal',interface='org.freedesktop.DBus.Properties',path_namespace='/org/freedesktop/network1'",
] as const;

export type NetworkChange = { at: number; lost: boolean };

const listeners = new Set<(change: NetworkChange) => void>();
let addresses: ReadonlySet<string> = new Set();
let cancelPoll: (() => void) | null = null;
let cancelDebounce: (() => void) | null = null;
let activeBus: Bus | null = null;
let watchGeneration = 0;

const routableAddresses = (): ReadonlySet<string> => {
  const found = new Set<string>();
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.address.startsWith("169.254.") || /^fe[89ab]/i.test(entry.address)) continue;
      found.add(`${name} ${entry.address}`);
    }
  }
  return found;
};

const checkNow = (): void => {
  const before = addresses;
  addresses = routableAddresses();
  const lost = [...before].some((address) => !addresses.has(address));
  const gained = [...addresses].some((address) => !before.has(address));
  if (!lost && !gained) return;
  const change: NetworkChange = { at: steadyNow(), lost };
  for (const listener of [...listeners]) listener(change);
};

const stopPollFallback = (): void => {
  cancelPoll?.();
  cancelPoll = null;
};

const startPollFallback = (generation: number): void => {
  if (generation !== watchGeneration || listeners.size === 0 || cancelPoll) return;
  const poll = (): void => {
    if (generation !== watchGeneration || listeners.size === 0) {
      cancelPoll = null;
      return;
    }
    cancelPoll = forkTimeoutFiber(POLL_MS, poll);
    checkNow();
  };
  cancelPoll = forkTimeoutFiber(POLL_MS, poll);
};

const scheduleSignalCheck = (generation: number): void => {
  if (generation !== watchGeneration || listeners.size === 0) return;
  if (cancelDebounce) return;
  cancelDebounce = forkTimeoutFiber(SIGNAL_DEBOUNCE_MS, () => {
    cancelDebounce = null;
    if (generation !== watchGeneration || listeners.size === 0) return;
    checkNow();
  });
};

const resolveLinuxSystemBusAddress = (): string | null => {
  const configured = process.env.DBUS_SYSTEM_BUS_ADDRESS?.trim();
  if (configured) {
    const pathMatch = /^unix:path=([^,;]+)/.exec(configured);
    if (pathMatch && !existsSync(decodeURIComponent(pathMatch[1]!))) {
      return null;
    }
    return configured;
  }
  return existsSync(DEFAULT_SYSTEM_BUS_SOCKET)
    ? `unix:path=${DEFAULT_SYSTEM_BUS_SOCKET}`
    : null;
};

const startLinuxDbusWatch = (generation: number): void => {
  if (process.platform !== "linux") return;
  const busAddress = resolveLinuxSystemBusAddress();
  if (!busAddress) return;
  void (async () => {
    let bus: Bus | null = null;
    try {
      bus = await Bus.connect(busAddress, DBUS_SETUP_TIMEOUT_MS);
      bus.unref();
      if (generation !== watchGeneration || listeners.size === 0) {
        bus.close();
        return;
      }
      const ownedManagers = new Set<string>();
      let verified = false;
      const handleSignal = (message: Message) => {
        if (generation !== watchGeneration || listeners.size === 0) return;
        if (
          message.iface === "org.freedesktop.DBus" &&
          message.member === "NameOwnerChanged"
        ) {
          const [name, _oldOwner, newOwner] = message.body as [
            unknown,
            unknown,
            unknown,
          ];
          if (typeof name === "string" && NETWORK_MANAGER_SET.has(name)) {
            if (typeof newOwner === "string" && newOwner.length > 0) {
              ownedManagers.add(name);
              if (verified) {
                stopPollFallback();
                scheduleSignalCheck(generation);
              }
            } else {
              ownedManagers.delete(name);
              if (verified && ownedManagers.size === 0) {
                checkNow();
                startPollFallback(generation);
              }
            }
          }
          return;
        }
        scheduleSignalCheck(generation);
      };
      bus.onSignal(handleSignal);
      bus.onClose(() => {
        if (activeBus === bus) activeBus = null;
        if (generation === watchGeneration && listeners.size > 0) {
          checkNow();
          startPollFallback(generation);
        }
      });
      // Subscribe to NameOwnerChanged and network signals BEFORE querying NameHasOwner
      // so a manager dropping its bus name during setup cannot be missed.
      await Promise.all(
        LINUX_NETWORK_MATCH_RULES.map((rule) =>
          bus!.call(
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "AddMatch",
            "s",
            [rule],
            DBUS_SETUP_TIMEOUT_MS,
          ),
        ),
      );
      const ownerChecks = await Promise.all(
        NETWORK_MANAGERS.map(async (name) => {
          const [owned] = await bus!.call(
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "NameHasOwner",
            "s",
            [name],
            DBUS_SETUP_TIMEOUT_MS,
          );
          return { name, owned: owned === true };
        }),
      );
      if (generation !== watchGeneration || listeners.size === 0) {
        bus.close();
        return;
      }
      for (const { name, owned } of ownerChecks) {
        if (owned) ownedManagers.add(name);
      }
      verified = true;
      if (ownedManagers.size === 0) {
        // Neither NetworkManager nor systemd-networkd owns a name on this bus:
        // keep polling active and drop the unused bus socket.
        bus.close();
        startPollFallback(generation);
        return;
      }
      activeBus = bus;
      stopPollFallback();
      checkNow();
    } catch {
      bus?.close();
      if (generation === watchGeneration && listeners.size > 0) {
        startPollFallback(generation);
      }
    }
  })();
};

export const watchNetwork = (listener: (change: NetworkChange) => void): (() => void) => {
  const wasEmpty = listeners.size === 0;
  listeners.add(listener);
  if (wasEmpty) {
    watchGeneration += 1;
    const generation = watchGeneration;
    addresses = routableAddresses();
    // Keep polling armed until Linux D-Bus verifies an active network manager owns its bus name.
    startPollFallback(generation);
    startLinuxDbusWatch(generation);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    watchGeneration += 1;
    stopPollFallback();
    cancelDebounce?.();
    cancelDebounce = null;
    activeBus?.close();
    activeBus = null;
  };
};
