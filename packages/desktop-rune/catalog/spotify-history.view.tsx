import { Button, Chart, Column, Disclosure, Icon, List, Pressable, Row, Segmented, Select, Switch, Text, TextField, stella, useEffect, useMemo, useState, useStorage, useViewport } from "@stella/view";

// Spotify History: opens Spotify's Extended Streaming History (or the shorter Account data) download
// through the helper beside it, which reads the plays and answers each question, and shows top
// artists, songs and albums with hours, all time or by year. Nothing leaves this computer.

type Ranked = { name: string; by?: string; hours: number; plays: number };
type Stats = {
  hours: number; plays: number; skips: number; days: number; artists: number; tracks: number;
  topArtists: Ranked[]; topTracks: Ranked[]; topAlbums: Ranked[];
  buckets: { key: number; hours: number }[]; hourOfDay: number[]; weekdays: number[];
};
type Loaded = { sources: string[]; extended: boolean; plays: number; first: number; last: number; years: { year: number; hours: number }[]; kinds: number[] };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const n0 = (n: number) => Math.round(n).toLocaleString();
const hrs = (h: number) => (h >= 10 ? `${n0(h)} h` : h >= 1 ? `${h.toFixed(1)} h` : `${Math.round(h * 60)} min`);
const yearOf = (ms: number) => new Date(ms).getFullYear();
const errText = (e: unknown) => (e as Error)?.message ?? String(e);

async function call<T>(path: string, body: unknown): Promise<T> {
  const base = await stella.helper();
  const res = await stella.fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json<T & { error?: string }>();
  if (data.error) throw new Error(data.error);
  return data;
}

const STEPS = [
  "Sign in at spotify.com and open Account, then Privacy settings (Account privacy).",
  "Under Download your data, tick Extended streaming history (all your plays since the account began). Account data covers only the last year.",
  "Confirm the email Spotify sends. The download comes by email, often within days, at most 30.",
  "Download my_spotify_data.zip and open it here, or the folder you unzipped it into.",
];

export default function SpotifyHistory() {
  const vp = useViewport();
  const wide = vp.width >= 760;
  const pad = wide ? 28 : 16;
  const [paths, setPaths] = useStorage<string[]>("paths", []);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [year, setYear] = useState("all");
  const [kind, setKind] = useState("0");
  const [skipsOut, setSkipsOut] = useStorage("over30s", true);
  const [tab, setTab] = useState("artists");
  const [artist, setArtist] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const load = async (list: string[]) => {
    setBusy("Reading your listening history…");
    setError("");
    try {
      const l = await call<Loaded>("/load", { paths: list });
      setLoaded(l);
      setPaths(list);
      setYear("all");
      setArtist(null);
      setKind(l.kinds[0] ? "0" : "1");
    } catch (e) {
      setError(errText(e));
    }
    setBusy("");
  };

  // opens the last download again on launch
  useEffect(() => {
    if (paths.length && !loaded) void load(paths);
  }, []);

  useEffect(() => {
    if (!loaded) return;
    let live = true;
    call<Stats>("/stats", { year: year === "all" ? null : Number(year), kind: Number(kind), minSec: skipsOut ? 30 : 0, artist, top: 100 })
      .then((s) => live && setStats(s))
      .catch((e) => live && setError(errText(e)));
    return () => { live = false; };
  }, [loaded, year, kind, skipsOut, artist]);

  const open = async (how: "file" | "folder") => {
    try {
      const path = how === "file" ? (await stella.pickFile({ accept: [".zip", ".json"] }))?.path : (await stella.pickFolder())?.path;
      if (path) await load([path]);
    } catch (e) {
      setError(errText(e));
    }
  };

  const rows = useMemo(() => {
    if (!stats) return [] as Ranked[];
    const list = tab === "artists" ? stats.topArtists : tab === "songs" ? stats.topTracks : stats.topAlbums;
    const q = query.trim().toLowerCase();
    return q ? list.filter((r) => r.name.toLowerCase().includes(q) || (r.by ?? "").toLowerCase().includes(q)) : list;
  }, [stats, tab, query]);

  if (!loaded) {
    return (
      <Column height={vp.height} align="center" justify="center" padding={24}>
        <Column gap={22} maxWidth={540} width="full">
          <Column gap={8}>
            <Text variant="title">Your Spotify, all of it</Text>
            <Text color="muted">Open the data download Spotify gives you to see your top artists, songs and albums, and how many hours you listened, all time and year by year.</Text>
          </Column>
          <Row gap={8} wrap>
            <Button variant="primary" size="large" icon="file-archive" onPress={() => open("file")} disabled={!!busy}>{busy ? "Reading…" : "Open the ZIP"}</Button>
            <Button size="large" icon="folder-open" onPress={() => open("folder")} disabled={!!busy}>Open a folder</Button>
          </Row>
          {busy ? <Text color="muted">{busy}</Text> : null}
          {error ? <Text color="danger">{error}</Text> : null}
          <Disclosure title="How to get your Spotify download" defaultOpen>
            <Column gap={8} padding={[8, 0, 0, 0]}>
              {STEPS.map((s, i) => (
                <Row key={i} gap={10} align="start"><Text color="muted" mono>{`${i + 1}.`}</Text><Text grow>{s}</Text></Row>
              ))}
            </Column>
          </Disclosure>
          <Row gap={10} align="center"><Icon name="shield-check" size={16} color="muted" /><Text color="muted">It reads the download on this computer. No Spotify login, nothing uploaded.</Text></Row>
        </Column>
      </Column>
    );
  }

  const years = loaded.years.map((y) => ({ value: String(y.year), label: String(y.year) }));
  const span = `${yearOf(loaded.first)}–${yearOf(loaded.last)}`;
  const chart = stats
    ? year === "all"
      ? stats.buckets.map((b) => ({ when: String(b.key), hours: Math.round(b.hours * 10) / 10 }))
      : MONTHS.map((m, i) => ({ when: m, hours: Math.round((stats.buckets.find((b) => b.key === i)?.hours ?? 0) * 10) / 10 }))
    : [];
  const tile = (label: string, value: string) => (
    <Column key={label} grow padding={[8, 12]} radius="md" border background="surface">
      <Text color="muted" size="sm">{label}</Text>
      <Text variant="heading">{value}</Text>
    </Column>
  );
  const unit = kind === "0" ? { who: "Artists", what: "Songs" } : { who: "Shows", what: "Episodes" };

  const list = (
    <Column grow gap={8} minWidth={0}>
      <Row gap={8} align="center" wrap>
        {artist ? (
          <Button size="small" variant="ghost" icon="arrow-left" onPress={() => { setArtist(null); setTab("artists"); }}>{artist}</Button>
        ) : (
          <Segmented value={tab} onChange={setTab} options={[{ value: "artists", label: unit.who }, { value: "songs", label: unit.what }, ...(loaded.extended && kind === "0" ? [{ value: "albums", label: "Albums" }] : [])]} />
        )}
        <TextField value={query} onChange={setQuery} placeholder="Search" grow />
      </Row>
      <List
        grow
        items={rows}
        itemKey={(r, i) => `${r.name}|${r.by ?? ""}|${i}`}
        estimatedItemHeight={44}
        renderItem={(r) => {
          const rank = (stats?.[tab === "artists" ? "topArtists" : tab === "songs" ? "topTracks" : "topAlbums"] ?? []).indexOf(r) + 1;
          const body = (
            <Row gap={12} align="center" padding={[6, 4]}>
              <Text color="muted" mono width={28} align="end">{String(rank)}</Text>
              <Column grow gap={0}>
                <Text weight={600} lines={1}>{r.name}</Text>
                {r.by && !artist ? <Text color="muted" size="sm" lines={1}>{r.by}</Text> : null}
              </Column>
              <Column align="end" gap={0}>
                <Text weight={500}>{hrs(r.hours)}</Text>
                <Text color="muted" size="sm">{`${n0(r.plays)} plays`}</Text>
              </Column>
            </Row>
          );
          return tab === "artists" && !artist ? (
            <Pressable onPress={() => { setArtist(r.name); setTab("songs"); setQuery(""); }} hoverBackground="subtle" radius="sm" cursor="pointer" label={`${r.name}: songs`}>{body}</Pressable>
          ) : body;
        }}
      />
    </Column>
  );

  return (
    <Column height={vp.height} padding={[pad - 6, pad, pad - 6, pad]} gap={12}>
      <Row gap={10} align="center" wrap>
        <Column grow gap={0}>
          <Text variant="heading">{artist ? artist : year === "all" ? `Your Spotify, ${span}` : `Your Spotify in ${year}`}</Text>
          <Text color="muted" size="sm" lines={1}>{loaded.extended ? "Extended streaming history" : "Account data (the last year only)"}{` · ${n0(loaded.plays)} plays`}</Text>
        </Column>
        <Select value={year} onChange={(v) => setYear(v)} options={[{ value: "all", label: "All time" }, ...years.reverse()]} width={130} />
        {loaded.kinds[1] ? <Segmented value={kind} onChange={(v) => { setKind(v); setTab("artists"); setArtist(null); }} options={[{ value: "0", label: "Music" }, { value: "1", label: "Podcasts" }]} /> : null}
        <Button size="small" variant="ghost" icon="folder-open" onPress={() => open("file")}>Open another</Button>
      </Row>
      {error ? <Text color="danger">{error}</Text> : null}
      {stats ? (
        <Row gap={10}>
          {tile("Hours", n0(stats.hours))}
          {tile("Plays", n0(stats.plays))}
          {tile(artist ? unit.what : unit.who, n0(artist ? stats.tracks : stats.artists))}
          {wide ? tile("Days listened", n0(stats.days)) : null}
        </Row>
      ) : <Text color="muted">Counting…</Text>}
      {wide ? (
        <Row grow gap={16} align="stretch">
          <Column width="44%" gap={10}>
            <Text weight={600}>{year === "all" ? "Hours by year" : "Hours by month"}</Text>
            <Chart type="bar" data={chart} x="when" y="hours" height={170} />
            <Disclosure title="When you listen">
              <Chart type="bar" data={(stats?.hourOfDay ?? []).map((h, i) => ({ hour: `${i}`, hours: Math.round(h * 10) / 10 }))} x="hour" y="hours" height={110} />
              <Chart type="bar" data={(stats?.weekdays ?? []).map((h, i) => ({ day: DAYS[i]!, hours: Math.round(h * 10) / 10 }))} x="day" y="hours" height={110} />
            </Disclosure>
            <Switch checked={skipsOut} onChange={setSkipsOut} label="Only count plays of 30 seconds or more" />
          </Column>
          {list}
        </Row>
      ) : (
        <Column grow gap={10}>
          <Chart type="bar" data={chart} x="when" y="hours" height={120} />
          <Switch checked={skipsOut} onChange={setSkipsOut} label="Only count plays of 30 seconds or more" />
          {list}
        </Column>
      )}
    </Column>
  );
}