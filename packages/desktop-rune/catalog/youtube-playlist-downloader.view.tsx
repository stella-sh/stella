import {
  Button,
  Checkbox,
  Column,
  Divider,
  Icon,
  List,
  Pressable,
  Progress,
  Row,
  Scroll,
  Segmented,
  Select,
  Spacer,
  Text,
  TextField,
  memo,
  stella,
  useEffect,
  useInterval,
  useMemo,
  useRef,
  useState,
  useStorage,
  useViewport,
} from "@stella/view";

// ---------- what the helper sends ----------

type Tool = {
  state: "missing" | "getting" | "ready" | "error";
  phase?: "download" | "check" | "unpack";
  got?: number;
  total?: number | null;
  version?: string;
  error?: string;
  source?: string;
};
type ListSummary = {
  id: string;
  url: string;
  state: "running" | "done" | "error" | "cancelled";
  kind: "playlist" | "video";
  title: string;
  count: number;
  expected: number | null;
  error?: string;
};
type Entry = {
  id: string;
  title: string;
  duration: number | null;
  url: string;
  index: number;
  channel?: string;
  unavailable?: string;
};
type ItemState = {
  id: string;
  title: string;
  status: "queued" | "active" | "done" | "skipped" | "failed" | "cancelled";
  pct: number;
  stage?: "video" | "audio" | "converting" | "waiting" | "starting";
  speed?: number | null;
  eta?: number | null;
  reason?: string;
  file?: string;
};
type Job = {
  id: string;
  state: "preparing" | "running" | "done" | "cancelled" | "stopped";
  mode: "video" | "audio";
  quality: string;
  folder: string;
  total: number;
  note?: string;
  error?: string;
  noConverter: boolean;
  done: number;
  failed: number;
  skipped: number;
  cancelled: number;
  progress: number;
  current: Omit<ItemState, "status" | "file"> | null;
  items: ItemState[];
};
type State = {
  version: number;
  platform: string;
  downloads: string;
  tools: { ytdlp: Tool; ffmpeg: Tool };
  list: ListSummary | null;
  job: Job | null;
};

// ---------- helper calls ----------

let base: string | null = null;
async function call<T = any>(path: string, body?: unknown): Promise<T> {
  if (!base) base = await stella.helper();
  const res = await stella.fetch(
    base + path,
    body === undefined
      ? undefined
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  if (!res.ok && res.status !== 400)
    throw new Error(`The downloader answered ${res.status}`);
  return res.json<T>();
}

// ---------- words ----------

const VIDEO_QUALITY = [
  { value: "best", label: "Best available" },
  { value: "2160", label: "4K (2160p)" },
  { value: "1440", label: "1440p" },
  { value: "1080", label: "1080p" },
  { value: "720", label: "720p" },
  { value: "480", label: "480p" },
  { value: "360", label: "360p" },
];
const AUDIO_QUALITY = [
  { value: "best", label: "Best (about 245 kbps)" },
  { value: "320", label: "320 kbps" },
  { value: "192", label: "192 kbps" },
  { value: "128", label: "128 kbps" },
];

const mb = (n: number) =>
  n >= 100 * 1024 * 1024
    ? Math.round(n / 1048576).toString()
    : (n / 1048576).toFixed(n >= 10 * 1048576 ? 0 : 1);
const sizeOf = (got?: number, total?: number | null) =>
  total ? `${mb(got ?? 0)} of ${mb(total)} MB` : `${mb(got ?? 0)} MB`;
const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;
const clock = (s: number | null) => {
  if (s == null) return "";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h
    ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
    : `${m}:${String(sec).padStart(2, "0")}`;
};
const span = (s: number) => {
  if (s < 60) return `${Math.max(1, Math.round(s))} s`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min`;
};
const speedOf = (b?: number | null) =>
  b && b > 0
    ? b >= 1048576
      ? `${(b / 1048576).toFixed(1)} MB/s`
      : `${Math.round(b / 1024)} KB/s`
    : "";
const etaOf = (s?: number | null) =>
  s != null && s > 0
    ? s < 60
      ? `${Math.round(s)} s left`
      : s < 3600
        ? `${Math.round(s / 60)} min left`
        : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min left`
    : "";

function toolLine(name: "downloader" | "converter", t: Tool): string {
  if (t.phase === "check") return `Checking the ${name}…`;
  if (t.phase === "unpack") return `Unpacking the ${name}…`;
  return t.got
    ? `Getting the ${name}… ${sizeOf(t.got, t.total)}`
    : `Getting the ${name}…`;
}

function folderLabel(folder: string, downloads: string): string {
  const sep = folder.includes("\\") ? "\\" : "/";
  if (downloads && folder.toLowerCase().startsWith(downloads.toLowerCase())) {
    const rest = folder.slice(downloads.length).replace(/^[\\/]+/, "");
    const name = downloads.split(/[\\/]/).filter(Boolean).pop() ?? "Downloads";
    return rest ? `${name}${sep}${rest}` : name;
  }
  const parts = folder.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…${sep}${parts.slice(-2).join(sep)}` : folder;
}

function stageWords(it: ItemState): string {
  if (it.stage === "waiting")
    return `${it.reason ?? "Waiting"}${it.eta ? ` · ${it.eta} s` : ""}`;
  if (it.stage === "converting") return "Converting…";
  if (it.stage === "starting" || !it.stage) return "Starting…";
  const pct = `${Math.round(it.pct * 100)}%`;
  return [
    it.stage === "audio" ? `Audio ${pct}` : pct,
    speedOf(it.speed),
    etaOf(it.eta),
  ]
    .filter(Boolean)
    .join(" · ");
}

// ---------- rows ----------

const STATUS_ICON: Record<
  ItemState["status"],
  { name: string; color: string }
> = {
  queued: { name: "circle-dashed", color: "muted" },
  active: { name: "arrow-down-to-line", color: "accent" },
  done: { name: "circle-check", color: "success" },
  skipped: { name: "circle-check", color: "muted" },
  failed: { name: "circle-alert", color: "danger" },
  cancelled: { name: "circle-minus", color: "muted" },
};

const EntryRow = memo(function EntryRow({
  entry,
  it,
  checked,
  locked,
  width,
  onToggle,
}: {
  entry: Entry;
  it?: ItemState;
  checked: boolean;
  locked: boolean;
  width: number;
  onToggle: (id: string) => void;
}) {
  const off = !!entry.unavailable;
  const status = it && (locked || it.status !== "queued") ? it : undefined;
  const note = off
    ? entry.unavailable
    : !status
      ? null
      : status.status === "active"
        ? stageWords(status)
        : status.status === "done"
          ? "Saved"
          : status.status === "skipped"
            ? (status.reason ?? "Already in the folder")
            : status.status === "failed" || status.status === "cancelled"
              ? (status.reason ?? "Failed")
              : null;
  return (
    <Pressable
      onPress={() => !locked && !off && onToggle(entry.id)}
      disabled={off && !locked}
      cursor={locked || off ? "default" : "pointer"}
      hoverBackground={locked || off ? undefined : "subtle"}
      radius="sm"
      padding={[9, 10]}
    >
      <Row gap={12} align="center">
        {status ? (
          <Icon
            name={STATUS_ICON[status.status].name}
            size={18}
            color={STATUS_ICON[status.status].color}
          />
        ) : (
          <Checkbox
            checked={checked && !off}
            disabled={off || locked}
            onChange={() => onToggle(entry.id)}
          />
        )}
        {width >= 520 ? (
          <Text variant="caption" color="muted" mono width={30} align="end">
            {entry.index}
          </Text>
        ) : null}
        <Column grow={1} gap={4}>
          <Text lines={1} color={off ? "muted" : "text"} strike={off}>
            {entry.title}
          </Text>
          {status?.status === "active" && status.stage !== "waiting" ? (
            <Progress
              value={status.stage === "starting" ? undefined : status.pct}
            />
          ) : null}
          {note ? (
            <Text
              variant="caption"
              color={status?.status === "failed" ? "danger" : "muted"}
              lines={1}
            >
              {note}
            </Text>
          ) : null}
        </Column>
        <Text variant="caption" color="muted" mono>
          {clock(entry.duration)}
        </Text>
      </Row>
    </Pressable>
  );
});

// ---------- pieces ----------

function Fact({
  icon,
  title,
  children,
}: {
  icon: string;
  title: string;
  children: string;
}) {
  return (
    <Row gap={12} align="start">
      <Icon name={icon} size={18} color="accent" />
      <Column gap={2} grow={1}>
        <Text weight={600}>{title}</Text>
        <Text color="muted">{children}</Text>
      </Column>
    </Row>
  );
}

function ToolStatus({
  name,
  tool,
  onRetry,
}: {
  name: "downloader" | "converter";
  tool: Tool;
  onRetry: () => void;
}) {
  if (tool.state === "getting")
    return (
      <Column gap={6}>
        <Text variant="caption" color="muted">
          {toolLine(name, tool)}
        </Text>
        <Progress
          value={
            tool.phase === "download" && tool.total
              ? (tool.got ?? 0) / tool.total
              : undefined
          }
        />
      </Column>
    );
  if (tool.state === "error")
    return (
      <Row gap={10} align="center" wrap>
        <Icon name="circle-alert" size={16} color="danger" />
        <Text variant="caption" grow={1}>
          {`Couldn't get the ${name}. ${tool.error ?? ""}`}
        </Text>
        <Button
          size="small"
          variant="secondary"
          icon="rotate-cw"
          onPress={onRetry}
        >
          Try again
        </Button>
      </Row>
    );
  return null;
}

const RIGHTS =
  "For videos you have the right to download: your own, or ones shared under a Creative Commons or public-domain license.";

// ---------- the App ----------

export default function YouTubePlaylistDownloader() {
  const { width, height } = useViewport();
  const wide = width >= 760;
  const desktop = stella.platform === "desktop";

  const [url, setUrl] = useState("");
  const [st, setSt] = useState<State | null>(null);
  const [fault, setFault] = useState<string | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [entriesOf, setEntriesOf] = useState<string | null>(null);
  const [excluded, setExcluded] = useState<Record<string, true>>({});
  const [items, setItems] = useState<Record<string, ItemState>>({});
  const [folder, setFolder] = useState<string | null>(null);
  const [folderFor, setFolderFor] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [mode, setMode] = useStorage<"video" | "audio">("mode", "video");
  const [videoQuality, setVideoQuality] = useStorage("videoQuality", "1080");
  const [audioQuality, setAudioQuality] = useStorage("audioQuality", "best");
  const since = useRef(0);
  const jobId = useRef<string | null>(null);
  const notified = useRef<string | null>(null);
  const busy = useRef(false);

  const list = st?.list ?? null;
  const job = st?.job ?? null;
  const tools = st?.tools;
  const jobActive = job?.state === "preparing" || job?.state === "running";
  const listing = list?.state === "running";
  const fast =
    listing ||
    jobActive ||
    tools?.ytdlp.state === "getting" ||
    tools?.ffmpeg.state === "getting";

  const poll = async () => {
    if (busy.current || !desktop) return;
    busy.current = true;
    try {
      const s = await call<State>(`/state?since=${since.current}`);
      setFault(null);
      if (s.job) {
        if (s.job.id !== jobId.current) {
          jobId.current = s.job.id;
          since.current = 0;
          const fresh = await call<State>(`/state?since=0`);
          applyJob(fresh.job!);
          setSt(fresh);
          since.current = fresh.version;
          return;
        }
        applyJob(s.job);
      } else jobId.current = null;
      since.current = s.version;
      setSt(s);
    } catch (e) {
      setFault(e instanceof Error ? e.message : String(e));
    } finally {
      busy.current = false;
    }
  };

  const applyJob = (j: Job) => {
    if (!j.items.length) return;
    setItems((prev) => {
      const next = { ...prev };
      for (const it of j.items) next[it.id] = it;
      return next;
    });
  };

  useEffect(() => {
    void poll();
  }, []);
  useInterval(() => void poll(), desktop ? (fast ? 450 : 2500) : null);

  // A finished list: fetch its videos once, and the folder they'd go to.
  useEffect(() => {
    if (!list || list.state !== "done" || entriesOf === list.id) return;
    const id = list.id;
    setEntriesOf(id);
    void (async () => {
      try {
        const r = await call<{ id: string; entries: Entry[] }>("/list/entries");
        if (r.id !== id) return;
        setEntries(r.entries);
        if (folderFor !== id) {
          const f = await call<{ folder: string }>("/folder", {
            title: list.kind === "playlist" ? list.title : "",
          });
          setFolder(f.folder);
          setFolderFor(id);
        }
        void call("/tools/ffmpeg", {});
      } catch (e) {
        setMessage(e instanceof Error ? e.message : String(e));
      }
    })();
  }, [list?.id, list?.state]);

  // Tell the person when a long job ends.
  useEffect(() => {
    if (
      !job ||
      jobActive ||
      notified.current === job.id ||
      job.state === "preparing"
    )
      return;
    if (notified.current === null && job.state !== "done") {
      notified.current = job.id;
      return;
    }
    notified.current = job.id;
    if (job.state === "done" && job.total > 1)
      void stella.notify("Downloads finished", {
        body: `${plural(job.done + job.skipped, "file", "files")} in ${folderLabel(job.folder, st?.downloads ?? "")}`,
      });
  }, [job?.id, job?.state]);

  const available = useMemo(
    () => entries.filter((e) => !e.unavailable),
    [entries],
  );
  const chosen = useMemo(
    () => available.filter((e) => !excluded[e.id]),
    [available, excluded],
  );
  const totalSeconds = useMemo(
    () => entries.reduce((s, e) => s + (e.duration ?? 0), 0),
    [entries],
  );
  const showList =
    list?.state === "done" && entriesOf === list.id && entries.length > 0;

  const getVideos = async (raw?: string) => {
    // A pasted line can carry other words, or two links run together: use the last link in it.
    const text = (raw ?? url).trim();
    const links = text.match(
      /(https?:\/\/|www\.|youtu\.be\/|youtube\.com\/)\S+?(?=https?:\/\/|\s|$)/gi,
    );
    const link = links?.length ? links[links.length - 1] : text;
    setMessage(null);
    if (!link) {
      setMessage("Paste a link to a YouTube playlist or video first.");
      return;
    }
    try {
      await call("/download/clear", {});
      const r = await call<{ ok: boolean; error?: string }>("/list", {
        url: link,
      });
      if (!r.ok) {
        setMessage(r.error ?? "That didn't work.");
        return;
      }
      setEntries([]);
      setEntriesOf(null);
      setExcluded({});
      setItems({});
      setFolder(null);
      setFolderFor(null);
      await poll();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    }
  };

  const paste = async () => {
    try {
      const text = (await stella.clipboard.readText()).trim();
      if (!text) {
        setMessage(
          "The clipboard is empty. Copy the playlist's link from your browser first.",
        );
        return;
      }
      setUrl(text);
      if (/^(https?:\/\/)?([\w-]+\.)*(youtube\.com|youtu\.be)\//i.test(text))
        await getVideos(text);
    } catch {
      setMessage(
        "Couldn't read the clipboard. Paste the link into the box instead.",
      );
    }
  };

  const newLink = async () => {
    setUrl("");
    await call("/list/clear", {});
    await call("/download/clear", {});
    setEntries([]);
    setEntriesOf(null);
    setItems({});
    setExcluded({});
    setMessage(null);
    await poll();
  };

  const toggle = (id: string) =>
    setExcluded((x) => {
      const next = { ...x };
      if (next[id]) delete next[id];
      else next[id] = true;
      return next;
    });
  const allOn = chosen.length === available.length && available.length > 0;
  const toggleAll = () =>
    setExcluded(
      allOn
        ? Object.fromEntries(available.map((e) => [e.id, true as const]))
        : {},
    );

  const chooseFolder = async () => {
    const picked = await stella.pickFolder();
    if (!picked) return;
    if (!picked.path) {
      setMessage(
        "That folder can't be used here. Choose a folder on this computer.",
      );
      return;
    }
    setFolder(picked.path);
  };

  const start = async (which: Entry[], noConverter = false) => {
    if (!folder || !which.length || !list) return;
    setMessage(null);
    const r = await call<{ ok: boolean; error?: string }>("/download", {
      mode,
      quality: mode === "audio" ? audioQuality : videoQuality,
      folder,
      numbered: list.kind === "playlist",
      noConverter,
      items: which.map((e) => ({
        id: e.id,
        url: e.url,
        title: e.title,
        index: e.index,
      })),
    });
    if (!r.ok) {
      setMessage(r.error ?? "Couldn't start.");
      return;
    }
    setItems((prev) => {
      const next = { ...prev };
      for (const e of which)
        next[e.id] = { id: e.id, title: e.title, status: "queued", pct: 0 };
      return next;
    });
    await poll();
  };

  const cancel = async () => {
    await call("/download/cancel", {});
    await poll();
  };
  const backToOptions = async () => {
    await call("/download/clear", {});
    setItems({});
    jobId.current = null;
    await poll();
  };
  const retryFailed = () => {
    const ids = new Set(
      Object.values(items)
        .filter((it) => it.status === "failed" || it.status === "cancelled")
        .map((it) => it.id),
    );
    void start(
      entries.filter((e) => ids.has(e.id)),
      job?.noConverter,
    );
  };
  const openFolder = async () => {
    const where = job?.folder ?? folder;
    if (!where) return;
    const r = await call<{ ok: boolean }>("/open", { path: where });
    if (!r.ok) setMessage(`Couldn't open the folder. It's at ${where}`);
  };

  // ---------- not on a computer ----------
  if (!desktop)
    return (
      <Column gap={12} padding={24} maxWidth={560}>
        <Text variant="title">Download a YouTube playlist</Text>
        <Text color="muted">
          This App runs in Stella on a Windows, Mac or Linux computer, where it
          can save files.
        </Text>
      </Column>
    );

  if (fault && !st)
    return (
      <Column gap={12} padding={24} maxWidth={560}>
        <Text variant="title">Download a YouTube playlist</Text>
        <Text color="muted">{`The downloading part of this App didn't start. Close the App and open it again. (${fault})`}</Text>
      </Column>
    );

  const lost = fault ? (
    <Row gap={8} align="start">
      <Icon name="circle-alert" size={16} color="danger" />
      <Text grow={1}>
        The downloading part of this App stopped. Close the App and open it
        again.
      </Text>
    </Row>
  ) : null;

  // ---------- first screen ----------
  if (!showList) {
    const pad = wide ? Math.max(32, Math.round(height * 0.09)) : 20;
    const side = wide ? 40 : 20;
    const column = Math.max(260, Math.min(620, width - side * 2));
    return (
      <Scroll height={height}>
        <Row justify="center" padding={[pad, side, 32, side]}>
          <Column gap={28} width={column}>
            <Column gap={10}>
              <Text variant={wide ? "display" : "title"}>
                Download a YouTube playlist
              </Text>
              <Text color="muted" size={16}>
                Save a whole playlist, or one video, to this computer as MP4
                video or MP3 audio.
              </Text>
            </Column>
            <Column gap={12}>
              <Row gap={8} align="center">
                <TextField
                  grow
                  width={column - 100}
                  value={url}
                  onChange={setUrl}
                  onSubmit={() => void getVideos()}
                  placeholder="Paste a YouTube playlist or video link"
                  disabled={listing}
                />
                <Button
                  variant="secondary"
                  icon="clipboard-paste"
                  onPress={() => void paste()}
                  disabled={listing}
                >
                  Paste
                </Button>
              </Row>
              {listing ? (
                <Column gap={8}>
                  <Row gap={10} align="center">
                    <Text color="muted" grow={1}>
                      {tools?.ytdlp.state === "getting"
                        ? "Getting ready…"
                        : list && list.count
                          ? `Finding videos… ${list.count.toLocaleString()}${list.expected ? ` of ${list.expected.toLocaleString()}` : ""}`
                          : "Finding videos…"}
                    </Text>
                    <Button
                      variant="ghost"
                      size="small"
                      onPress={() => void call("/list/cancel", {}).then(poll)}
                    >
                      Cancel
                    </Button>
                  </Row>
                  <Progress
                    value={
                      list?.expected ? list.count / list.expected : undefined
                    }
                  />
                </Column>
              ) : (
                <Row>
                  <Button
                    variant="primary"
                    size="large"
                    icon="list-video"
                    onPress={() => void getVideos()}
                    disabled={!url.trim()}
                  >
                    Get videos
                  </Button>
                </Row>
              )}
              {message || (list?.state === "error" && list.error) ? (
                <Row gap={8} align="start">
                  <Icon name="circle-alert" size={16} color="danger" />
                  <Text grow={1}>{message ?? list?.error ?? ""}</Text>
                </Row>
              ) : null}
              {lost}
              {tools ? (
                <ToolStatus
                  name="downloader"
                  tool={tools.ytdlp}
                  onRetry={() =>
                    void call("/tools/retry", { tool: "ytdlp" }).then(poll)
                  }
                />
              ) : null}
            </Column>
            <Divider />
            <Column gap={16}>
              <Fact icon="list-video" title="Whole playlists">
                Every video in one go, numbered in playlist order. Untick the
                ones you don't want.
              </Fact>
              <Fact icon="music" title="MP4 or MP3">
                Video up to 4K, or MP3 audio with the title and cover art.
              </Fact>
              <Fact icon="folder-down" title="Picks up where it left off">
                Videos already in the folder are skipped, so running it again
                only gets what's new.
              </Fact>
            </Column>
            <Text variant="caption" color="muted">
              {RIGHTS}
            </Text>
          </Column>
        </Row>
      </Scroll>
    );
  }

  // ---------- the list ----------
  const locked = jobActive;
  const showStatus = !!job;
  const counted = Object.values(items);
  const saved = counted.filter(
    (i) => i.status === "done" || i.status === "skipped",
  ).length;
  const failed = counted.filter(
    (i) => i.status === "failed" || i.status === "cancelled",
  ).length;
  const already = counted.filter((i) => i.status === "skipped").length;
  const qualityOptions = mode === "audio" ? AUDIO_QUALITY : VIDEO_QUALITY;
  const quality = mode === "audio" ? audioQuality : videoQuality;
  const downloads = st?.downloads ?? "";
  const converterNeeded = !(mode === "video" && quality === "360");
  const ffmpeg = tools?.ffmpeg;
  const what = mode === "audio" ? "MP3" : "MP4";

  const summary = [
    list!.kind === "playlist"
      ? plural(entries.length, "video", "videos")
      : null,
    totalSeconds ? span(totalSeconds) : null,
    entries[0]?.channel && list!.kind === "playlist"
      ? null
      : entries[0]?.channel,
  ]
    .filter(Boolean)
    .join(" · ");

  const panel = (
    <Column gap={wide ? 20 : 14}>
      {lost}
      {wide ? (
        <Column gap={8}>
          <Row>
            <Button
              variant="ghost"
              size="small"
              icon="arrow-left"
              onPress={() => void newLink()}
              disabled={locked}
            >
              New link
            </Button>
          </Row>
          <Text variant="heading" lines={3}>
            {list!.title}
          </Text>
          {summary ? <Text color="muted">{summary}</Text> : null}
        </Column>
      ) : (
        <Row gap={8} align="start">
          <Column gap={4} grow={1}>
            <Text variant="subheading" lines={2}>
              {list!.title}
            </Text>
            {summary ? (
              <Text variant="caption" color="muted">
                {summary}
              </Text>
            ) : null}
          </Column>
          <Button
            variant="ghost"
            size="small"
            icon="arrow-left"
            onPress={() => void newLink()}
            disabled={locked}
          >
            New link
          </Button>
        </Row>
      )}

      {job && jobActive ? (
        <Column gap={12}>
          <Text variant="subheading">
            {job.state === "preparing"
              ? job.note === "converter"
                ? "Getting the converter"
                : "Starting…"
              : `Downloading ${Math.min(job.total, job.done + job.failed + job.skipped + job.cancelled + 1).toLocaleString()} of ${job.total.toLocaleString()}`}
          </Text>
          <Progress
            value={
              job.state === "preparing"
                ? ffmpeg?.total
                  ? (ffmpeg.got ?? 0) / ffmpeg.total
                  : undefined
                : job.progress
            }
          />
          {job.state === "preparing" && job.note === "converter" && ffmpeg ? (
            <Text variant="caption" color="muted">
              {`${toolLine("converter", ffmpeg)} It's needed once, for ${mode === "audio" ? "MP3" : "HD video"}.`}
            </Text>
          ) : job.current ? (
            <Column gap={2}>
              <Text variant="caption" lines={1}>
                {job.current.title}
              </Text>
              <Text variant="caption" color="muted">
                {stageWords({ ...job.current, status: "active" } as ItemState)}
              </Text>
            </Column>
          ) : null}
          <Row>
            <Button variant="secondary" icon="x" onPress={() => void cancel()}>
              Cancel
            </Button>
          </Row>
        </Column>
      ) : job ? (
        <Column gap={14}>
          <Column gap={4}>
            <Text variant="subheading">
              {job.state === "cancelled"
                ? "Stopped"
                : failed === 0 && already === saved && saved > 0
                  ? "Nothing new to download"
                  : failed === 0
                    ? saved === 1
                      ? "Saved"
                      : `All ${saved.toLocaleString()} saved`
                    : `${saved.toLocaleString()} of ${(saved + failed).toLocaleString()} saved`}
            </Text>
            <Text color="muted" lines={2}>
              {[
                failed ? `${failed.toLocaleString()} not downloaded` : null,
                already
                  ? already === saved && !failed
                    ? already === 1
                      ? "It's already in the folder"
                      : `All ${already.toLocaleString()} are already in the folder`
                    : `${already.toLocaleString()} already there`
                  : null,
                job.noConverter
                  ? job.mode === "audio"
                    ? "saved as M4A"
                    : "saved at up to 360p"
                  : null,
              ]
                .filter(Boolean)
                .join(" · ") || folderLabel(job.folder, downloads)}
            </Text>
          </Column>
          {job.error && !job.error.startsWith("converter:") ? (
            <Row gap={8} align="start">
              <Icon name="circle-alert" size={16} color="danger" />
              <Text grow={1}>{job.error}</Text>
            </Row>
          ) : null}
          {job.error?.startsWith("converter:") ? (
            <Column gap={10}>
              <Row gap={8} align="start">
                <Icon name="circle-alert" size={16} color="danger" />
                <Text
                  grow={1}
                >{`Couldn't get the converter. ${job.error.slice(10)}`}</Text>
              </Row>
              <Text variant="caption" color="muted">
                {mode === "audio"
                  ? "Without it, audio is saved as M4A instead of MP3."
                  : "Without it, video is saved at up to 360p."}
              </Text>
              <Row gap={8} wrap>
                <Button
                  variant="primary"
                  icon="rotate-cw"
                  onPress={() => void start(chosen)}
                >
                  Try again
                </Button>
                <Button
                  variant="secondary"
                  onPress={() => void start(chosen, true)}
                >
                  Download without it
                </Button>
              </Row>
            </Column>
          ) : (
            <Row gap={8} wrap>
              {saved > 0 ? (
                <Button
                  variant="primary"
                  icon="folder-open"
                  onPress={() => void openFolder()}
                >
                  Open folder
                </Button>
              ) : null}
              {failed > 0 ? (
                <Button
                  variant="secondary"
                  icon="rotate-cw"
                  onPress={retryFailed}
                >
                  {`Retry ${failed.toLocaleString()}`}
                </Button>
              ) : null}
              <Button variant="ghost" onPress={() => void backToOptions()}>
                Change options
              </Button>
            </Row>
          )}
        </Column>
      ) : (
        <Column gap={wide ? 16 : 12}>
          {wide ? null : (
            <Row gap={8} align="center" wrap>
              <Segmented
                value={mode}
                onChange={(v) => setMode(v === "audio" ? "audio" : "video")}
                options={[
                  { value: "video", label: "Video (MP4)" },
                  { value: "audio", label: "Audio (MP3)" },
                ]}
              />
              <Select
                value={quality}
                options={qualityOptions}
                onChange={(v) =>
                  mode === "audio" ? setAudioQuality(v) : setVideoQuality(v)
                }
              />
            </Row>
          )}
          {wide ? (
            <Column gap={8}>
              <Text variant="label" color="muted">
                Save as
              </Text>
              <Segmented
                value={mode}
                onChange={(v) => setMode(v === "audio" ? "audio" : "video")}
                options={[
                  { value: "video", label: "Video (MP4)" },
                  { value: "audio", label: "Audio (MP3)" },
                ]}
              />
            </Column>
          ) : null}
          {wide ? (
            <Select
              label="Quality"
              value={quality}
              options={qualityOptions}
              onChange={(v) =>
                mode === "audio" ? setAudioQuality(v) : setVideoQuality(v)
              }
            />
          ) : null}
          <Column gap={8}>
            {wide ? (
              <Text variant="label" color="muted">
                Save to
              </Text>
            ) : null}
            <Row gap={10} align="center">
              <Icon name="folder" size={16} color="muted" />
              <Text grow={1} lines={wide ? 2 : 1}>
                {folder ? folderLabel(folder, downloads) : "…"}
              </Text>
              <Button
                variant="secondary"
                size="small"
                onPress={() => void chooseFolder()}
              >
                Change
              </Button>
            </Row>
          </Column>
          <Button
            variant="primary"
            size="large"
            icon="arrow-down-to-line"
            fullWidth
            disabled={!chosen.length || !folder}
            onPress={() => void start(chosen)}
          >
            {chosen.length === 0
              ? "Tick the videos to download"
              : chosen.length === 1
                ? `Download as ${what}`
                : `Download ${chosen.length.toLocaleString()} as ${what}`}
          </Button>
          {converterNeeded &&
          ffmpeg &&
          (ffmpeg.state === "getting" || ffmpeg.state === "error") ? (
            <ToolStatus
              name="converter"
              tool={ffmpeg}
              onRetry={() =>
                void call("/tools/retry", { tool: "ffmpeg" }).then(poll)
              }
            />
          ) : null}
          {message ? (
            <Row gap={8} align="start">
              <Icon name="circle-alert" size={16} color="danger" />
              <Text grow={1}>{message}</Text>
            </Row>
          ) : null}
        </Column>
      )}
      {wide ? (
        <Text variant="caption" color="muted">
          {RIGHTS}
        </Text>
      ) : null}
    </Column>
  );

  const header = (
    <Row gap={12} align="center" padding={[0, 10]}>
      {showStatus ? (
        <Text variant="label" color="muted">
          {plural(Object.keys(items).length, "video", "videos")}
        </Text>
      ) : (
        <Checkbox
          checked={allOn}
          onChange={toggleAll}
          label={
            allOn
              ? "All"
              : `${chosen.length.toLocaleString()} of ${available.length.toLocaleString()}`
          }
        />
      )}
      <Spacer />
      {entries.length - available.length > 0 ? (
        <Text variant="caption" color="muted">
          {`${(entries.length - available.length).toLocaleString()} can't be downloaded`}
        </Text>
      ) : null}
    </Row>
  );

  const shown = showStatus ? entries.filter((e) => items[e.id]) : entries;
  const listView = (
    <List
      grow
      items={shown}
      itemKey={(e) => e.id}
      estimatedItemHeight={48}
      renderItem={(e) => (
        <EntryRow
          entry={e}
          it={items[e.id]}
          checked={!excluded[e.id]}
          locked={locked || showStatus}
          width={width}
          onToggle={toggle}
        />
      )}
    />
  );

  if (wide)
    return (
      <Row height={height} align="stretch">
        <Scroll
          width={Math.min(400, Math.max(340, Math.round(width * 0.36)))}
          height={height}
        >
          <Column padding={[28, 28, 28, 32]}>{panel}</Column>
        </Scroll>
        <Divider vertical />
        <Column grow={1} gap={8} padding={[20, 24, 0, 16]} height={height}>
          {header}
          {listView}
        </Column>
      </Row>
    );

  return (
    <Column height={height} gap={12} padding={[16, 16, 0, 16]}>
      {panel}
      <Divider />
      {header}
      {listView}
    </Column>
  );
}
