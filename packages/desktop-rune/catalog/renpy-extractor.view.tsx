import {
  Button,
  Column,
  Disclosure,
  Divider,
  Icon,
  List,
  Progress,
  Row,
  Segmented,
  Text,
  TextField,
  stella,
  useEffect,
  useInterval,
  useMemo,
  useState,
  useStorage,
  useViewport,
} from "@stella/view";

// Ren'Py Extractor: opens a Ren'Py game's folder (or one .rpa archive) through the helper beside it,
// lists what the archives hold, and unpacks them into a new folder inside the game's folder, with
// progress. Compiled scripts (.rpyc) can be turned back into .rpy with unrpyc when Python is here.
// Nothing in the game runs.

type Archive = { path: string; rel: string; name: string; size: number; version: string; count: number; bytes: number; error?: string };
type Scan = {
  root: string;
  rootShown: string;
  game: string;
  out: string;
  outShown: string;
  archives: Archive[];
  files: [archive: number, name: string, size: number][];
  kinds: Record<string, { n: number; bytes: number }>;
  rpyc: number;
  rpy: number;
};
type Job = { total: number; done: number; bytes: number; totalBytes: number; current: string; out: string; outShown: string; finished: boolean; cancelled: boolean; error: string; failed: string[]; failedCount: number };
type Dec = { total: number; done: number; ok: number; kept: number; unreadable: number; failed: string[]; finished: boolean; error: string; out: string; outShown: string; current: string };

const errText = (e: unknown) => (e as Error)?.message ?? String(e);
const count = (n: number) => n.toLocaleString();
const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`;
const bytes = (b: number) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} B`);
const KIND_ORDER = ["Images", "Audio", "Video", "Scripts", "Fonts", "Other"];
const KINDS: Record<string, string> = {};
for (const e of ["png", "jpg", "jpeg", "webp", "avif", "gif", "bmp", "svg"]) KINDS[e] = "Images";
for (const e of ["ogg", "opus", "mp3", "wav", "flac", "m4a", "aac"]) KINDS[e] = "Audio";
for (const e of ["webm", "mp4", "mkv", "ogv", "avi", "mov", "m4v"]) KINDS[e] = "Video";
for (const e of ["rpy", "rpyc", "rpym", "rpymc", "py", "pyc", "pyo"]) KINDS[e] = "Scripts";
for (const e of ["ttf", "otf", "ttc", "woff", "woff2"]) KINDS[e] = "Fonts";
const kindOf = (n: string) => KINDS[(n.split(".").pop() ?? "").toLowerCase()] ?? "Other";
const ICON: Record<string, string> = { Images: "image", Audio: "music", Video: "film", Scripts: "file-code", Fonts: "type", Other: "file" };

async function call<T>(path: string, body?: unknown): Promise<T> {
  const base = await stella.helper();
  const res = await stella.fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const data = await res.json<T & { error?: string }>();
  if (data && (data as { error?: string }).error) throw new Error((data as { error?: string }).error);
  return data;
}

const WHERE = [
  "Steam: right-click the game, then Manage, then Browse local files.",
  "itch.io or a download: the folder you unzipped, with the game’s .exe or .sh in it.",
  "Mac: right-click the app, Show Package Contents, then Contents › Resources › autorun.",
];

export default function RenpyExtractor() {
  const vp = useViewport();
  const wide = vp.width >= 760;
  const pad = wide ? 28 : 16;
  const [scan, setScan] = useState<Scan | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [kind, setKind] = useState("all");
  const [query, setQuery] = useState("");
  const [out, setOut] = useState<{ path: string; shown: string } | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [dec, setDec] = useState<Dec | null>(null);
  const [python, setPython] = useState<string | null | undefined>(undefined);
  const [last, setLast] = useStorage<string>("last", "");

  const open = async (path: string) => {
    setError("");
    setBusy("Reading the archives…");
    try {
      const s = await call<Scan>("/scan", { path });
      setScan(s);
      setOut(null);
      setJob(null);
      setDec(null);
      setKind("all");
      setQuery("");
      setLast(path);
    } catch (e) {
      setError(errText(e));
    }
    setBusy("");
  };

  // the last game opened comes back on its own
  useEffect(() => {
    if (last) void open(last).catch(() => {});
    void call<{ python: string | null }>("/python").then((r) => setPython(r.python)).catch(() => setPython(null));
  }, []);

  const pick = async (how: "folder" | "file") => {
    setError("");
    try {
      const path = how === "folder" ? (await stella.pickFolder())?.path : (await stella.pickFile({ accept: [".rpa", ".rpi"] }))?.path;
      if (path) await open(path);
    } catch (e) {
      setError(errText(e));
    }
  };

  const running = !!job && !job.finished;
  const decoding = !!dec && !dec.finished;
  useInterval(async () => {
    try {
      if (running) setJob(await call<Job>("/progress"));
      if (decoding) setDec(await call<Dec>("/decompile-progress"));
    } catch (e) {
      setError(errText(e));
    }
  }, running || decoding ? 250 : null);

  const files = useMemo(() => {
    if (!scan) return [];
    const q = query.trim().toLowerCase();
    return scan.files.filter(([, n]) => (kind === "all" || kindOf(n) === kind) && (!q || n.toLowerCase().includes(q)));
  }, [scan, kind, query]);

  const target = out ?? (scan ? { path: scan.out, shown: scan.outShown } : null);
  const filtered = !!scan && files.length !== scan.files.length;

  const unpack = async (only: boolean) => {
    if (!scan || !target) return;
    setError("");
    setDec(null);
    try {
      await call("/unpack", { names: only ? files.map(([, n]) => n) : null, out: target.path });
      setJob(await call<Job>("/progress"));
    } catch (e) {
      setError(errText(e));
    }
  };

  const decompile = async () => {
    if (!target) return;
    setError("");
    try {
      await call("/decompile", { out: target.path });
      setDec(await call<Dec>("/decompile-progress"));
    } catch (e) {
      setError(errText(e));
    }
  };

  const changeOut = async () => {
    try {
      const f = await stella.pickFolder();
      if (f?.path) setOut({ path: f.path, shown: f.path });
    } catch (e) {
      setError(errText(e));
    }
  };

  const reveal = (path: string) => call("/reveal", { path }).catch((e) => setError(errText(e)));

  // ───────── first screen ─────────
  if (!scan) {
    return (
      <Column height={vp.height} align="center" justify="center" padding={24}>
        <Column gap={22} maxWidth={560} width="full">
          <Column gap={8}>
            <Text variant="title">Unpack a Ren’Py game</Text>
            <Text color="muted">Open the game’s folder. Its .rpa archives unpack into a new folder inside it: images, music, scripts and the rest.</Text>
          </Column>
          <Row gap={8} wrap>
            <Button variant="primary" size="large" icon="folder-open" onPress={() => pick("folder")} disabled={!!busy}>
              {busy ? "Reading…" : "Open the game folder"}
            </Button>
            <Button size="large" icon="file-archive" onPress={() => pick("file")} disabled={!!busy}>
              Open an .rpa file
            </Button>
          </Row>
          {busy ? <Text color="muted">{busy}</Text> : null}
          {error ? <Text color="danger">{error}</Text> : null}
          <Disclosure title="Where’s the game folder?">
            <Column gap={8} padding={[8, 0, 0, 0]}>
              {WHERE.map((s, i) => (
                <Row key={i} gap={10} align="start">
                  <Text color="muted" mono>{`${i + 1}.`}</Text>
                  <Text grow>{s}</Text>
                </Row>
              ))}
            </Column>
          </Disclosure>
          <Row gap={10} align="center">
            <Icon name="shield-check" size={16} color="muted" />
            <Text color="muted">The archives are only read. Nothing in the game runs.</Text>
          </Row>
        </Column>
      </Column>
    );
  }

  // ───────── the game ─────────
  const good = scan.archives.filter((a) => !a.error);
  const bad = scan.archives.filter((a) => a.error);
  const total = scan.files.reduce((s, f) => s + f[2], 0);
  const kinds = KIND_ORDER.filter((k) => scan.kinds[k]?.n);
  const scripts = scan.rpyc + scan.files.filter(([, n]) => /\.rpym?c$/i.test(n)).length;
  const finished = !!job?.finished && !job.cancelled && !job.error;
  const stat = (label: string, value: string) => (
    <Column key={label} grow padding={[8, 12]} radius="md" border background="surface" gap={0}>
      <Text color="muted" size="sm">{label}</Text>
      <Text variant="heading">{value}</Text>
    </Column>
  );

  return (
    <Column height={vp.height}>
      <Column padding={[pad - 6, pad, 8, pad]} gap={12}>
        <Row gap={12} align="center" wrap>
          <Column grow gap={2}>
            <Text variant="heading" lines={1}>{scan.game}</Text>
            <Text color="muted" size="sm" lines={1}>{scan.rootShown}</Text>
          </Column>
          <Button size="small" variant="ghost" icon="folder-open" onPress={() => pick("folder")} disabled={running || decoding}>Open another</Button>
        </Row>
        {scan.archives.length === 0 ? (
          <Column gap={6} padding={[12, 14]} radius="md" border background="surface">
            <Text weight={600}>No .rpa archives here</Text>
            <Text color="muted">
              {scan.rpyc || scan.rpy
                ? "This game keeps its files loose in its game folder, so there’s nothing to unpack."
                : "Pick the folder that holds the game’s .exe or .sh, or its game folder."}
            </Text>
          </Column>
        ) : (
          <Row gap={10}>
            {stat("Files", count(scan.files.length))}
            {stat("Size", bytes(total))}
            {stat("Archives", count(good.length))}
            {wide ? stat("Scripts", count(scripts)) : null}
          </Row>
        )}
        {bad.map((a) => (
          <Row key={a.path} gap={10} align="start" padding={[10, 12]} radius="md" background="subtle">
            <Icon name="triangle-alert" size={16} color="warning" />
            <Column grow gap={1}>
              <Text weight={600}>{`${a.name} can’t be opened`}</Text>
              <Text color="muted" size="sm">{a.error}</Text>
            </Column>
          </Row>
        ))}
        {scan.files.length ? (
          <Column gap={10}>
            <Segmented
              value={kind}
              options={[{ value: "all", label: `All ${count(scan.files.length)}` }, ...kinds.map((k) => ({ value: k, label: `${k} ${count(scan.kinds[k]!.n)}` }))]}
              onChange={setKind}
            />
            <TextField value={query} onChange={setQuery} placeholder="Search file names" />
          </Column>
        ) : null}
        {error ? <Text color="danger">{error}</Text> : null}
      </Column>
      {files.length ? (
        <List
          items={files}
          itemKey={(f) => f[1]}
          estimatedItemHeight={40}
          dividers
          grow
          renderItem={(f) => (
            <Row gap={10} align="center" padding={[8, pad]}>
              <Icon name={ICON[kindOf(f[1])] ?? "file"} size={15} color="muted" />
              <Text grow lines={1}>{f[1]}</Text>
              {wide ? <Text color="muted" size="sm">{scan.archives[f[0]]?.name}</Text> : null}
              <Text color="muted" size="sm">{bytes(f[2])}</Text>
            </Row>
          )}
        />
      ) : (
        <Column grow padding={[24, pad]} align="center">
          <Text color="muted">{scan.files.length ? "No file names match." : ""}</Text>
        </Column>
      )}
      {scan.files.length ? <Divider /> : null}
      {scan.files.length ? (
        <Column padding={[10, pad, pad, pad]} gap={10}>
          {running && job ? (
            <Column gap={6}>
              <Progress value={job.totalBytes ? job.bytes / job.totalBytes : job.done / Math.max(1, job.total)} />
              <Row gap={8} align="center">
                <Text size="sm" grow lines={1}>{`${count(job.done)} of ${count(job.total)} · ${job.current}`}</Text>
                <Button size="small" variant="ghost" icon="x" onPress={() => call("/cancel")}>Stop</Button>
              </Row>
            </Column>
          ) : job?.finished ? (
            <Column gap={6}>
              <Row gap={8} align="center">
                <Icon name={job.error || job.failedCount ? "triangle-alert" : "circle-check"} size={16} color={job.error || job.failedCount ? "warning" : "success"} />
                <Text grow lines={2}>
                  {job.error
                    ? job.error
                    : job.cancelled
                      ? `Stopped after ${plural(job.done, "file", "files")}.`
                      : `Unpacked ${plural(job.done - job.failedCount, "file", "files")} to ${job.outShown}`}
                </Text>
              </Row>
              {job.failedCount ? <Text color="muted" size="sm" lines={3}>{`${plural(job.failedCount, "file", "files")} couldn’t be written: ${job.failed.slice(0, 5).join(", ")}`}</Text> : null}
            </Column>
          ) : (
            <Row gap={6} align="center" wrap>
              <Text color="muted" size="sm">Unpacks to</Text>
              <Text size="sm" grow lines={1}>{target?.shown}</Text>
              <Button size="small" variant="ghost" onPress={changeOut}>Change</Button>
            </Row>
          )}
          {decoding && dec ? (
            <Column gap={6}>
              <Progress value={dec.total ? dec.done / dec.total : undefined} />
              <Text size="sm" lines={1}>{dec.total ? `Decompiling ${count(dec.done)} of ${count(dec.total)} · ${dec.current}` : dec.current || "Starting…"}</Text>
            </Column>
          ) : dec?.finished ? (
            <Row gap={8} align="start">
              <Icon name={dec.error || dec.failed.length ? "triangle-alert" : "circle-check"} size={16} color={dec.error || dec.failed.length ? "warning" : "success"} />
              <Text grow lines={3}>
                {dec.error ||
                  [
                    dec.ok ? `Decompiled ${plural(dec.ok, "script", "scripts")} to .rpy` : "",
                    dec.kept ? `${plural(dec.kept, "script", "scripts")} already had the game’s own .rpy, kept as it is` : "",
                    dec.unreadable ? `${plural(dec.unreadable, "file isn’t", "files aren’t")} a standard .rpyc (the game may protect them)` : "",
                    dec.failed.length ? `${count(dec.failed.length)} failed: ${dec.failed.slice(0, 4).join(", ")}` : "",
                  ].filter(Boolean).join(". ") + "."}
              </Text>
            </Row>
          ) : null}
          <Row gap={8} align="center" wrap>
            {finished || (job?.finished && !job.error) ? (
              <Button variant={finished ? "primary" : "secondary"} icon="folder-open" onPress={() => reveal(job!.out)}>Show the files</Button>
            ) : (
              <Button variant="primary" icon="package-open" onPress={() => unpack(false)} disabled={running || decoding}>
                {`Unpack all ${count(scan.files.length)}`}
              </Button>
            )}
            {filtered && !running && files.length ? (
              <Button icon="filter" onPress={() => unpack(true)} disabled={decoding}>{`Unpack the ${count(files.length)} shown`}</Button>
            ) : null}
            {finished && filtered ? null : finished ? <Button icon="refresh-cw" variant="ghost" onPress={() => unpack(false)} disabled={decoding}>Unpack again</Button> : null}
            {finished && scripts ? (
              python ? (
                <Button icon="file-code" onPress={decompile} disabled={decoding} tooltip={`Turns the compiled .rpyc scripts into readable .rpy files with unrpyc (Python ${python}).`}>
                  {`Decompile ${plural(scripts, "script", "scripts")}`}
                </Button>
              ) : python === null ? (
                <Row gap={6} align="center" wrap>
                  <Text color="muted" size="sm">Decompiling scripts needs Python 3.9 or newer.</Text>
                  <Button size="small" variant="ghost" icon="external-link" onPress={() => stella.openUrl("https://www.python.org/downloads/")}>Get Python</Button>
                </Row>
              ) : null
            ) : null}
          </Row>
        </Column>
      ) : null}
    </Column>
  );
}