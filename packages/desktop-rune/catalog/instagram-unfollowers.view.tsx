import {
  Button,
  Column,
  Disclosure,
  Icon,
  List,
  Pressable,
  Row,
  Segmented,
  Text,
  TextField,
  stella,
  useMemo,
  useState,
  useStorage,
  useViewport,
} from "@stella/view";

// Instagram Unfollowers: opens an Instagram data download (its ZIP or unzipped folder, JSON or HTML)
// through the helper beside it, which reads only the follower lists, and shows who doesn't follow
// back. Each download's followers are kept (usernames only) so the next one shows who unfollowed in
// between. Nothing leaves this computer, and nothing signs in to Instagram.

type Person = [username: string, at: number];
type Export = {
  name: string;
  account: string;
  exportedAt: number;
  followers: Person[];
  following: Person[];
  pending: Person[];
  format: "json" | "html";
};
/** A download's followers, kept to compare the next one against. */
type Snapshot = { at: number; followers: string[] };
type Tab = "notBack" | "fans" | "unfollowed" | "pending";
type Row = { u: string; at: number; note?: string };

const SNAP_MAX = 25_000;
const lc = (s: string) => s.toLowerCase();
const count = (n: number) => n.toLocaleString();
const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`;
const day = (ms: number) => (ms ? new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "");
const errText = (e: unknown) => (e as Error)?.message ?? String(e);

async function readExport(path: string): Promise<Export> {
  const base = await stella.helper();
  const res = await stella.fetch(`${base}/read`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) });
  const data = await res.json<Export & { error?: string }>();
  if (data.error) throw new Error(data.error);
  data.exportedAt = Math.round(data.exportedAt);
  return data;
}

const STEPS = [
  "In Instagram, open Accounts Center, then Your information and permissions, then Export your information.",
  "Choose Create export, pick your Instagram account, then Export to device.",
  "Under Customize information, tick only Followers and following (it comes much faster).",
  "Set Date range to All time and Format to JSON, then Start export.",
  "Instagram emails you when it’s ready, usually within an hour. Download the ZIP and open it here.",
];

export default function InstagramUnfollowers() {
  const vp = useViewport();
  const wide = vp.width >= 760;
  const pad = wide ? 28 : 16;
  const [data, setData] = useState<Export | null>(null);
  const [older, setOlder] = useState<{ at: number; followers: Set<string>; from: string } | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [tab, setTab] = useState<Tab>("notBack");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("recent");
  const [showHidden, setShowHidden] = useState(false);
  const [snapshots, setSnapshots] = useStorage<Record<string, Snapshot[]>>("snapshots", {});
  const [hidden, setHidden] = useStorage<string[]>("hidden", []);
  const hiddenSet = useMemo(() => new Set(hidden.map(lc)), [hidden]);

  const keep = (e: Export) => {
    const key = lc(e.account || "unknown");
    setSnapshots((all) => {
      const list = (all[key] ?? []).filter((s) => Math.abs(s.at - e.exportedAt) > 60_000);
      list.push({ at: e.exportedAt, followers: e.followers.slice(0, SNAP_MAX).map((p) => p[0]) });
      list.sort((a, b) => b.at - a.at);
      return { ...all, [key]: list.slice(0, 3) };
    });
  };

  const open = async (how: "file" | "folder") => {
    setError("");
    setNote("");
    let path: string | undefined;
    try {
      if (how === "file") path = (await stella.pickFile({ accept: [".zip", ".json", ".html"] }))?.path;
      else path = (await stella.pickFolder())?.path;
    } catch (e) {
      setError(errText(e));
      return;
    }
    if (!path) return;
    setBusy("Reading your download…");
    try {
      const e = await readExport(path);
      const prev = (snapshots[lc(e.account || "unknown")] ?? []).find((s) => s.at < e.exportedAt - 60_000);
      setOlder(prev ? { at: prev.at, followers: new Set(prev.followers.map(lc)), from: "" } : null);
      setData(e);
      keep(e);
      setTab("notBack");
      setQuery("");
    } catch (e) {
      setError(errText(e));
    }
    setBusy("");
  };

  const compare = async () => {
    if (!data) return;
    setError("");
    let path: string | undefined;
    try {
      path = (await stella.pickFile({ accept: [".zip", ".json", ".html"] }))?.path;
    } catch (e) {
      setError(errText(e));
      return;
    }
    if (!path) return;
    setBusy("Reading the other download…");
    try {
      const e = await readExport(path);
      if (data.account && e.account && lc(data.account) !== lc(e.account)) throw new Error(`That download is for @${e.account}, not @${data.account}.`);
      if (Math.abs(e.exportedAt - data.exportedAt) < 60_000) throw new Error("That’s the same download. Pick one made on another day.");
      keep(e);
      if (e.exportedAt > data.exportedAt) {
        // the one just picked is newer: it becomes the one shown
        setOlder({ at: data.exportedAt, followers: new Set(data.followers.map((p) => lc(p[0]))), from: data.name });
        setData(e);
      } else setOlder({ at: e.exportedAt, followers: new Set(e.followers.map((p) => lc(p[0]))), from: e.name });
      setTab("unfollowed");
    } catch (e) {
      setError(errText(e));
    }
    setBusy("");
  };

  const lists = useMemo(() => {
    if (!data) return null;
    const followers = new Map(data.followers.map((p) => [lc(p[0]), p] as const));
    const following = new Map(data.following.map((p) => [lc(p[0]), p] as const));
    const notBack: Row[] = data.following.filter((p) => !followers.has(lc(p[0]))).map((p) => ({ u: p[0], at: p[1], note: p[1] ? `You followed ${day(p[1])}` : "" }));
    const fans: Row[] = data.followers.filter((p) => !following.has(lc(p[0]))).map((p) => ({ u: p[0], at: p[1], note: p[1] ? `Followed you ${day(p[1])}` : "" }));
    const pending: Row[] = data.pending.map((p) => ({ u: p[0], at: p[1], note: p[1] ? `Requested ${day(p[1])}` : "" }));
    let unfollowed: Row[] = [];
    let gained = 0;
    if (older) {
      const now = new Set(followers.keys());
      const back = new Map(data.following.map((p) => [lc(p[0]), p[0]] as const));
      // usernames as they were saved; the case may differ, so show today's spelling when there is one
      unfollowed = [...older.followers].filter((u) => !now.has(u)).map((u) => ({ u: back.get(u) ?? u, at: 0, note: following.has(u) ? "You still follow them" : "" }));
      gained = [...now].filter((u) => !older.followers.has(u)).length;
    }
    const mutual = data.following.filter((p) => followers.has(lc(p[0]))).length;
    return { notBack, fans, pending, unfollowed, gained, mutual };
  }, [data, older]);

  const rows = useMemo(() => {
    if (!lists) return [] as Row[];
    let list = lists[tab];
    if (tab === "notBack") list = list.filter((r) => showHidden === hiddenSet.has(lc(r.u)));
    const q = lc(query.trim().replace(/^@/, ""));
    if (q) list = list.filter((r) => lc(r.u).includes(q));
    return sort === "name" ? [...list].sort((a, b) => a.u.localeCompare(b.u)) : [...list].sort((a, b) => b.at - a.at);
  }, [lists, tab, query, sort, showHidden, hiddenSet]);

  const hiddenCount = lists ? lists.notBack.filter((r) => hiddenSet.has(lc(r.u))).length : 0;

  const toggleHidden = (u: string) =>
    setHidden((list) => (list.some((x) => lc(x) === lc(u)) ? list.filter((x) => lc(x) !== lc(u)) : [...list, u]));

  const copy = async () => {
    try {
      await stella.clipboard.writeText(rows.map((r) => r.u).join("\n"));
      setNote(`Copied ${plural(rows.length, "username", "usernames")}.`);
    } catch (e) {
      setError(errText(e));
    }
  };

  const saveCsv = async () => {
    const title = { notBack: "dont-follow-back", fans: "you-dont-follow-back", unfollowed: "unfollowed-you", pending: "requests-sent" }[tab];
    const csv = ["username,profile,date", ...rows.map((r) => `${r.u},https://www.instagram.com/${r.u}/,${r.at ? new Date(r.at).toISOString().slice(0, 10) : ""}`)].join("\n");
    try {
      const where = await stella.saveFile(`instagram-${title}.csv`, csv, { type: "text/csv" });
      if (where) setNote(`Saved ${where}`);
    } catch (e) {
      setError(errText(e));
    }
  };

  // ───────── first screen ─────────
  if (!data || !lists) {
    return (
      <Column height={vp.height} align="center" justify="center" padding={24}>
        <Column gap={22} maxWidth={540} width="full">
          <Column gap={8}>
            <Text variant="title">See who doesn’t follow you back</Text>
            <Text color="muted">Open the data download Instagram gives you. It lists who doesn’t follow you back, who you don’t follow back, and who unfollowed you since your last download.</Text>
          </Column>
          <Row gap={8} wrap>
            <Button variant="primary" size="large" icon="file-archive" onPress={() => open("file")} disabled={!!busy}>
              {busy ? "Reading…" : "Open the ZIP"}
            </Button>
            <Button size="large" icon="folder-open" onPress={() => open("folder")} disabled={!!busy}>
              Open a folder
            </Button>
          </Row>
          {busy ? <Text color="muted">{busy}</Text> : null}
          {error ? <Text color="danger">{error}</Text> : null}
          <Disclosure title="How to get your Instagram download" defaultOpen>
            <Column gap={8} padding={[8, 0, 0, 0]}>
              {STEPS.map((s, i) => (
                <Row key={i} gap={10} align="start">
                  <Text color="muted" mono>{`${i + 1}.`}</Text>
                  <Text grow>{s}</Text>
                </Row>
              ))}
            </Column>
          </Disclosure>
          <Row gap={10} align="center">
            <Icon name="shield-check" size={16} color="muted" />
            <Text color="muted">It reads the download on this computer. No Instagram login, nothing uploaded.</Text>
          </Row>
        </Column>
      </Column>
    );
  }

  // ───────── results ─────────
  const tabs: Array<{ value: Tab; label: string }> = [
    { value: "notBack", label: `Don’t follow back ${count(lists.notBack.length - hiddenCount)}` },
    { value: "fans", label: `You don’t follow ${count(lists.fans.length)}` },
    ...(older ? [{ value: "unfollowed" as Tab, label: `Unfollowed you ${count(lists.unfollowed.length)}` }] : []),
    ...(lists.pending.length ? [{ value: "pending" as Tab, label: `Requests ${count(lists.pending.length)}` }] : []),
  ];
  const stat = (label: string, value: number, accent?: boolean) => (
    <Column key={label} grow padding={[8, 12]} radius="md" border background="surface" gap={0}>
      <Text color="muted" size="sm">{label}</Text>
      <Text variant="heading" color={accent ? "accent" : "text"}>{count(value)}</Text>
    </Column>
  );
  const empty = {
    notBack: showHidden ? "You haven’t hidden anyone." : "Everyone you follow follows you back.",
    fans: "You follow everyone who follows you.",
    unfollowed: "Nobody unfollowed you between these two downloads.",
    pending: "No follow requests waiting.",
  }[tab];
  const blurb = {
    notBack: "You follow them; they don’t follow you. Deactivated accounts and accounts that blocked you show here too.",
    fans: "They follow you; you don’t follow them.",
    unfollowed: older ? `Followed you on ${day(older.at)}, not on ${day(data.exportedAt)}. Some may have deactivated or changed their username.` : "",
    pending: "Private accounts you asked to follow that haven’t said yes.",
  }[tab];

  return (
    <Column height={vp.height}>
      <Column padding={[pad - 6, pad, 8, pad]} gap={12}>
        <Row gap={12} align="center" wrap>
          <Column grow gap={2}>
            <Text variant="heading" lines={1}>{data.account ? `@${data.account}` : "Your Instagram"}</Text>
            <Text color="muted" size="sm" lines={1}>
              {`Download from ${day(data.exportedAt)}`}
              {older ? ` · compared with ${day(older.at)}${lists.gained ? `, ${plural(lists.gained, "new follower", "new followers")} since` : ""}` : ""}
            </Text>
          </Column>
          <Button size="small" icon="git-compare" onPress={compare} disabled={!!busy} tooltip="Open an older download to see who unfollowed you in between. A newer one opened later does this on its own.">
            {older ? "Compare another" : "Compare with an older one"}
          </Button>
          <Button size="small" variant="ghost" icon="folder-open" onPress={() => open("file")} disabled={!!busy}>
            Open another
          </Button>
        </Row>
        <Row gap={10}>
          {stat("Followers", data.followers.length)}
          {stat("Following", data.following.length)}
          {stat("Don’t follow back", lists.notBack.length - hiddenCount, true)}
          {wide ? stat("Mutual", lists.mutual) : null}
        </Row>
        <Segmented value={tab} options={tabs} onChange={(v) => { setTab(v as Tab); setShowHidden(false); }} />
        <Text color="muted" size="sm">{blurb}</Text>
        <Row gap={8} align="center" wrap>
          <TextField value={query} onChange={setQuery} placeholder="Search usernames" grow />
          <Segmented value={sort} options={[{ value: "recent", label: "Newest" }, { value: "name", label: "A–Z" }]} onChange={setSort} />
        </Row>
        {busy ? <Text color="muted">{busy}</Text> : null}
        {error ? <Text color="danger">{error}</Text> : null}
      </Column>
      {rows.length ? (
          <List
            items={rows}
            itemKey={(r) => r.u}
            estimatedItemHeight={52}
            dividers
            grow
            renderItem={(r) => (
              <Row gap={12} align="center" padding={[8, pad - 6]}>
                <Pressable grow onPress={() => stella.openUrl(`https://www.instagram.com/${r.u}/`)} hoverBackground="subtle" radius="sm" padding={[4, 6]} cursor="pointer" label={`Open @${r.u} on Instagram`}>
                  <Column gap={1}>
                    <Text weight={600} lines={1}>{`@${r.u}`}</Text>
                    {r.note ? <Text color="muted" size="sm" lines={1}>{r.note}</Text> : null}
                  </Column>
                </Pressable>
                {tab === "notBack" ? (
                  <Button size="small" variant="ghost" icon={showHidden ? "eye" : "eye-off"} tooltip={showHidden ? "Show in the list again" : "Hide (a brand or celebrity you don’t expect back)"} onPress={() => toggleHidden(r.u)}>
                    {showHidden ? "Unhide" : "Hide"}
                  </Button>
                ) : null}
                <Button size="small" variant="ghost" icon="external-link" label="" tooltip="Open on Instagram" onPress={() => stella.openUrl(`https://www.instagram.com/${r.u}/`)} />
              </Row>
            )}
          />
      ) : (
        <Column grow padding={[24, pad]} align="center">
          <Text color="muted">{query ? "No usernames match." : empty}</Text>
        </Column>
      )}
      <Row padding={[10, pad, pad, pad]} gap={8} align="center" wrap>
        <Button size="small" icon="copy" onPress={copy} disabled={!rows.length}>Copy list</Button>
        <Button size="small" icon="download" onPress={saveCsv} disabled={!rows.length}>Save as CSV</Button>
        {tab === "notBack" && (hiddenCount || showHidden) ? (
          <Button size="small" variant="ghost" icon={showHidden ? "arrow-left" : "eye-off"} onPress={() => setShowHidden(!showHidden)}>
            {showHidden ? "Back to the list" : `Hidden ${count(hiddenCount)}`}
          </Button>
        ) : null}
        <Text color="muted" size="sm" grow align="end" lines={1}>{note}</Text>
      </Row>
    </Column>
  );
}