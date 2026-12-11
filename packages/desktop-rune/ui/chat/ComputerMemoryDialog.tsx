import { useEffect, useState } from "react";
import type { MemoryPreference, MemorySyncFile } from "@stella/contracts/backend/home";
import { useT } from "@/shared/i18n";
import { CHAT_TEXT_COMPACT, Dialog, DialogBody, DialogCloseButton, DialogHeader, DialogTitle, EmptyState, Icon, Icons, Markdown, Switch } from "../kit";
import { APP_TRACKING, font, fontSize, look, radius, useTokens } from "../theme";

/** Another computer's store, reached through one of its chats. */
const ownerOf = (conversationId: string) => globalThis.stella?.host?.p2p?.conversations.owner(conversationId)?.client ?? null;

const fileLabel = (path: string) => (path.startsWith("memories/") ? path.slice("memories/".length) : path);

type Files = { status: "loading" } | { status: "ready"; files: MemorySyncFile[] } | { status: "error" };

/** What another computer's Stella remembers, and its memory switch, from one of its chats. */
export function ComputerMemoryDialog({ conversationId, name, onClose }: { conversationId: string; name: string; onClose: () => void }) {
  const t = useT();
  const tokens = useTokens();
  const [preference, setPreference] = useState<MemoryPreference | null>(null);
  const [failed, setFailed] = useState<"load" | "save" | null>(null);
  const [saving, setSaving] = useState(false);
  const [files, setFiles] = useState<Files>({ status: "loading" });
  const [open, setOpen] = useState<string | null>(null);
  const [contents, setContents] = useState<Record<string, string | null>>({});

  useEffect(() => {
    const client = ownerOf(conversationId);
    if (!client) {
      setFailed("load");
      setFiles({ status: "error" });
      return;
    }
    const stop = client.watch("memory.preference", {}, setPreference, () => setFailed("load"));
    let live = true;
    void client
      .call("memory.files.list", {})
      .then((listing) => live && setFiles({ status: "ready", files: listing.files }))
      .catch(() => live && setFiles({ status: "error" }));
    return () => {
      live = false;
      stop();
    };
  }, [conversationId]);

  const toggle = async (memoryEnabled: boolean) => {
    const client = ownerOf(conversationId);
    if (!client || !preference) return;
    setSaving(true);
    setFailed(null);
    try {
      setPreference(
        await client.call("memory.setEnabled", {
          requestId: crypto.randomUUID(),
          memoryEnabled,
          expectedRevision: preference.revision,
          expectedOwnerGeneration: preference.ownerGeneration,
        }),
      );
    } catch {
      setFailed("save");
    } finally {
      setSaving(false);
    }
  };

  const expand = (path: string) => {
    setOpen((current) => (current === path ? null : path));
    if (path in contents) return;
    const client = ownerOf(conversationId);
    void client
      ?.call("memory.files.read", { expectedMemoryEpoch: "local", path })
      .then((file) => setContents((current) => ({ ...current, [path]: file?.content ?? null })))
      .catch(() => setContents((current) => ({ ...current, [path]: null })));
  };

  return (
    <Dialog id="computer-memory" open onOpenChange={(next) => (next ? null : onClose())} label={t("devices.chat.memoryTitle", { name })}>
      <DialogHeader>
        <DialogTitle>{t("devices.chat.memoryTitle", { name })}</DialogTitle>
        <DialogCloseButton id="computer-memory-close" onPress={onClose} />
      </DialogHeader>
      <DialogBody id="computer-memory-body">
        <col w="full" px={24} pb={20} gap={16}>
          <row w="full" align="center" gap={12}>
            <col grow={1} shrink minW={0} gap={2}>
              <text {...look(fontSize.base, 500)} color={tokens.c.textStrong}>
                {t("settings.memory.title")}
              </text>
              <text {...look(fontSize.sm, font.sansWeight, { lh: 1.5 })} color={tokens.c.textWeak}>
                {t("settings.memory.description")}
              </text>
            </col>
            <Switch id="computer-memory-switch" checked={preference?.memoryEnabled ?? false} disabled={!preference || saving} label={t("settings.memory.title")} hideLabel onCheckedChange={(next) => void toggle(next)} />
          </row>
          {failed ? (
            <text {...look(fontSize.sm, font.sansWeight)} color={tokens.c.destructive}>
              {t(failed === "load" ? "settings.errors.loadMemory" : "settings.errors.saveMemory")}
            </text>
          ) : null}
          <col w="full" gap={2} role="list">
            {files.status === "ready" && files.files.length === 0 ? (
              <EmptyState id="computer-memory-empty" motif="blank" size="compact" title={t("devices.chat.memoryEmpty")} />
            ) : null}
            {files.status === "ready"
              ? files.files.map((file) => {
                  const expanded = open === file.path;
                  const content = contents[file.path];
                  return (
                    <col key={file.path} w="full" role="listitem">
                      <row
                        role="button"
                        focusable
                        cursor="pointer"
                        w="full"
                        align="center"
                        gap={8}
                        px={10}
                        h={34}
                        radius={radius.lg}
                        hoverFill={tokens.c.surfaceInset}
                        label={fileLabel(file.path)}
                        onPress={() => expand(file.path)}
                      >
                        <Icon icon={expanded ? Icons.stella.ChevronDown : Icons.stella.ChevronRight} size={14} color={tokens.c.textMuted} />
                        <text grow={1} shrink minW={0} size={fontSize.base} tracking={APP_TRACKING} color={tokens.c.textBase} nowrap truncate>
                          {fileLabel(file.path)}
                        </text>
                      </row>
                      {expanded && content !== undefined ? (
                        <col w="full" pl={32} pr={10} pt={4} pb={12}>
                          {content === null ? (
                            <text {...look(fontSize.sm, font.sansWeight)} color={tokens.c.textWeak}>
                              {t("settings.errors.loadMemory")}
                            </text>
                          ) : (
                            <Markdown id={`computer-memory-${file.path}`} text={content} chat={CHAT_TEXT_COMPACT} />
                          )}
                        </col>
                      ) : null}
                    </col>
                  );
                })
              : null}
          </col>
        </col>
      </DialogBody>
    </Dialog>
  );
}
