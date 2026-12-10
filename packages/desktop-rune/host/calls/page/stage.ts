import type { CallPageLayout, CallPagePerson } from "../protocol";
import { placeTiles, stageTiles, type PlacedTile } from "./layout";

export type StageSource = {
  people(): CallPagePerson[];
  layout(): CallPageLayout;
  me(): { muted: boolean; deafened: boolean };
  local(): { camera: MediaStreamTrack | null; screen: MediaStreamTrack | null };
  remote(key: string, media: "camera" | "screen"): MediaStreamTrack | null;
  tile(key: string, action: "focus" | "unfocus"): void;
};

type TileView = {
  root: HTMLDivElement;
  sync(): void;
  video: HTMLVideoElement | null;
  track: MediaStreamTrack | null;
  face: HTMLDivElement;
  faceKey: string;
  label: HTMLDivElement;
  labelKey: string;
};

const CSS = `
:root{--bg:#0e0e10;--tile:#1d1d20;--ring:#2fd06b;color-scheme:dark}
:root.light{--bg:#ececef;--tile:#d7d7dc}
html,body{margin:0;height:100%;overflow:hidden;background:var(--bg);font:13px/1.3 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-user-select:none;user-select:none}
#stage{position:fixed;inset:0}
#stage[hidden]{display:none}
.tile{position:absolute;box-sizing:border-box;border-radius:10px;overflow:hidden;background:var(--tile);cursor:pointer;transition:left .18s ease,top .18s ease,width .18s ease,height .18s ease}
.tile video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;background:#000;opacity:0;transition:opacity .15s}
.tile.screen video{object-fit:contain}
.tile.live video{opacity:1}
.tile.mirror video{transform:scaleX(-1)}
.tile::after{content:"";position:absolute;inset:0;border-radius:inherit;box-shadow:inset 0 0 0 0 var(--ring);transition:box-shadow .12s;pointer-events:none}
.tile.speaking::after{box-shadow:inset 0 0 0 3px var(--ring)}
.face{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;container-type:size}
.photo{width:min(42cqh,30cqw,128px);aspect-ratio:1;border-radius:50%;display:flex;align-items:center;justify-content:center;overflow:hidden;color:#fff;font-weight:600;font-size:min(16cqh,11cqw,48px)}
.photo img{width:100%;height:100%;object-fit:cover}
.label{position:absolute;left:8px;bottom:8px;max-width:calc(100% - 16px);box-sizing:border-box;display:flex;gap:5px;align-items:center;padding:3px 7px;border-radius:6px;background:rgba(0,0,0,.6);color:#fff;font-size:12px;white-space:nowrap}
.label span{overflow:hidden;text-overflow:ellipsis}
.label svg{width:14px;height:14px;flex:none}
.strip .label{left:4px;bottom:4px;max-width:calc(100% - 8px);padding:2px 5px;font-size:11px}
`;

const icon = (paths: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const MIC_OFF = icon(`<path d="M2 2l20 20"/><path d="M15 9.3V5a3 3 0 0 0-5.7-1.3"/><path d="M9 9v3a3 3 0 0 0 5.1 2.1"/><path d="M19 10v2a7 7 0 0 1-.6 2.9M5 10v2a7 7 0 0 0 11.6 5.3"/><path d="M12 19v3"/>`);
const DEAFENED = icon(`<path d="M2 2l20 20"/><path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 2.6-6.4M8.5 3.9A9 9 0 0 1 21 12v4"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-1"/>`);
const SCREEN = icon(`<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>`);

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const initials = (name: string) =>
  name.trim().split(/\s+/).slice(0, 2).map((part) => [...part][0] ?? "").join("").toUpperCase() || "?";
const hue = (key: string) => {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return Math.round((((h >>> 0) * 0.6180339887) % 1) * 360);
};

export class Stage {
  private readonly root = document.createElement("div");
  private readonly views = new Map<string, TileView>();
  private placed: PlacedTile[] = [];
  private speaking = new Set<string>();

  constructor(private readonly source: StageSource) {
    const style = document.createElement("style");
    style.textContent = CSS;
    document.head.append(style);
    this.root.id = "stage";
    this.root.hidden = true;
    document.body.append(this.root);
    this.root.addEventListener("click", (event) => {
      const tile = (event.target as Element).closest<HTMLElement>(".tile");
      const id = tile?.dataset.id;
      if (!id || tile.dataset.kind === "avatar") return;
      this.source.tile(id, this.source.layout().focus === id ? "unfocus" : "focus");
    });
  }

  /** The video tiles on screen now (what the page pulls video for). */
  tiles(): PlacedTile[] {
    return this.root.hidden ? [] : this.placed;
  }

  render() {
    const layout = this.source.layout();
    document.documentElement.classList.toggle("light", !layout.dark);
    this.root.hidden = !layout.visible;
    if (!layout.visible) {
      this.placed = [];
      for (const view of this.views.values()) this.detach(view);
      this.views.clear();
      this.root.replaceChildren();
      return;
    }
    const people = this.source.people();
    const byKey = new Map(people.map((person) => [person.key, person]));
    const local = this.source.local();
    const tiles = stageTiles(people, { camera: !!local.camera, screen: !!local.screen }, layout.focus);
    this.placed = placeTiles(tiles, layout.focus, window.innerWidth, window.innerHeight);

    const seen = new Set<string>();
    for (const tile of this.placed) {
      const person = byKey.get(tile.key);
      if (!person) continue;
      seen.add(tile.id);
      let view = this.views.get(tile.id);
      if (!view) {
        view = this.create(tile);
        this.views.set(tile.id, view);
        this.root.append(view.root);
      }
      const style = view.root.style;
      style.left = `${tile.x}px`;
      style.top = `${tile.y}px`;
      style.width = `${tile.w}px`;
      style.height = `${tile.h}px`;
      view.root.classList.toggle("strip", tile.role === "strip");
      view.root.classList.toggle("speaking", tile.kind !== "screen" && this.speaking.has(tile.key));

      if (view.video) {
        const media = tile.kind as "camera" | "screen";
        const track = tile.me ? local[media] : this.source.remote(tile.key, media);
        this.attach(view, track);
      }

      const faceKey = `${person.name}|${person.avatarUrl ?? ""}`;
      if (faceKey !== view.faceKey) {
        view.faceKey = faceKey;
        const avatar = document.createElement("div");
        avatar.className = "photo";
        avatar.style.background = `hsl(${hue(person.key)} 45% 42%)`;
        avatar.textContent = initials(person.name);
        if (person.avatarUrl) {
          const img = document.createElement("img");
          img.alt = "";
          img.referrerPolicy = "no-referrer";
          img.addEventListener("error", () => img.remove());
          img.addEventListener("load", () => {
            avatar.textContent = "";
            avatar.append(img);
          });
          img.src = person.avatarUrl;
        }
        view.face.replaceChildren(avatar);
      }

      const state = person.me ? this.source.me() : person;
      const glyph = tile.kind === "screen" ? SCREEN : state.deafened ? DEAFENED : state.muted ? MIC_OFF : "";
      const labelKey = `${glyph}|${person.name}`;
      if (labelKey !== view.labelKey) {
        view.labelKey = labelKey;
        view.label.innerHTML = `${glyph}<span>${escape(person.name)}</span>`;
      }
    }
    for (const [id, view] of this.views) {
      if (seen.has(id)) continue;
      this.detach(view);
      view.root.remove();
      this.views.delete(id);
    }
  }

  setSpeaking(speaking: Set<string>) {
    this.speaking = speaking;
    for (const tile of this.placed) {
      if (tile.kind === "screen") continue;
      this.views.get(tile.id)?.root.classList.toggle("speaking", speaking.has(tile.key));
    }
  }

  private create(tile: PlacedTile): TileView {
    const root = document.createElement("div");
    root.className = `tile ${tile.kind}${tile.me && tile.kind === "camera" ? " mirror" : ""}`;
    root.dataset.id = tile.id;
    root.dataset.kind = tile.kind;
    const face = document.createElement("div");
    face.className = "face";
    root.append(face);
    let video: HTMLVideoElement | null = null;
    if (tile.kind !== "avatar") {
      video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.autoplay = true;
      video.disablePictureInPicture = true;
      root.append(video);
    }
    const sync = () => root.classList.toggle("live", !!video?.srcObject && video.videoWidth > 0 && !view.track?.muted);
    for (const event of ["loadeddata", "resize", "emptied"]) video?.addEventListener(event, sync);
    const label = document.createElement("div");
    label.className = "label";
    root.append(label);
    const view: TileView = { root, sync, video, track: null, face, faceKey: "", label, labelKey: "" };
    return view;
  }

  private attach(view: TileView, track: MediaStreamTrack | null) {
    if (!view.video || view.track === track) return;
    view.track?.removeEventListener("mute", view.sync);
    view.track?.removeEventListener("unmute", view.sync);
    view.track = track;
    track?.addEventListener("mute", view.sync);
    track?.addEventListener("unmute", view.sync);
    view.root.classList.remove("live");
    view.video.srcObject = track ? new MediaStream([track]) : null;
    if (track) void view.video.play().catch(() => {});
  }

  private detach(view: TileView) {
    if (view.video) view.video.srcObject = null;
    view.track?.removeEventListener("mute", view.sync);
    view.track?.removeEventListener("unmute", view.sync);
    view.track = null;
  }

  close() {
    for (const view of this.views.values()) this.detach(view);
    this.views.clear();
    this.placed = [];
    this.root.replaceChildren();
    this.root.hidden = true;
  }
}