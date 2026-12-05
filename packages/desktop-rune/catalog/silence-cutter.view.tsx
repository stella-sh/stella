import {
  Button,
  Canvas,
  Column,
  Disclosure,
  Grid,
  Icon,
  List,
  Pressable,
  Progress,
  Row,
  Scroll,
  Slider,
  Spacer,
  Text,
  stella,
  useEffect,
  useInterval,
  useRef,
  useState,
  useStorage,
  useViewport,
} from "@stella/view";

// Silence Cutter: finds the pauses in a video or recording and saves a copy without them.
// ffmpeg does the work in the helper beside this file; nothing leaves the computer.

type Info = {
  name: string;
  path: string;
  size: number;
  duration: number;
  video: { width: number; height: number; fps: number } | null;
  audio: { codec: string; rate: number; channels: number } | null;
  ext: string;
};
type Analysis = { id: string; info: Info; auto: number; bins: number[] };
type Plan = { keep: [number, number][]; cuts: [number, number][]; duration: number; kept: number; removed: number; count: number };
type Engine = { state: "ready" | "missing" | "installing" | "failed"; phase?: string; received?: number; total?: number; error?: string };
type Saved = { path: string; name: string; planned: number; removed: number; folderPath: string };
type Phase =
  | { kind: "pick" }
  | { kind: "engine"; path: string; name: string; engine: Engine }
  | { kind: "analyzing"; path: string; name: string; id: string; progress: number }
  | { kind: "plan" }
  | { kind: "exporting"; id: string; name: string; progress: number; elapsed: number }
  | { kind: "done"; saved: Saved }
  | { kind: "error"; message: string; retry?: "engine" | "analyze"; path?: string; name?: string };

const MEDIA = [
  "mp4", "mov", "m4v", "mkv", "webm", "avi", "wmv", "flv", "mts", "m2ts", "ts", "mpg", "mpeg", "3gp", "ogv",
  "mp3", "wav", "m4a", "aac", "flac", "ogg", "oga", "opus", "wma", "aif", "aiff", "m4b", "amr",
];
const ACCEPT = [...MEDIA.map((e) => `.${e}`), ...MEDIA.map((e) => `.${e.toUpperCase()}`)];

let helperBase: string | null = null;
async function call<T = any>(path: string, body?: unknown): Promise<T> {
  helperBase ??= await stella.helper();
  const res = await stella.fetch(
    helperBase + path,
    body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
  );
  let data: any;
  try {
    data = await res.json();
  } catch {
    throw new Error(`The helper answered ${res.status}.`);
  }
  if (!data?.ok) throw Object.assign(new Error(data?.error || "Something went wrong."), { code: data?.code ?? null });
  return data as T;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function length(s: number): string {
  if (!Number.isFinite(s) || s <= 0) return "0 s";
  if (s < 10) return `${s.toFixed(1)} s`;
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) {
    const m = Math.floor(s / 60);
    const r = Math.round(s - m * 60);
    return r === 60 ? `${m + 1} min` : r ? `${m} min ${r} s` : `${m} min`;
  }
  const h = Math.floor(s / 3600);
  const m = Math.round((s - h * 3600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}

function clock(s: number, tenths = false): string {
  if (!tenths) s = Math.round(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  const sec = s - h * 3600 - m * 60;
  const ss = tenths ? sec.toFixed(1).padStart(4, "0") : String(Math.floor(sec)).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

const mb = (n: number) => `${Math.max(0, Math.round(n / 1e6))} MB`;
const stemOf = (name: string) => (name.lastIndexOf(".") > 0 ? name.slice(0, name.lastIndexOf(".")) : name);
const dirOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")));

// ───────────────────────── the timeline ─────────────────────────

function Timeline({ bins, plan, duration, threshold, width, height }: { bins: number[]; plan: Plan | null; duration: number; threshold: number; width: number; height: number }) {
  const floor = -70;
  const top = -6;
  const level = (db: number) => Math.max(0, Math.min(1, (db - floor) / (top - floor)));
  const cuts = plan?.cuts ?? [];
  const inCut = (t: number) => {
    let lo = 0;
    let hi = cuts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const [s, e] = cuts[mid]!;
      if (t < s) hi = mid - 1;
      else if (t >= e) lo = mid + 1;
      else return true;
    }
    return false;
  };
  return (
    <Canvas
      width={width}
      height={height}
      draw={(g) => {
        if (!bins.length || duration <= 0) return;
        const x = (t: number) => (t / duration) * width;
        for (const [s, e] of cuts) g.rect(x(s), 0, Math.max(1, x(e) - x(s)), height, { fill: "subtle" });
        const step = 3;
        const n = Math.floor(width / step);
        for (let i = 0; i < n; i++) {
          const from = Math.floor((i / n) * bins.length);
          const to = Math.max(from + 1, Math.floor(((i + 1) / n) * bins.length));
          let max = -100;
          for (let j = from; j < to; j++) if (bins[j]! > max) max = bins[j]!;
          const h = Math.max(1, level(max) * (height - 4));
          const t = ((i + 0.5) / n) * duration;
          const cut = inCut(t);
          g.rect(i * step, height - h, 2, h, { fill: cut ? "muted" : "accent", opacity: cut ? 0.35 : 1, radius: 1 });
        }
        const y = height - level(threshold) * (height - 4);
        g.line(0, y, width, y, { stroke: "text", width: 1, opacity: 0.45 });
      }}
    />
  );
}

// ───────────────────────── a setting ─────────────────────────

function Setting(props: { label: string; value: string; children: any; action?: any }) {
  return (
    <Column gap={6} grow>
      <Row align="center" gap={8}>
        <Text variant="label" grow>
          {props.label}
        </Text>
        {props.action}
        <Text variant="label" color="muted">
          {props.value}
        </Text>
      </Row>
      {props.children}
    </Column>
  );
}

// ───────────────────────── the App ─────────────────────────

export default function SilenceCutter() {
  const { width, height } = useViewport();
  const narrow = width < 640;
  const pad = narrow ? 16 : 32;
  const content = Math.max(240, Math.min(880, width - pad * 2));

  const [phase, setPhase] = useState<Phase>({ kind: "pick" });
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [manualDb, setManualDb] = useState<number | null>(null);
  const [minSilence, setMinSilence] = useStorage("minSilence", 0.5);
  const [padding, setPadding] = useStorage("padding", 0.15);
  type Note = { text: string; tone?: "danger"; folderFix?: "export" | "list"; reveal?: string; where?: "list" };
  const [note, setNote] = useState<Note | null>(null);
  const [busy, setBusy] = useState(false);
  const [planTick, setPlanTick] = useState(0);

  const threshold = manualDb ?? analysis?.auto ?? -40;
  const params = { threshold, minSilence, padding };
  const planSeq = useRef(0);
  // The file on screen now, for answers that arrive after the person moved on.
  const shown = useRef<string | null>(null);
  shown.current = analysis?.id ?? null;
  const phaseRef = useRef<Phase["kind"]>("pick");
  phaseRef.current = phase.kind;

  // Reopened after its helper stopped (the App was closed), the helper no longer knows the file:
  // read the same file again, unless something else is on screen by then.
  const refresh = (a: Analysis) => {
    if (shown.current !== a.id || (phaseRef.current !== "plan" && phaseRef.current !== "done")) return;
    setPlan(null);
    void analyze(a.info.path, a.info.name);
  };

  // The plan follows the settings (the helper answers in a few milliseconds).
  useEffect(() => {
    if (!analysis) return;
    const seq = ++planSeq.current;
    const timer = setTimeout(() => {
      call<Plan>("/plan", { id: analysis.id, ...params })
        .then((p) => {
          if (seq === planSeq.current) setPlan(p);
        })
        .catch((e: any) => {
          if (e?.code === "stale") refresh(analysis);
          else if (seq === planSeq.current) setNote({ text: errorText(e), tone: "danger" });
        });
    }, 90);
    return () => clearTimeout(timer);
  }, [analysis?.id, threshold, minSilence, padding, planTick]);

  // ── jobs ──


  const analyze = async (path: string, name: string) => {
    setNote(null);
    // Show progress at once; the job id comes once the helper (maybe still starting) takes the file.
    setPhase({ kind: "analyzing", path, name, id: "", progress: 0 });
    try {
      const engine = await call<Engine>("/engine");
      if (engine.state !== "ready") {
        const started = await call<Engine>("/engine/install", {});
        setPhase({ kind: "engine", path, name, engine: started });
        return;
      }
      const { id } = await call<{ id: string }>("/analyze", { path });
      setPhase({ kind: "analyzing", path, name, id, progress: 0 });
    } catch (e) {
      setPhase({ kind: "error", message: errorText(e), retry: "analyze", path, name });
    }
  };

  const choose = async () => {
    // Getting ffmpeg (only when this computer lacks it) can start while the file dialog is open.
    call("/engine/install", {}).catch(() => undefined);
    const file = await stella.pickFile({ accept: ACCEPT });
    if (!file) return;
    if (!file.path) {
      setPhase({ kind: "error", message: "Silence Cutter needs Stella's desktop app to read files from this computer." });
      return;
    }
    shown.current = null;
    setAnalysis(null);
    setPlan(null);
    setManualDb(null);
    await analyze(file.path, file.name);
  };

  const poll = async () => {
    try {
      if (phase.kind === "engine") {
        const engine = await call<Engine>("/engine");
        if (engine.state === "ready") await analyze(phase.path, phase.name);
        else if (engine.state === "failed") setPhase({ kind: "error", message: engine.error || "Couldn't get ffmpeg ready.", retry: "engine", path: phase.path, name: phase.name });
        else if (engine.state === "missing") setPhase({ kind: "error", message: "The download was stopped.", retry: "engine", path: phase.path, name: phase.name });
        else setPhase({ ...phase, engine });
      } else if (phase.kind === "analyzing") {
        if (!phase.id) return;
        const r = await call<{ state: string; progress: number; error?: string; info?: Info; auto?: number; bins?: number[] }>(`/analyze?id=${encodeURIComponent(phase.id)}`);
        if (r.state === "done" && r.info) {
          setAnalysis({ id: phase.id, info: r.info, auto: r.auto ?? -40, bins: r.bins ?? [] });
          setPhase({ kind: "plan" });
        } else if (r.state === "failed") setPhase({ kind: "error", message: r.error || "Couldn't read this file.", retry: "analyze", path: phase.path, name: phase.name });
        else if (r.state === "cancelled") setPhase({ kind: "pick" });
        else setPhase({ ...phase, progress: r.progress });
      } else if (phase.kind === "exporting") {
        const r = await call<{ state: string; progress: number; output: string; name: string; planned: number; error?: string; elapsed: number }>(`/export?id=${encodeURIComponent(phase.id)}`);
        if (r.state === "done") {
          setPhase({ kind: "done", saved: { path: r.output, name: r.name, planned: r.planned, removed: (plan?.duration ?? 0) - r.planned, folderPath: dirOf(r.output) } });
          stella.sound("complete");
          stella.notify("Saved", { body: r.name }).catch(() => undefined);
        } else if (r.state === "failed") {
          setPhase({ kind: "plan" });
          setNote({ text: r.error || "The export stopped.", tone: "danger" });
        } else if (r.state === "cancelled") setPhase({ kind: "plan" });
        else setPhase({ ...phase, progress: r.progress, elapsed: r.elapsed });
      }
    } catch (e) {
      if (phase.kind === "exporting") {
        setPhase({ kind: "plan" });
        setNote({ text: errorText(e), tone: "danger" });
      } else setPhase({ kind: "error", message: errorText(e) });
    }
  };
  const polling = phase.kind === "engine" || phase.kind === "analyzing" || phase.kind === "exporting";
  const inFlight = useRef(false);
  useInterval(() => {
    if (inFlight.current) return;
    inFlight.current = true;
    void poll().finally(() => (inFlight.current = false));
  }, polling ? 350 : null);

  const exportCut = async (folder?: string) => {
    if (!analysis) return;
    setNote(null);
    setBusy(true);
    try {
      const r = await call<{ id: string; output: string }>("/export", { id: analysis.id, ...params, ...(folder ? { folder } : {}) });
      setPhase({ kind: "exporting", id: r.id, name: r.output.split(/[\\/]/).pop() ?? "", progress: 0, elapsed: 0 });
    } catch (e: any) {
      if (e?.code === "readonly") setNote({ text: `${errorText(e)} Pick a folder to save it in instead.`, tone: "danger", folderFix: "export" });
      else if (e?.code === "stale") refresh(analysis); else setNote({ text: errorText(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  };

  const saveList = async (format: "edl" | "txt", folder?: string) => {
    if (!analysis) return;
    setNote(null);
    try {
      const r = await call<{ path: string; name: string }>("/cutlist", { id: analysis.id, ...params, format, ...(folder ? { folder } : {}) });
      setNote({ text: `Saved ${r.name} next to the ${analysis.info.video ? "video" : "recording"}.`, reveal: r.path, where: "list" });
    } catch (e: any) {
      if (e?.code === "readonly") setNote({ text: `${errorText(e)} Pick a folder to save it in instead.`, tone: "danger", folderFix: "list", where: "list" });
      else setNote({ text: errorText(e), tone: "danger", where: "list" });
    }
  };

  const pickOtherFolder = async (what: "export" | "list") => {
    const folder = await stella.pickFolder();
    if (!folder?.path) return;
    if (what === "export") await exportCut(folder.path);
    else await saveList("txt", folder.path);
  };

  const reveal = (path: string) => call("/reveal", { path }).catch((e) => setNote({ text: errorText(e), tone: "danger" }));
  const openFile = (path: string) => call("/open", { path }).catch((e) => setNote({ text: errorText(e), tone: "danger" }));

  // ── screens ──

  const noteRow = (n: Note) => (
    <Row gap={10} align="center" wrap>
      <Text variant="caption" color={n.tone ?? "muted"} selectable>
        {n.text}
      </Text>
      {n.folderFix ? (
        <Button variant="secondary" size="small" icon="folder" onPress={() => void pickOtherFolder(n.folderFix!)}>
          Choose a folder
        </Button>
      ) : null}
      {n.reveal ? (
        <Button variant="ghost" size="small" icon="folder-open" onPress={() => void reveal(n.reveal!)}>
          Show in folder
        </Button>
      ) : null}
    </Row>
  );

  const frame = (children: any, center = false) => (
    <Scroll height={height}>
      <Column padding={[narrow ? 20 : center ? Math.max(40, Math.round(height * 0.12)) : 28, pad, 32, pad]} align="center">
        <Column gap={narrow ? 20 : 24} width={content} maxWidth={content}>
          {children}
        </Column>
      </Column>
    </Scroll>
  );

  if (phase.kind === "pick") {
    return frame(
      <>
        <Column gap={10}>
          <Text variant={narrow ? "title" : "display"} weight="semibold">
            Cut the silence out of any video or recording
          </Text>
          <Text variant="body" color="muted">
            Pick a file. Silence Cutter finds the pauses, shows you what it will cut, and saves a tighter copy next to the original.
          </Text>
        </Column>
        <Row>
          <Button variant="primary" size="large" icon="file-video" onPress={() => void choose()}>
            Choose a video or audio file
          </Button>
        </Row>
        <Column gap={10} padding={[8, 0, 0, 0]}>
          {[
            ["hard-drive", "Runs on this computer. No account, nothing uploaded."],
            ["shield-check", "Your original is never changed."],
            ["film", "MP4, MOV, MKV, WebM, MP3, WAV, M4A and more."],
          ].map(([icon, text]) => (
            <Row key={icon} gap={10} align="center">
              <Icon name={icon!} size="sm" color="muted" />
              <Text variant="body" color="muted">
                {text}
              </Text>
            </Row>
          ))}
        </Column>
      </>,
      true,
    );
  }

  if (phase.kind === "engine") {
    const e = phase.engine;
    const total = e.total ?? 0;
    const value = total > 0 ? (e.received ?? 0) / total : undefined;
    return frame(
      <>
        <Text variant="label" color="muted" lines={1}>
          {phase.name}
        </Text>
        <Column gap={8}>
          <Text variant="title">{e.phase === "unpacking" || e.phase === "verifying" ? "Almost ready…" : "Getting ffmpeg, once"}</Text>
          <Text variant="body" color="muted">
            Silence Cutter uses ffmpeg, the free video engine, to read and save files. It downloads once and stays on this computer.
          </Text>
        </Column>
        <Progress value={e.phase === "downloading" ? value : undefined} />
        <Row align="center" gap={12}>
          <Text variant="caption" color="muted" grow>
            {e.phase === "verifying" ? "Checking the download" : e.phase === "unpacking" ? "Unpacking" : total > 0 ? `${mb(e.received ?? 0)} of ${mb(total)}` : "Starting the download"}
          </Text>
          <Button
            variant="ghost"
            onPress={() => {
              call("/engine/cancel", {}).catch(() => undefined);
              setPhase({ kind: "pick" });
            }}
          >
            Cancel
          </Button>
        </Row>
      </>,
      true,
    );
  }

  if (phase.kind === "analyzing") {
    return frame(
      <>
        <Text variant="label" color="muted" lines={1}>
          {phase.name}
        </Text>
        <Text variant="title">Finding the pauses…</Text>
        <Progress value={phase.progress > 0 ? phase.progress : undefined} />
        <Row align="center" gap={12}>
          <Text variant="caption" color="muted" grow>
            {phase.progress > 0 ? `${Math.round(phase.progress * 100)}%` : "Reading the sound"}
          </Text>
          <Button
            variant="ghost"
            onPress={() => {
              call("/analyze/cancel", {}).catch(() => undefined);
              setPhase({ kind: "pick" });
            }}
          >
            Cancel
          </Button>
        </Row>
      </>,
      true,
    );
  }

  if (phase.kind === "error") {
    return frame(
      <>
        {phase.name ? (
          <Text variant="label" color="muted" lines={1}>
            {phase.name}
          </Text>
        ) : null}
        <Column gap={8}>
          <Text variant="title">That didn't work</Text>
          <Text variant="body" selectable>
            {phase.message}
          </Text>
        </Column>
        <Row gap={8} wrap>
          {phase.retry && phase.path ? (
            <Button variant="primary" icon="rotate-ccw" onPress={() => void analyze(phase.path!, phase.name ?? "")}>
              Try again
            </Button>
          ) : null}
          <Button variant={phase.retry ? "secondary" : "primary"} icon="file-video" onPress={() => void choose()}>
            Choose a file
          </Button>
        </Row>
      </>,
      true,
    );
  }

  if (phase.kind === "exporting") {
    const p = phase.progress;
    const left = p > 0.03 && phase.elapsed > 2 ? (phase.elapsed / p) * (1 - p) : null;
    return frame(
      <>
        <Text variant="label" color="muted" lines={1}>
          {analysis?.info.name}
        </Text>
        <Text variant="title" lines={2}>
          Saving {phase.name}
        </Text>
        <Progress value={p > 0 ? p : undefined} />
        <Row align="center" gap={12}>
          <Text variant="caption" color="muted" grow>
            {p > 0 ? `${Math.round(p * 100)}%${left !== null ? ` · about ${length(Math.max(1, left))} left` : ""}` : "Starting"}
          </Text>
          <Button variant="ghost" onPress={() => void call("/export/cancel", {}).catch(() => undefined)}>
            Cancel
          </Button>
        </Row>
      </>,
      true,
    );
  }

  if (phase.kind === "done") {
    const s = phase.saved;
    return frame(
      <>
        <Row gap={10} align="center">
          <Icon name="circle-check" size="lg" color="success" />
          <Text variant="label" color="muted" lines={1}>
            {analysis && dirOf(analysis.info.path) === s.folderPath ? "Saved next to the original" : `Saved in ${s.folderPath}`}
          </Text>
        </Row>
        <Column gap={6}>
          <Text variant="title" selectable>
            {s.name}
          </Text>
          <Text variant="body" color="muted">
            {`${length(s.planned)} long, ${length(Math.max(0, s.removed))} shorter`}
          </Text>
        </Column>
        <Row gap={8} wrap>
          <Button variant="primary" icon="folder-open" onPress={() => void reveal(s.path)}>
            Show in folder
          </Button>
          <Button variant="secondary" icon="play" onPress={() => void openFile(s.path)}>
            Open
          </Button>
        </Row>
        <Row gap={8} wrap>
          <Button variant="ghost" icon="sliders-horizontal" onPress={() => { setPhase({ kind: "plan" }); setPlanTick((n) => n + 1); }}>
            Adjust and save again
          </Button>
          <Button variant="ghost" icon="file-video" onPress={() => void choose()}>
            Cut another file
          </Button>
        </Row>
        {note ? (
          <Text variant="caption" color={note.tone ?? "muted"}>
            {note.text}
          </Text>
        ) : null}
      </>,
      true,
    );
  }

  // ── the plan ──
  if (!analysis) return frame(<Text color="muted">Pick a file to start.</Text>);
  const info = analysis.info;
  const isVideo = !!info.video;
  const nothing = plan ? plan.count === 0 || plan.removed < 0.05 : false;
  const everything = plan ? plan.keep.length === 0 || plan.kept < 0.05 : false;
  const outName = `${stemOf(info.name)} (cut).${info.ext}`;
  const wideSettings = content >= 720;
  const canvasH = narrow ? 72 : 112;

  return frame(
    <>
      <Row align="center" gap={12}>
        <Column grow gap={2}>
          <Text variant="label" lines={1}>
            {info.name}
          </Text>
          <Text variant="caption" color="muted">
            {[length(info.duration), isVideo && info.video ? `${info.video.width}×${info.video.height}` : "Audio", mb(info.size)].join(" · ")}
          </Text>
        </Column>
        <Button variant="ghost" icon="file-video" onPress={() => void choose()}>
          {narrow ? "Change" : "Choose another"}
        </Button>
      </Row>

      <Column gap={6}>
        {!plan ? (
          <Text variant={narrow ? "title" : "display"}>…</Text>
        ) : everything ? (
          <Text variant={narrow ? "title" : "display"}>Everything is quieter than {threshold} dB</Text>
        ) : nothing ? (
          <Text variant={narrow ? "title" : "display"}>No pauses to cut</Text>
        ) : (
          <Text variant={narrow ? "title" : "display"}>
            Removes {length(plan.removed)}
            <Text variant={narrow ? "title" : "display"} color="muted">
              {` of ${length(plan.duration)}`}
            </Text>
          </Text>
        )}
        <Text variant="body" color="muted">
          {!plan
            ? " "
            : everything
              ? "Lower the silence level to keep the speech."
              : nothing
                ? "Raise the silence level or cut shorter pauses."
                : `New length ${length(plan.kept)} · ${plan.count} ${plan.count === 1 ? "cut" : "cuts"}`}
        </Text>
      </Column>

      <Column gap={6}>
        <Timeline bins={analysis.bins} plan={plan} duration={info.duration} threshold={threshold} width={content} height={canvasH} />
        <Row align="center" gap={14}>
          <Text variant="caption" color="muted">
            0:00
          </Text>
          <Spacer />
          <Row gap={6} align="center">
            <Column width={8} height={8} radius={2} background="accent" />
            <Text variant="caption" color="muted">
              Kept
            </Text>
          </Row>
          <Row gap={6} align="center">
            <Column width={8} height={8} radius={2} background="subtle" border />
            <Text variant="caption" color="muted">
              Cut
            </Text>
          </Row>
          <Spacer />
          <Text variant="caption" color="muted">
            {clock(info.duration)}
          </Text>
        </Row>
      </Column>

      <Grid columns={wideSettings ? 3 : 1} gap={wideSettings ? 28 : 18}>
        <Setting
          label="Silence is quieter than"
          value={`${threshold} dB`}
          action={
            manualDb !== null ? (
              <Pressable onPress={() => setManualDb(null)} tooltip={`Back to ${analysis.auto} dB, measured from this file`} cursor="pointer">
                <Text variant="label" color="accent">
                  Auto
                </Text>
              </Pressable>
            ) : null
          }
        >
          <Slider value={threshold} min={-70} max={-10} step={1} onChange={(v) => setManualDb(Math.round(v))} />
        </Setting>
        <Setting label="Cut pauses longer than" value={`${minSilence.toFixed(1)} s`}>
          <Slider value={minSilence} min={0.2} max={3} step={0.1} onChange={(v) => setMinSilence(Math.round(v * 10) / 10)} />
        </Setting>
        <Setting label="Keep around speech" value={`${padding.toFixed(2)} s`}>
          <Slider value={padding} min={0} max={0.5} step={0.05} onChange={(v) => setPadding(Math.round(v * 20) / 20)} />
        </Setting>
      </Grid>

      <Column gap={10}>
        <Row gap={10} align="center" wrap>
          <Button variant="primary" size="large" icon="scissors" disabled={!plan || nothing || everything || busy} onPress={() => void exportCut()}>
            {isVideo ? "Export video" : "Export audio"}
          </Button>
          <Text variant="caption" color="muted">
            {`Saves “${outName}” next to the original`}
          </Text>
        </Row>
        {note && note.where !== "list" ? noteRow(note) : null}
      </Column>

      {plan && plan.count > 0 ? (
        <Disclosure title={`Cut list (${plan.count})`}>
          <Column gap={10} padding={[6, 0, 0, 0]}>
            <List
              items={plan.cuts}
              itemKey={(c) => `${c[0]}`}
              estimatedItemHeight={30}
              height={Math.min(300, plan.cuts.length * 30 + 4)}
              renderItem={([s, e], i) => (
                <Row gap={12} padding={[5, 0]} align="center">
                  <Text variant="caption" color="muted" width={28}>
                    {i + 1}
                  </Text>
                  <Text variant="body" grow>
                    {`${clock(s, true)} – ${clock(e, true)}`}
                  </Text>
                  <Text variant="caption" color="muted">
                    {length(e - s)}
                  </Text>
                </Row>
              )}
            />
            <Row gap={8} wrap>
              <Button variant="secondary" size="small" icon="file-text" onPress={() => void saveList("txt")}>
                Save as text
              </Button>
              <Button variant="secondary" size="small" icon="clapperboard" onPress={() => void saveList("edl")} tooltip="For Premiere, Resolve and other editors">
                Save as EDL
              </Button>
            </Row>
            {note && note.where === "list" ? noteRow(note) : null}
          </Column>
        </Disclosure>
      ) : null}
    </>,
  );
}