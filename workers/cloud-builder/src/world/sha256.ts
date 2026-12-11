import { createHash, type Hash } from "node:crypto";

export const sha256BytesHexSync = (input: Uint8Array): string =>
  createHash("sha256").update(input).digest("hex");

export const sha256StringHexSync = (input: string): string =>
  createHash("sha256").update(input, "utf8").digest("hex");

export class IncrementalSha256 {
  private readonly hash: Hash = createHash("sha256");

  update(input: Uint8Array): void {
    this.hash.update(input);
  }

  digestHex(): string {
    return this.hash.digest("hex");
  }
}
