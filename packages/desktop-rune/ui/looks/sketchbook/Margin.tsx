import { useMemo } from "react";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { useUiState } from "@/context/ui-state";
import { openConversationFocus } from "@/features/chat/services/conversation-focus-store";
import { useActivity } from "../../shell/workspace/ActivityParts";
import { useRecentlyDoneTasks } from "../live";
import { stellaBubbleMenu } from "../../shell/topbar/stella-bubble-menu";
import { useTokens } from "../../theme/ThemeProvider";
import { useLookText } from "../seams";
import { Ink, Marker } from "./ink";
import { Sketch } from "./Margins";
import { BIND_W, HEAD_H, roomyMargin, usePageMargin } from "./measures";
import { page, type Page } from "./page";
import { WORDS } from "./words";

const TICK = "M8 52Q24 62 36 88Q54 40 96 6";
const BOX = 13;
const MOST = 7;

type Entry = { key: string; title: string; state: "working" | "done"; open?: () => void };

/** A task as a line of a hand-kept list: a box, ticked when it is done and shaded in pencil while it is worked on. */
function Line({ entry, p }: { entry: Entry; p: Page }) {
  const t = useTokens();
  const done = entry.state === "done";
  return (
    <row role="button" label={entry.title} focusable cursor="pointer" w="full" py={4} pl={2} pr={4} gap={9} align="start" hoverGroup onPress={entry.open}>
      <Marker color={p.marker} opacity={p.markerOpacity} inset={0} />
      <box w={BOX} h={BOX} mt={2} shrink={false}>
        <Ink shape="pill" r={2.5} ink={p.ink} weight={1.15} wander={0.45} boil={0.5} scribble={entry.state === "working" ? p.pencil : undefined} />
        {done ? (
          <box absolute={{ left: -1, top: -6 }}>
            <Sketch d={TICK} size={19} page={p} ink={t.c.success} weight={2} seed={entry.key.length + 3} />
          </box>
        ) : null}
      </box>
      <text grow={1} minW={0} size={12.5} lineHeight={17} color={done ? t.c.textWeak : p.ink} maxLines={2} truncate>
        {entry.title}
      </text>
    </row>
  );
}

/** What Stella has on the go, kept as a ticked list down the margin; each line opens its task. */
function Checklist({ p }: { p: Page }) {
  const t = useTokens();
  const words = useLookText(WORDS);
  const chat = useChatRuntime();
  const conversationId = useUiState().state.conversationId;
  const working = useActivity(conversationId, chat.conversation.tasks).workingEntries;
  const done = useRecentlyDoneTasks();
  const entries = useMemo(() => {
    const out: Entry[] = [];
    if (!conversationId) return out;
    const line = (id: string, title: string, state: Entry["state"]) =>
      out.push({ key: id, title, state, open: () => openConversationFocus({ conversationId, root: { kind: "agent", threadId: id }, title }) });
    for (const entry of working) line(entry.id, entry.title, "working");
    for (const task of done) line(task.id, task.title, "done");
    return out;
  }, [conversationId, done, working]);
  if (entries.length === 0) return null;
  const rest = entries.length - MOST;
  return (
    <col id="sketchbook-checklist" w="full" gap={2}>
      <box selfAlign="start" px={2} pb={3} mb={6}>
        <text family="Caveat" weight={700} size={26} lineHeight={28} color={p.ink}>
          {words.todo}
        </text>
        <Ink shape="under" ink={p.ink} weight={1.6} boil={0.8} />
      </box>
      {entries.slice(0, MOST).map((entry) => (
        <Line key={entry.key} entry={entry} p={p} />
      ))}
      {rest > 0 ? (
        <row role="button" label={`+${rest}`} focusable cursor="pointer" selfAlign="start" py={3} px={4} ml={BOX + 7} hoverGroup onPress={() => stellaBubbleMenu.set(true)}>
          <Marker color={p.marker} opacity={p.markerOpacity} inset={0} />
          <text family="Caveat" weight={700} size={19} lineHeight={20} color={t.c.textWeak}>
            {`+${rest}`}
          </text>
        </row>
      ) : null}
    </col>
  );
}

/** The page's ruled margin as a real column beside the writing: the checklist when there is room to keep one. */
export function Margin() {
  const p = page(useTokens());
  const margin = usePageMargin();
  return (
    <col id="sketchbook-margin" w={margin} h="full" shrink={false}>
      <box w="full" h={HEAD_H} shrink={false} windowDrag />
      {roomyMargin(margin) ? (
        <col w="full" pt={26} pl={BIND_W + 14} pr={16}>
          <Checklist p={p} />
        </col>
      ) : null}
    </col>
  );
}
