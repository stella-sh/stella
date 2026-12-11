export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024;

export type TruncatedBy = "lines" | "bytes" | null;

export type TruncationResult = {
  content: string;
  truncated: boolean;
  truncatedBy: TruncatedBy;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
  outputBytes: number;
  lastLinePartial: boolean;
  firstLineExceedsLimit: boolean;
  maxLines: number;
  maxBytes: number;
};

export type TruncationOptions = {
  maxLines?: number;
  maxBytes?: number;
};

type RuntimeBuffer = {
  byteLength(content: string, encoding: "utf8"): number;
};

const runtimeBuffer = (globalThis as { Buffer?: RuntimeBuffer }).Buffer;
const nonAsciiPattern = /[^\x00-\x7f]/;

export function utf8ByteLength(content: string): number {
  if (runtimeBuffer) return runtimeBuffer.byteLength(content, "utf8");

  const firstNonAscii = content.search(nonAsciiPattern);
  if (firstNonAscii === -1) return content.length;

  let bytes = firstNonAscii;
  for (let i = firstNonAscii; i < content.length; i++) {
    const code = content.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < content.length) {
      const next = content.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function countLines(content: string): number {
  const len = content.length;
  if (len === 0) return 0;
  let count = 1;
  let pos = 0;
  const limit = content.charCodeAt(len - 1) === 10 ? len - 1 : len;
  while (pos < limit) {
    const nl = content.indexOf("\n", pos);
    if (nl === -1 || nl >= limit) break;
    count += 1;
    pos = nl + 1;
  }
  return count;
}

export function splitLinesForCounting(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split("\n");
  if (content.endsWith("\n")) lines.pop();
  return lines;
}

function replaceUnpairedSurrogates(content: string): string {
  let output = "";
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < content.length) {
        const next = content.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          output += content[i] + content[i + 1];
          i++;
          continue;
        }
      }
      output += "\uFFFD";
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      output += "\uFFFD";
    } else {
      output += content[i];
    }
  }
  return output;
}

/**
 * Extracts a head slice fitting within maxLines and maxBytes without scanning
 * or splitting lines beyond the window.
 */
export function extractHeadSlice(
  content: string,
  maxBytes: number,
  maxLines: number,
): {
  content: string;
  outputLines: number;
  outputBytes: number;
  truncatedBy: "lines" | "bytes";
  firstLineExceedsLimit: boolean;
} {
  const len = content.length;
  const endLimit = len > 0 && content.charCodeAt(len - 1) === 10 ? len - 1 : len;
  if (len === 0 || maxLines <= 0) {
    return {
      content: "",
      outputLines: 0,
      outputBytes: 0,
      truncatedBy: "lines",
      firstLineExceedsLimit: false,
    };
  }
  const firstNl = content.indexOf("\n");
  const firstEnd = firstNl === -1 || firstNl > endLimit ? endLimit : firstNl;
  const firstLineBytes = utf8ByteLength(content.slice(0, firstEnd));
  if (firstLineBytes > maxBytes) {
    return {
      content: "",
      outputLines: 0,
      outputBytes: 0,
      truncatedBy: "bytes",
      firstLineExceedsLimit: true,
    };
  }

  let outputLines = 1;
  let outputBytes = firstLineBytes;
  let sliceEnd = firstEnd;
  let pos = firstEnd + 1;
  let truncatedBy: "lines" | "bytes" = "lines";

  while (pos <= endLimit && outputLines < maxLines) {
    const nl = content.indexOf("\n", pos);
    const lineEnd = nl === -1 || nl > endLimit ? endLimit : nl;
    const lineBytes = utf8ByteLength(content.slice(pos, lineEnd)) + 1;
    if (outputBytes + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    outputLines += 1;
    outputBytes += lineBytes;
    sliceEnd = lineEnd;
    if (nl === -1 || lineEnd >= endLimit) break;
    pos = lineEnd + 1;
  }

  if (outputLines >= maxLines && outputBytes <= maxBytes) {
    truncatedBy = "lines";
  }

  return {
    content: content.slice(0, sliceEnd),
    outputLines,
    outputBytes,
    truncatedBy,
    firstLineExceedsLimit: false,
  };
}

/**
 * Extracts a tail slice fitting within maxLines and maxBytes by scanning
 * backward from the end of the string without splitting earlier lines.
 */
export function extractTailSlice(
  content: string,
  maxBytes: number,
  maxLines: number,
): {
  content: string;
  outputLines: number;
  outputBytes: number;
  truncatedBy: "lines" | "bytes";
  lastLinePartial: boolean;
  startOffset: number;
} {
  const len = content.length;
  const endLimit = len > 0 && content.charCodeAt(len - 1) === 10 ? len - 1 : len;
  if (len === 0 || maxLines <= 0) {
    return {
      content: "",
      outputLines: 0,
      outputBytes: 0,
      truncatedBy: "lines",
      lastLinePartial: false,
      startOffset: endLimit,
    };
  }

  let outputLines = 0;
  let outputBytes = 0;
  let lineEnd = endLimit;
  let sliceStart = endLimit;
  let truncatedBy: "lines" | "bytes" = "lines";

  while (outputLines < maxLines) {
    const nl = lineEnd > 0 ? content.lastIndexOf("\n", lineEnd - 1) : -1;
    const lineStart = nl + 1;
    const line = content.slice(lineStart, lineEnd);
    const lineBytes = utf8ByteLength(line) + (outputLines > 0 ? 1 : 0);
    if (outputBytes + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      if (outputLines === 0) {
        const truncatedLine = truncateStringToBytesFromEnd(line, maxBytes);
        return {
          content: truncatedLine,
          outputLines: 1,
          outputBytes: utf8ByteLength(truncatedLine),
          truncatedBy: "bytes",
          lastLinePartial: true,
          startOffset: endLimit - truncatedLine.length,
        };
      }
      break;
    }
    outputLines += 1;
    outputBytes += lineBytes;
    sliceStart = lineStart;
    if (nl === -1) break;
    lineEnd = nl;
  }

  if (outputLines >= maxLines && outputBytes <= maxBytes) {
    truncatedBy = "lines";
  }

  return {
    content: content.slice(sliceStart, endLimit),
    outputLines,
    outputBytes,
    truncatedBy,
    lastLinePartial: false,
    startOffset: sliceStart,
  };
}

export function truncateHead(
  content: string,
  options: TruncationOptions = {},
): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  const totalBytes = utf8ByteLength(content);
  const totalLines = countLines(content);
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxLines,
      maxBytes,
    };
  }

  const sliced = extractHeadSlice(content, maxBytes, maxLines);
  return {
    content: sliced.content,
    truncated: true,
    truncatedBy: sliced.truncatedBy,
    totalLines,
    totalBytes,
    outputLines: sliced.outputLines,
    outputBytes: sliced.outputBytes,
    lastLinePartial: false,
    firstLineExceedsLimit: sliced.firstLineExceedsLimit,
    maxLines,
    maxBytes,
  };
}

export function truncateTail(
  content: string,
  options: TruncationOptions = {},
): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  const totalBytes = utf8ByteLength(content);
  const totalLines = countLines(content);
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxLines,
      maxBytes,
    };
  }

  const sliced = extractTailSlice(content, maxBytes, maxLines);
  return {
    content: sliced.content,
    truncated: true,
    truncatedBy: sliced.truncatedBy,
    totalLines,
    totalBytes,
    outputLines: sliced.outputLines,
    outputBytes: sliced.outputBytes,
    lastLinePartial: sliced.lastLinePartial,
    firstLineExceedsLimit: false,
    maxLines,
    maxBytes,
  };
}

export function truncateStringToBytesFromEnd(
  str: string,
  maxBytes: number,
): string {
  if (maxBytes <= 0) return "";

  let outputBytes = 0;
  let start = str.length;
  let needsReplacement = false;
  for (let i = str.length; i > 0; ) {
    let characterStart = i - 1;
    const code = str.charCodeAt(characterStart);
    let characterBytes: number;
    let unpairedSurrogate = false;
    if (code >= 0xdc00 && code <= 0xdfff && characterStart > 0) {
      const previous = str.charCodeAt(characterStart - 1);
      if (previous >= 0xd800 && previous <= 0xdbff) {
        characterStart--;
        characterBytes = 4;
      } else {
        characterBytes = 3;
        unpairedSurrogate = true;
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      characterBytes = 3;
      unpairedSurrogate = true;
    } else {
      characterBytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3;
    }
    if (outputBytes + characterBytes > maxBytes) break;
    outputBytes += characterBytes;
    start = characterStart;
    needsReplacement ||= unpairedSurrogate;
    i = characterStart;
  }

  const output = str.slice(start);
  return needsReplacement ? replaceUnpairedSurrogates(output) : output;
}

export function truncateStringToBytesFromStart(
  str: string,
  maxBytes: number,
): string {
  if (maxBytes <= 0) return "";

  let outputBytes = 0;
  let end = 0;
  let needsReplacement = false;
  for (let i = 0; i < str.length; ) {
    const code = str.charCodeAt(i);
    let characterEnd = i + 1;
    let characterBytes: number;
    let unpairedSurrogate = false;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        characterEnd = i + 2;
        characterBytes = 4;
      } else {
        characterBytes = 3;
        unpairedSurrogate = true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      characterBytes = 3;
      unpairedSurrogate = true;
    } else {
      characterBytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3;
    }
    if (outputBytes + characterBytes > maxBytes) break;
    outputBytes += characterBytes;
    end = characterEnd;
    needsReplacement ||= unpairedSurrogate;
    i = characterEnd;
  }

  const output = str.slice(0, end);
  return needsReplacement ? replaceUnpairedSurrogates(output) : output;
}

