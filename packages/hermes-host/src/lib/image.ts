import { Buffer } from "./buffer";
import { N, view } from "./natives";

type Encodable = "png" | "jpeg" | "webp";
type Input = string | ArrayBuffer | ArrayBufferView | Blob;
type ImageMetadata = { width: number; height: number; format: string };
type Resize = { width: number; height: number; fit: "fill" | "inside"; withoutEnlargement: boolean };

const DEFAULT_MAX_PIXELS = 0x3fff * 0x3fff;
const ENCODABLE = new Set<string>(["png", "jpeg", "webp"]);

const imageError = (code: string, message: string) => Object.assign(new Error(message), { code });

/** Bun.Image on the engine's image natives: the same pipeline (autoOrient → rotate → flip/flop → resize), run off the JS thread. */
export class EngineImage {
  /** @internal */ _input: Input;
  /** @internal */ _maxPixels: number;
  /** @internal */ _rotate = 0;
  /** @internal */ _flipY = false;
  /** @internal */ _flipX = false;
  /** @internal */ _resize: Resize | null = null;
  /** @internal */ _format: Encodable | null = null;
  /** @internal */ _quality = 80;
  /** @internal */ _encoded: Encodable = "png";
  width = -1;
  height = -1;

  constructor(input: Input, options?: { maxPixels?: number; autoOrient?: boolean }) {
    this._input = input;
    this._maxPixels = options?.maxPixels ?? DEFAULT_MAX_PIXELS;
  }

  resize(width: number, height?: number, options?: { fit?: "fill" | "inside"; withoutEnlargement?: boolean }) {
    this._resize = { width: Math.max(0, Math.round(width)), height: Math.max(0, Math.round(height ?? 0)), fit: options?.fit ?? "fill", withoutEnlargement: !!options?.withoutEnlargement };
    return this;
  }
  rotate(degrees: number) { this._rotate = degrees; return this; }
  flip() { this._flipY = !this._flipY; return this; }
  flop() { this._flipX = !this._flipX; return this; }
  jpeg(options?: { quality?: number }) { this._format = "jpeg"; this._quality = options?.quality ?? 80; return this; }
  png(_options?: { compressionLevel?: number }) { this._format = "png"; return this; }
  webp(options?: { quality?: number; lossless?: boolean }) { this._format = "webp"; this._quality = options?.lossless ? 100 : options?.quality ?? 80; return this; }

  async metadata(): Promise<ImageMetadata> {
    const { info } = await this._probe();
    return { width: this.width, height: this.height, format: info.format };
  }
  async bytes(): Promise<Uint8Array> {
    const { source, info } = await this._probe();
    const format = (this._encoded = this._format ?? (ENCODABLE.has(info.format) ? (info.format as Encodable) : "png"));
    const ops: Record<string, unknown> = { rotate: this._rotate, flipX: this._flipX, flipY: this._flipY };
    const r = this._resize;
    const quarter = ((this._rotate % 360) + 360) % 180 === 90;
    const [w, h] = quarter ? [this.height, this.width] : [this.width, this.height];
    if (r && !(r.withoutEnlargement && (r.width || w) >= w && (r.height || h) >= h)) ops.resize = { width: r.width, height: r.height, fit: r.fit };
    const out = await N.image.transformAsync(source, ops, { format, quality: this._quality });
    return new Uint8Array(out as ArrayBuffer);
  }
  async buffer() { const b = await this.bytes(); return Buffer.from(b.buffer as ArrayBuffer, b.byteOffset, b.byteLength); }
  toBuffer() { return this.buffer(); }
  async toBase64() { return (await this.buffer()).toString("base64"); }
  async dataurl() { const base64 = await this.toBase64(); return `data:image/${this._encoded};base64,${base64}`; }
  async blob() { const bytes = await this.bytes(); return new Blob([bytes as BlobPart], { type: `image/${this._encoded}` }); }

  /** @internal */ async _probe(): Promise<{ source: string | Uint8Array; info: { width: number; height: number; format: string; orientation: number } }> {
    const input = this._input;
    const source = typeof input === "string" ? input : input instanceof ArrayBuffer ? new Uint8Array(input) : ArrayBuffer.isView(input) ? view(input) : new Uint8Array(await input.arrayBuffer());
    const info = N.image.probe(source);
    if (!info) throw imageError("ERR_IMAGE_UNKNOWN_FORMAT", "Bun.Image: the input is not an image it can decode");
    if (info.width * info.height > this._maxPixels) throw imageError("ERR_IMAGE_TOO_MANY_PIXELS", `Bun.Image: ${info.width}×${info.height} is over maxPixels`);
    const turned = info.orientation >= 5 && info.orientation <= 8;
    this.width = turned ? info.height : info.width;
    this.height = turned ? info.width : info.height;
    return { source, info };
  }
}
