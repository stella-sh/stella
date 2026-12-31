export const READ_TOOL_NAME = "Read";

export const READ_TOOL_DESCRIPTION =
  "Read a text file, view a PNG/JPG/GIF/WEBP image, or hear WAV/MP3/M4A/OGG/FLAC on desktop ChatGPT Astra (same Codex CLI sign-in, ffmpeg, 180s per turn).";

export const READ_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    file_path: {
      type: "string",
      description:
        "Absolute path (~ and $HOME allowed); relative paths are rejected.",
    },
    startSec: { type: "number", minimum: 0 },
    endSec: { type: "number", minimum: 0 },
    offset: { type: "number" },
    limit: { type: "number" },
  },
  required: ["file_path"],
};

export const READ_TOOL_REPLAY = "safe" as const;
