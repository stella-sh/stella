export const RAW_SHELL_OUTPUT_MAX_BYTES = 1024 * 1024;
const omissionMarker = (omittedBytes) =>
  `... ${omittedBytes} bytes omitted ...`;

export const splitUtf8TextByBytes = (text, maxBytes) => {
  const budget = Math.max(1, Math.floor(maxBytes));
  if (!text) return [];
  const length = text.length;
  if (length * 3 <= budget) return [text];
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= budget) return [text];
  const frames = [];
  if (totalBytes === length) {
    // Pure ASCII: 1 UTF-16 code unit === 1 UTF-8 byte.
    for (let offset = 0; offset < length; offset += budget) {
      frames.push(text.slice(offset, offset + budget));
    }
    return frames;
  }
  let frameStart = 0;
  let frameBytes = 0;
  let index = 0;
  while (index < length) {
    const code = text.charCodeAt(index);
    let charBytes;
    let step = 1;
    if (code < 0x80) {
      charBytes = 1;
    } else if (code < 0x800) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4;
        step = 2;
      } else {
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }
    if (frameBytes > 0 && frameBytes + charBytes > budget) {
      frames.push(text.slice(frameStart, index));
      frameStart = index;
      frameBytes = 0;
    }
    frameBytes += charBytes;
    index += step;
  }
  if (frameStart < length) frames.push(text.slice(frameStart));
  return frames;
};
const SLAB_SIZE = 16 * 1024;
const INITIAL_SLAB_MIN = 256;

const appendToSlabs = (slabs, lastUsed, budget, currentLength, chunk, start, length) => {
  let offset = start;
  let remaining = length;
  let used = lastUsed;
  let total = currentLength;
  while (remaining > 0) {
    let slab = slabs.length > 0 ? slabs[slabs.length - 1] : null;
    if (slab === null || used >= slab.length) {
      const budgetLeft = budget - total;
      const slabSize =
        slabs.length === 0
          ? Math.min(SLAB_SIZE, Math.max(INITIAL_SLAB_MIN, remaining), budgetLeft)
          : Math.min(SLAB_SIZE, budgetLeft);
      slab = Buffer.allocUnsafe(slabSize);
      slabs.push(slab);
      used = 0;
    }
    const copyLen = Math.min(remaining, slab.length - used);
    chunk.copy(slab, used, offset, offset + copyLen);
    used += copyLen;
    offset += copyLen;
    remaining -= copyLen;
    total += copyLen;
  }
  return used;
};

export class HeadTailOutputBuffer {
  #maxBytes;
  #headBudget;
  #tailBudget;
  #headSlabs = [];
  #headLastUsed = 0;
  #headLength = 0;
  #tailSlabs = [];
  #tailLastUsed = 0;
  #tailLength = 0;
  #tailRing = null;
  #tailWritePos = 0;
  #omittedBytes = 0;
  constructor(maxBytes = RAW_SHELL_OUTPUT_MAX_BYTES) {
    this.#maxBytes = Math.max(0, Math.floor(maxBytes));
    this.#headBudget = Math.floor(this.#maxBytes / 2);
    this.#tailBudget = this.#maxBytes - this.#headBudget;
  }
  pushText(text) {
    if (!text) return;
    this.push(Buffer.from(text, "utf8"));
  }
  push(chunk) {
    if (chunk.length === 0) return;
    if (this.#maxBytes === 0) {
      this.#omittedBytes += chunk.length;
      return;
    }
    const remainingHead = this.#headBudget - this.#headLength;
    const headLength = Math.min(Math.max(0, remainingHead), chunk.length);
    if (headLength > 0) {
      this.#headLastUsed = appendToSlabs(
        this.#headSlabs,
        this.#headLastUsed,
        this.#headBudget,
        this.#headLength,
        chunk,
        0,
        headLength,
      );
      this.#headLength += headLength;
    }
    if (headLength < chunk.length) {
      this.#pushTail(chunk.subarray(headLength));
    }
  }
  snapshot() {
    const retainedBytes = this.#headLength + this.#tailLength;
    const totalBytes = retainedBytes + this.#omittedBytes;
    if (totalBytes === 0) {
      return {
        text: "",
        retainedBytes: 0,
        omittedBytes: 0,
        totalBytes: 0,
      };
    }
    if (this.#omittedBytes === 0 && this.#tailRing === null) {
      const totalSlabs = this.#headSlabs.length + this.#tailSlabs.length;
      if (totalSlabs === 1) {
        const only =
          this.#headSlabs.length === 1
            ? this.#headSlabs[0].subarray(0, this.#headLastUsed)
            : this.#tailSlabs[0].subarray(0, this.#tailLastUsed);
        return {
          text: only.toString("utf8"),
          retainedBytes,
          omittedBytes: 0,
          totalBytes,
        };
      }
    }
    const parts = [];
    const headLastIdx = this.#headSlabs.length - 1;
    for (let i = 0; i < headLastIdx; i++) {
      parts.push(this.#headSlabs[i]);
    }
    if (headLastIdx >= 0) {
      parts.push(this.#headSlabs[headLastIdx].subarray(0, this.#headLastUsed));
    }
    if (this.#omittedBytes > 0) {
      parts.push(Buffer.from(`\n${omissionMarker(this.#omittedBytes)}\n`, "utf8"));
    }
    if (this.#tailRing !== null) {
      if (this.#tailWritePos === 0) {
        parts.push(this.#tailRing);
      } else {
        parts.push(
          this.#tailRing.subarray(this.#tailWritePos),
          this.#tailRing.subarray(0, this.#tailWritePos),
        );
      }
    } else {
      const tailLastIdx = this.#tailSlabs.length - 1;
      for (let i = 0; i < tailLastIdx; i++) {
        parts.push(this.#tailSlabs[i]);
      }
      if (tailLastIdx >= 0) {
        parts.push(this.#tailSlabs[tailLastIdx].subarray(0, this.#tailLastUsed));
      }
    }
    return {
      text: Buffer.concat(parts).toString("utf8"),
      retainedBytes,
      omittedBytes: this.#omittedBytes,
      totalBytes,
    };
  }
  drain() {
    const snapshot = this.snapshot();
    this.#headSlabs = [];
    this.#headLastUsed = 0;
    this.#headLength = 0;
    this.#tailSlabs = [];
    this.#tailLastUsed = 0;
    this.#tailLength = 0;
    this.#tailRing = null;
    this.#tailWritePos = 0;
    this.#omittedBytes = 0;
    return snapshot;
  }
  #pushTail(chunk) {
    const len = chunk.length;
    if (len === 0) return;
    if (this.#tailBudget === 0) {
      this.#omittedBytes += len;
      return;
    }
    if (len >= this.#tailBudget) {
      const keptStart = len - this.#tailBudget;
      this.#omittedBytes += this.#tailLength + keptStart;
      if (this.#tailRing === null) {
        this.#tailRing = Buffer.allocUnsafe(this.#tailBudget);
        this.#tailSlabs = [];
        this.#tailLastUsed = 0;
      }
      chunk.copy(this.#tailRing, 0, keptStart, len);
      this.#tailWritePos = 0;
      this.#tailLength = this.#tailBudget;
      return;
    }
    if (this.#tailRing === null) {
      if (this.#tailLength + len <= this.#tailBudget) {
        this.#tailLastUsed = appendToSlabs(
          this.#tailSlabs,
          this.#tailLastUsed,
          this.#tailBudget,
          this.#tailLength,
          chunk,
          0,
          len,
        );
        this.#tailLength += len;
        return;
      }
      const excess = this.#tailLength + len - this.#tailBudget;
      this.#omittedBytes += excess;
      const ring = Buffer.allocUnsafe(this.#tailBudget);
      let skip = excess;
      let pos = 0;
      const tailLastIdx = this.#tailSlabs.length - 1;
      for (let i = 0; i <= tailLastIdx; i++) {
        const slab = this.#tailSlabs[i];
        const slabLen = i === tailLastIdx ? this.#tailLastUsed : slab.length;
        if (skip >= slabLen) {
          skip -= slabLen;
          continue;
        }
        pos += slab.copy(ring, pos, skip, slabLen);
        skip = 0;
      }
      pos += chunk.copy(ring, pos, skip);
      this.#tailRing = ring;
      this.#tailWritePos = pos % this.#tailBudget;
      this.#tailSlabs = [];
      this.#tailLastUsed = 0;
      this.#tailLength = this.#tailBudget;
      return;
    }
    this.#omittedBytes += len;
    const firstPart = Math.min(len, this.#tailBudget - this.#tailWritePos);
    chunk.copy(this.#tailRing, this.#tailWritePos, 0, firstPart);
    if (firstPart < len) {
      chunk.copy(this.#tailRing, 0, firstPart, len);
    }
    this.#tailWritePos = (this.#tailWritePos + len) % this.#tailBudget;
  }
}
