import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { runePageSource } from "@stella/views/rune-bridge";
import type { ViewMessage, ViewTheme } from "@stella/views/protocol";
import type { ViewSnapshot } from "@stella/views/session";
import { ViewFailed } from "./ViewProblemNote";

type Props = {
  id: string;
  filePath: string;
  snapshot: ViewSnapshot;
  theme: ViewTheme;
  title?: string;
  kind?: "app" | "view";
  active?: boolean;
  still?: boolean;
  onShown?: () => void;
  onError?: (message: string) => void;
};

let mount = 0;
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const field = (record: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;

/** Wait for real bounds before creating the VM. A resize is a message, not a new script. */
export function RunePageFrame(props: Props) {
  const [viewport, size] = useState<{ width: number; height: number }>();
  const [retry, setRetry] = useState(0);
  const onSize = useCallback(({ w, h }: { w: number; h: number }) => {
    const width = Math.round(w), height = Math.round(h);
    if (width > 0 && height > 0) size((prev) => prev?.width === width && prev.height === height ? prev : { width, height });
  }, []);
  const { id, snapshot } = props;
  return (
    <col grow={1} minH={0} w="full" clip={0} onSize={onSize} noLook>
      {viewport && snapshot.rune ? (
        <Page {...props} key={`${id}:${snapshot.sourceHash}:${props.kind ?? snapshot.kind}:${retry}`} viewport={viewport} code={snapshot.rune} retry={() => setRetry((n) => n + 1)} />
      ) : null}
    </col>
  );
}

function Page({ id, filePath, snapshot, code, theme, kind = snapshot.kind ?? "view", title, active = true, still = false, onShown, onError, viewport, retry }: Props & {
  code: string; viewport: { width: number; height: number }; retry: () => void;
}) {
  const views = globalThis.stella.views;
  const [session] = useState(() => `rune-view-${++mount}`);
  const target = `${id}-${session}`;
  const [ready, setReady] = useState(false);
  const [problem, setProblem] = useState(false);
  const [initial] = useState(() => ({ theme, viewport, kind, title, storage: snapshot.storage ?? {}, data: snapshot.data ?? null, live: !still }));
  const encoded = useMemo(() => JSON.stringify(initial), [initial]);
  const source = useMemo(() => runePageSource(code), [code]);
  const known = useRef(initial);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const post = useCallback((message: ViewMessage) => {
    if (!live.current || still) return;
    const engine = stella.engine as unknown as { runepage: { post: (target: string, session: string, message: string) => Promise<unknown> } };
    void engine.runepage.post(target, session, JSON.stringify(message)).catch(() => {
      // A late answer belongs to its original mount, never to a replacement VM.
      if (live.current && message.t === "reply" && message.ok) {
        void engine.runepage.post(target, session, JSON.stringify({ t: "reply", id: message.id, ok: false, e: "Could not deliver the reply to this view." })).catch(() => undefined);
      }
    });
  }, [target, session, still]);

  useEffect(() => {
    if (!ready || still) return;
    const prev = known.current;
    const storage = snapshot.storage ?? {}, data = snapshot.data ?? null;
    for (const key of new Set([...Object.keys(storage), ...Object.keys(prev.storage)])) {
      const value = field(storage, key);
      if (!same(value, field(prev.storage, key))) post({ t: "storage", key, value: value ?? null });
    }
    if (!same(prev.data, data)) post({ t: "data", data });
    if (!same(prev.theme, theme)) post({ t: "theme", theme });
    if (!same(prev.viewport, viewport)) post({ t: "viewport", ...viewport });
    known.current = { ...prev, storage, data, theme, viewport };
  }, [ready, still, post, snapshot.storage, snapshot.data, theme, viewport]);

  // Never accept method authority or a gesture from JSON. Only the engine's
  // native signal can grant one, and the existing session consumes it.
  const current = (token: string) => !still && live.current && active && !problem && token === session &&
    views?.snapshot(filePath)?.sourceHash === snapshot.sourceHash;
  const handleCall = ({ session: token, message }: { session: string; message: string }) => {
    if (!views?.call || !current(token)) return;
    let call: { t?: unknown; id?: unknown; m?: unknown; a?: unknown } | null;
    try { call = JSON.parse(message); } catch { return; }
    if (call?.t !== "call" || typeof call.id !== "number" || !Number.isSafeInteger(call.id) || typeof call.m !== "string" || !Array.isArray(call.a)) return;
    const { id: callId, m, a } = call;
    // Storage is optimistic. Echo only remote edits (and corrections from
    // a failed save), not a second subscription notification for this write.
    if ((m === "storage.set" || m === "storage.remove") && typeof a[0] === "string") {
      const storage = { ...known.current.storage };
      if (m === "storage.set") Object.defineProperty(storage, a[0], { value: a[1], enumerable: true, configurable: true });
      else delete storage[a[0]];
      known.current = { ...known.current, storage };
    } else if (m === "storage.clear") known.current = { ...known.current, storage: {} };
    void views.call(filePath, m, a, (v) => post({ t: "progress", id: callId, v })).then(
      (v) => post({ t: "reply", id: callId, ok: true, v: v ?? null }),
      (error: unknown) => post({ t: "reply", id: callId, ok: false, e: error instanceof Error ? error.message : String(error) }),
    );
  };
  if (problem) return <ViewFailed onRetry={still ? undefined : retry} />;
  return (
    <runepage id={target} w="full" h="full" runeSession={session} runeVersion={1} runeInitial={encoded} runeSource={source} still={still} dark={theme.dark}
      onRuneReady={(event) => { if (event.session === session) { setReady(true); onShown?.(); } }}
      onRuneError={(event) => {
        if (event.session !== session) return;
        console.error("[rune-view]", event.message);
        setProblem(true);
        onError?.(event.message);
      }}
      onRunePress={(event) => { if (current(event.session)) views?.press?.(filePath); }}
      onRunePost={handleCall}
    />
  );
}