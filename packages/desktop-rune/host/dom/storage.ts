import { nativeClearTimeout, nativeSetTimeout } from "../kernel/native-timers";
import { registerHibernateHold } from "@stella/node-shared/shared/hibernate-holds";

export type UiStateBackend = {
  snapshot(): Record<string, string>;
  apply(changes: Record<string, string | null>): void;
  clear(): void;
  onChanged(listener: (changes: Record<string, string | null>) => void): () => void;
};

export class MemoryStorage {
  protected readonly values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(String(key)) ?? null; }
  setItem(key: string, value: string) { this.values.set(String(key), String(value)); }
  removeItem(key: string) { this.values.delete(String(key)); }
  clear() { this.values.clear(); }
}

const FLUSH_DELAY_MS = 10;
// While the window's desktop bridge is between hosts (an in-place update swapping Stella's host), a batch is held
// and offered again on this schedule; the last delay repeats until the bridge takes it.
const RETRY_DELAYS_MS = [50, 200, 1000];

// The kernel's localStorage outlives every host and UI generation, so its flush runs on the kernel's own timers:
// a timer a generation owned would be dropped with that generation, and the batch with it.
export class UiStateStorage extends MemoryStorage {
  private pending: Record<string, string | null> = {};
  private clearPending = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retries = 0;

  constructor(private readonly backend: UiStateBackend) {
    super();
    registerHibernateHold({ key: "ui-state", blocker: () => null, carry: () => this.flush() });
    for (const [key, value] of Object.entries(backend.snapshot() ?? {})) this.values.set(key, value);
    backend.onChanged((changes) => {
      for (const [key, value] of Object.entries(changes ?? {})) {
        const old = this.values.get(key) ?? null;
        if (old === value) continue;
        if (value === null) this.values.delete(key); else this.values.set(key, value);
        globalThis.dispatchEvent(Object.assign(new Event("storage"), { key, oldValue: old, newValue: value, storageArea: this, url: "" }));
      }
    });
  }

  override setItem(key: string, value: string) {
    super.setItem(key, value);
    this.queue(String(key), String(value));
  }

  override removeItem(key: string) {
    super.removeItem(key);
    this.queue(String(key), null);
  }

  override clear() {
    super.clear();
    this.pending = {};
    this.clearPending = true;
    this.flush();
  }

  private queue(key: string, value: string | null) {
    this.pending[key] = value;
    this.timer ??= nativeSetTimeout(() => this.flush(), FLUSH_DELAY_MS);
  }

  flush() {
    if (this.timer !== null) {
      nativeClearTimeout(this.timer);
      this.timer = null;
    }
    if (this.clearPending) {
      if (!this.offer(() => this.backend.clear())) return;
      this.clearPending = false;
    }
    const changes = this.pending;
    this.pending = {};
    if (Object.keys(changes).length > 0 && !this.offer(() => this.backend.apply(changes))) {
      this.pending = { ...changes, ...this.pending };
      return;
    }
    this.retries = 0;
  }

  private offer(write: () => void): boolean {
    try {
      write();
      return true;
    } catch (error) {
      if (this.retries === 0) {
        console.warn("[dom] localStorage: the desktop bridge isn't taking writes right now; holding them until it is:", error instanceof Error ? error.message : error);
      }
      const delay = RETRY_DELAYS_MS[Math.min(this.retries, RETRY_DELAYS_MS.length - 1)];
      this.retries++;
      this.timer = nativeSetTimeout(() => this.flush(), delay);
      return false;
    }
  }
}