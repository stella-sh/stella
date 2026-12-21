import { memo, useEffect, useState } from "react";
import { open as openFile } from "node:fs/promises";
import type { DisplayTabPayload } from "@stella/contracts/desktop/display-payload";
import { backendClient } from "@/platform/backend/backend-client";
import { readDriveFile } from "@/features/cloud/CloudFileSource";
import { fileExtensionOf } from "@stella/contracts/file-categories";
import type { WorkFileEntry } from "@/features/workspace-display/work-files";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { Icon, type IconData } from "../../kit";
import { fixed, fontSize, useTokens } from "../../theme";
import { PageThumb, Thumb, thumbSourceOf } from "../workspace-stage/ViewerStrip";

// Files' tiles show the file itself where they can: a picture, a video's frame, a PDF's first page (the viewer
// strip's stills), a Drive page's picture, or the start of a text file. Anything else shows its kind, large.

const TEXT_EXTENSIONS = new Set(
  "txt text md markdown mdx csv tsv json jsonl yaml yml toml ini log xml js mjs cjs ts tsx jsx py rb go rs java kt swift c h cpp cs php sh bash zsh sql css scss html htm".split(" "),
);
const TEXT_BYTES = 2048;
const TEXT_CHARS = 900;
const KEPT = 240;

const payloadPath = (payload: DisplayTabPayload): string | null => {
  const record = payload as Record<string, unknown>;
  return typeof record.filePath === "string" ? record.filePath : null;
};

type Kept = { text: string | null; url: string | null };
// Module-level and dropped on a hot swap of this file, which only costs a refetch.
const kept = new Map<string, Promise<Kept>>();
const remember = (key: string, load: () => Promise<Kept>): Promise<Kept> => {
  const known = kept.get(key);
  if (known) return known;
  const value = load().catch(() => ({ text: null, url: null }));
  kept.set(key, value);
  if (kept.size > KEPT) kept.delete(kept.keys().next().value!);
  return value;
};

const readHead = async (path: string): Promise<string> => {
  const handle = await openFile(path, "r");
  try {
    const buffer = new Uint8Array(TEXT_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, TEXT_BYTES, 0);
    return new TextDecoder().decode(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
};

const cleanText = (text: string): string => text.replace(/\r/g, "").replace(/\uFFFD/g, "").slice(0, TEXT_CHARS);

type Extra = { kind: "text"; key: string; load: () => Promise<Kept> } | { kind: "page"; key: string; load: () => Promise<Kept> } | null;

const extraOf = (entry: WorkFileEntry): Extra => {
  const drivePath = entry.source === "drive" ? entry.filePath : (entry.payload.cloudDrivePath ?? null);
  const path = drivePath ?? payloadPath(entry.payload) ?? entry.filePath ?? null;
  if (!path) return null;
  const extension = fileExtensionOf(path);
  if ((extension === "html" || extension === "htm") && drivePath && !entry.payload.cloudDriveOwner) {
    return { kind: "page", key: `page\0${drivePath}\0${entry.createdAt}`, load: async () => ({ text: null, url: (await backendClient.call("drive.pagePreview", { path: drivePath, shape: "page" })).url }) };
  }
  if (!TEXT_EXTENSIONS.has(extension) || extension === "html" || extension === "htm") return null;
  if (drivePath) {
    if (entry.payload.cloudDriveOwner) return null;
    return { kind: "text", key: `text\0${drivePath}\0${entry.createdAt}`, load: async () => ({ text: cleanText(new TextDecoder().decode((await readDriveFile(drivePath, TEXT_BYTES)).bytes)), url: null }) };
  }
  return { kind: "text", key: `text\0${path}\0${entry.createdAt}`, load: async () => ({ text: cleanText(await readHead(path)), url: null }) };
};

function useExtra(extra: Extra, wanted: boolean): Kept | null {
  const [state, setState] = useState<{ key: string; value: Kept } | null>(null);
  useEffect(() => {
    if (!extra || !wanted) return;
    let live = true;
    void remember(extra.key, extra.load).then((value) => {
      if (live) setState({ key: extra.key, value });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key says when the source changed
  }, [extra?.key, wanted]);
  return extra && state?.key === extra.key ? state.value : null;
}

/** The start of a text file, set like a page. */
const TextPage = memo(function TextPage({ text }: { text: string }) {
  const t = useTokens();
  return (
    <col absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={t.dark ? fixed.page.dark : fixed.page.light} px={12} pt={11} clip={0}>
      <text size={fontSize["2xs"]} lineHeight={13} color={t.dark ? t.c.textWeak : "#3a3a3c"} w="full" maxLines={14}>
        {text}
      </text>
    </col>
  );
});

/** Its kind, large, with its extension under it. */
export const KindFace = memo(function KindFace({ entry, icon }: { entry: { kind: WorkFileEntry["kind"]; title: string; filePath?: string }; icon?: IconData }) {
  const t = useTokens();
  const extension = fileExtensionOf(entry.filePath || entry.title).toUpperCase();
  return (
    <col absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} align="center" justify="center" gap={8}>
      {icon ? <Icon icon={icon} size={30} strokeWidth={1.5} color={t.c.textWeak} /> : <DisplayTabIcon kind={entry.kind} size={30} color={t.c.textWeak} />}
      {extension && !icon ? (
        <text size={fontSize["2xs"]} weight={600} lineHeight={12} tracking={0.4} color={t.c.textMuted}>
          {extension}
        </text>
      ) : null}
    </col>
  );
});

/** The file itself as far as it can be shown, filling its tile. `wanted`: near the screen, so worth loading. */
export const FileTilePreview = memo(function FileTilePreview({ entry, size, wanted }: { entry: WorkFileEntry; size: number; wanted: boolean }) {
  const source = thumbSourceOf(entry);
  const extra = source ? null : extraOf(entry);
  const loaded = useExtra(extra, wanted);
  if (source?.kind === "pdf") return <><KindFace entry={entry} />{wanted ? <PageThumb source={source} size={size} /> : null}</>;
  if (source) return <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }}>{wanted ? <Thumb source={source} visible={wanted} /> : null}</box>;
  if (loaded?.text) return <TextPage text={loaded.text} />;
  if (loaded?.url) return <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={fixed.page.light}><image src={loaded.url} fit="cover" w="full" h="full" /></box>;
  return <KindFace entry={entry} />;
});