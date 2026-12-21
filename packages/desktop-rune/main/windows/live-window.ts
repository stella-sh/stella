import { BrowserWindow, screen, type Display } from "../../host/platform/index.ts";
import type { LiveState } from "@stella/contracts/desktop/live-control";
import { liveControlChanged } from "../api/events.js";
import { STELLA_CAPTURE_EXCLUDED_TITLE_PREFIXES } from "../window-capture.js";
import { loadWindow } from "./window-load.js";

/** Tall enough for the orb, its pill and the consent card; the rest of the strip is empty and lets clicks through. */
const HEIGHT = 420;
/** The orb's middle, from the strip's top. */
const ORB_Y = 44;

type Options = { sessionPartition: string; setupExternalLinkHandlers: (window: BrowserWindow) => void };

/**
 * The orb's window: a see-through strip along the top of the screen the person is on. The orb moves, grows its field
 * and snaps to a corner inside it, so the window itself never resizes. Clicks fall through except where the interface
 * says the pointer is over something of its own.
 */
export class LiveWindow {
  private window: BrowserWindow | null = null;
  private loaded = false;
  private orbX = 0.5;

  constructor(private readonly options: Options) {}

  get contents() {
    return this.window && !this.window.isDestroyed() ? this.window.webContents : null;
  }

  /** The orb in screen points: where Stella's pointer sets out from. */
  home(): { x: number; y: number } {
    const area = this.window && !this.window.isDestroyed() ? this.window.getBounds() : this.strip(screen.getPrimaryDisplay());
    return { x: area.x + area.width * this.orbX, y: area.y + ORB_Y };
  }

  setOrb(fraction: number): void {
    if (fraction >= 0 && fraction <= 1) this.orbX = fraction;
  }

  async show(): Promise<void> {
    const window = this.create();
    window.setBounds(this.strip(screen.getDisplayNearestPoint(screen.getCursorScreenPoint())));
    if (!this.loaded) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3_000);
        window.webContents.once("did-finish-load", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      this.loaded = true;
    }
    window.setIgnoreMouseEvents(true, { forward: true });
    window.showInactive();
    window.moveTop();
  }

  send(state: LiveState): void {
    const contents = this.contents;
    if (contents) liveControlChanged.send(contents, state);
  }

  /** The pointer is over the orb, its pill or its field. */
  setInteractive(on: boolean): void {
    this.window?.setIgnoreMouseEvents(!on, on ? undefined : { forward: true });
  }

  /** Takes the keyboard for the talk-or-type field without bringing Stella forward, and gives it back. */
  setTyping(on: boolean): void {
    if (!this.window || this.window.isDestroyed()) return;
    if (on) this.window.focus();
    else if (this.window.isFocused()) this.window.blur();
  }

  hide(): void {
    if (!this.window || this.window.isDestroyed()) return;
    this.setTyping(false);
    this.window.setIgnoreMouseEvents(true, { forward: true });
    this.window.hide();
  }

  destroy(): void {
    if (this.window && !this.window.isDestroyed()) {
      this.window.removeAllListeners("close");
      this.window.destroy();
    }
    this.window = null;
    this.loaded = false;
  }

  private strip(display: Display) {
    const { x, y, width } = display.workArea;
    return { x, y, width, height: HEIGHT };
  }

  private create(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const window = new BrowserWindow({
      ...this.strip(screen.getPrimaryDisplay()),
      type: "panel",
      frame: false,
      transparent: true,
      resizable: false,
      skipTaskbar: true,
      focusable: true,
      show: false,
      title: STELLA_CAPTURE_EXCLUDED_TITLE_PREFIXES[0],
      backgroundColor: "#00000000",
      webPreferences: { partition: this.options.sessionPartition },
    });
    this.window = window;
    this.loaded = false;
    this.options.setupExternalLinkHandlers(window);
    window.setAlwaysOnTop(true);
    // Never in what Stella (or anything else) captures of the screen.
    window.setContentProtection(true);
    window.setIgnoreMouseEvents(true, { forward: true });
    window.on("close", (event) => event.preventDefault());
    window.on("closed", () => {
      if (this.window === window) this.window = null;
      this.loaded = false;
    });
    loadWindow(window, { mode: "live" });
    return window;
  }
}