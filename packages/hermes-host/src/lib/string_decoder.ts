import { Buffer } from "./buffer";

type Enc = "utf8" | "utf16le" | "base64" | "base64url" | "hex" | "latin1" | "ascii";
const normalize = (encoding: string | undefined): Enc => {
  const e = String(encoding ?? "utf8").toLowerCase();
  if (e === "utf8" || e === "utf-8") return "utf8";
  if (e === "ucs2" || e === "ucs-2" || e === "utf16le" || e === "utf-16le") return "utf16le";
  if (e === "binary" || e === "latin1") return "latin1";
  if (e === "base64" || e === "base64url" || e === "hex" || e === "ascii") return e;
  throw Object.assign(new TypeError(`Unknown encoding: ${encoding}`), { code: "ERR_UNKNOWN_ENCODING" });
};

/** Node's StringDecoder: bytes to text across chunk boundaries, holding back an incomplete character until its rest arrives. A UTF-8 BOM is kept, as Node's byte streams keep it. */
export class StringDecoder {
  readonly encoding: Enc;
  private readonly utf8: TextDecoder | null;
  private held: Uint8Array = new Uint8Array(0);
  constructor(encoding?: string) {
    this.encoding = normalize(encoding);
    this.utf8 = this.encoding === "utf8" ? new TextDecoder("utf-8", { ignoreBOM: true }) : null;
  }
  write(chunk: Uint8Array | string): string {
    if (typeof chunk === "string") return chunk;
    if (this.utf8) return this.utf8.decode(chunk, { stream: true });
    const unit = this.encoding === "utf16le" ? 2 : this.encoding === "base64" || this.encoding === "base64url" ? 3 : 1;
    let bytes = chunk;
    if (this.held.length) { const joined = new Uint8Array(this.held.length + chunk.length); joined.set(this.held); joined.set(chunk, this.held.length); bytes = joined; }
    let cut = bytes.length - (bytes.length % unit);
    if (this.encoding === "utf16le" && cut >= 2) {
      const last = bytes[cut - 2]! | (bytes[cut - 1]! << 8);
      if (last >= 0xd800 && last <= 0xdbff) cut -= 2;
    }
    this.held = bytes.slice(cut);
    return cut ? Buffer.from(bytes.buffer, bytes.byteOffset, cut).toString(this.encoding) : "";
  }
  end(chunk?: Uint8Array | string): string {
    const head = chunk === undefined ? "" : this.write(chunk);
    if (this.utf8) return head + this.utf8.decode();
    const rest = this.held;
    this.held = new Uint8Array(0);
    if (!rest.length) return head;
    if (this.encoding === "utf16le") return head + Buffer.from(rest.buffer, rest.byteOffset, rest.length - (rest.length % 2)).toString("utf16le");
    return head + Buffer.from(rest).toString(this.encoding);
  }
}