import { Button, Checkbox, Column, Disclosure, Divider, Icon, Row, Scroll, Text, stella, useEffect, useState, useViewport } from "@stella/view";

// qBittorrent Speed Fixer: reads qBittorrent's settings through the helper beside it, shows what
// slows downloads or stalls torrents, and fixes the ones picked: live through qBittorrent's Web UI
// when it's on, otherwise in the settings file while qBittorrent is closed, with a backup and Undo.

type Finding = { id: string; title: string; now: string; why: string; fix?: string; ok?: boolean };
type Scan = { shown?: string;
  found: string[];
  path: string | null;
  running?: boolean;
  web?: { open: boolean; base: string; speed: { dl_info_speed?: number; up_info_speed?: number; connection_status?: string } | null } | null;
  findings?: Finding[];
  backups?: string[];
};

const errText = (e: unknown) => (e as Error)?.message ?? String(e);
const rate = (b?: number) => (b === undefined ? "" : b > 1048576 ? `${(b / 1048576).toFixed(1)} MB/s` : `${Math.round(b / 1024)} KB/s`);

async function call<T>(path: string, body?: unknown): Promise<T> {
  const base = await stella.helper();
  const res = await stella.fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const data = await res.json<T & { error?: string }>();
  if (data.error) throw new Error(data.error);
  return data;
}

export default function QBittorrentSpeedFixer() {
  const vp = useViewport();
  const pad = vp.width >= 760 ? 28 : 16;
  const [scan, setScan] = useState<Scan | null>(null);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  const refresh = async (path?: string) => {
    setError("");
    try {
      const s = await call<Scan>("/scan", path ? { path } : {});
      setScan(s);
      const next: Record<string, boolean> = {};
      for (const f of s.findings ?? []) if (f.fix) next[f.id] = f.id !== "iface";
      setPicked(next);
    } catch (e) {
      setError(errText(e));
    }
  };
  useEffect(() => { void refresh(); }, []);

  const live = !!scan?.running && !!scan?.web?.open;
  const problems = (scan?.findings ?? []).filter((f) => f.fix);
  const fine = (scan?.findings ?? []).filter((f) => f.ok);
  const chosen = problems.filter((f) => picked[f.id]).map((f) => f.id);

  const apply = async () => {
    if (!scan?.path || !chosen.length) return;
    setBusy("Fixing…");
    setError("");
    setNote("");
    try {
      const r = await call<{ fixed: string[]; backup: string | null }>("/fix", { path: scan.path, ids: chosen, how: live ? "live" : "file" });
      setNote(r.backup ? `Fixed ${r.fixed.length}. The old settings are kept as ${r.backup}. Start qBittorrent again.` : `Fixed ${r.fixed.length} in the running qBittorrent.`);
      await refresh(scan.path);
    } catch (e) {
      setError(errText(e));
    }
    setBusy("");
  };

  const undo = async () => {
    if (!scan?.path) return;
    setBusy("Putting the old settings back…");
    setError("");
    try {
      const r = await call<{ restored: string }>("/undo", { path: scan.path });
      setNote(`Put back ${r.restored}.`);
      await refresh(scan.path);
    } catch (e) {
      setError(errText(e));
    }
    setBusy("");
  };

  if (!scan) return <Column height={vp.height} align="center" justify="center"><Text color="muted">{error || "Looking for qBittorrent…"}</Text></Column>;

  if (!scan.path) {
    return (
      <Column height={vp.height} align="center" justify="center" padding={24}>
        <Column gap={16} maxWidth={520} width="full">
          <Text variant="title">qBittorrent isn’t set up here yet</Text>
          <Text color="muted">qBittorrent keeps its settings in a file it writes the first time it runs. Open qBittorrent once, close it, then check again.</Text>
          {error ? <Text color="danger">{error}</Text> : null}
          <Row gap={8}>
            <Button variant="primary" icon="refresh-cw" onPress={() => refresh()}>Check again</Button>
            <Button icon="external-link" onPress={() => stella.openUrl("https://www.qbittorrent.org/download")}>Get qBittorrent</Button>
          </Row>
        </Column>
      </Column>
    );
  }

  const status = scan.running
    ? live
      ? `Running · ↓ ${rate(scan.web?.speed?.dl_info_speed)} ↑ ${rate(scan.web?.speed?.up_info_speed)}${scan.web?.speed?.connection_status === "firewalled" ? " · firewalled" : ""}`
      : "Running"
    : "Closed";

  return (
    <Column height={vp.height} gap={0}>
      <Column padding={[pad - 6, pad, 10, pad]} gap={0} maxWidth={860}>
        <Row gap={12} align="center" wrap>
          <Column grow gap={0}>
            <Text variant="heading">{problems.length ? `${problems.length} ${problems.length === 1 ? "thing slows" : "things slow"} qBittorrent down` : "Nothing in the settings slows it down"}</Text>
            <Text color="muted" size="sm" lines={1}>{`${status} · ${scan.shown ?? scan.path}`}</Text>
          </Column>
          <Button size="small" variant="ghost" icon="refresh-cw" onPress={() => refresh(scan.path!)} disabled={!!busy}>Check again</Button>
        </Row>
      </Column>
      <Scroll grow>
      <Column padding={[4, pad, pad, pad]} gap={14} maxWidth={860}>
        {scan.running && !live && problems.length ? (
          <Row gap={10} align="start" padding={[10, 12]} radius="md" background="subtle">
            <Icon name="info" size={16} color="warning" />
            <Text grow>Close qBittorrent before fixing. It saves its settings when it quits, which would undo the fix. (With its Web UI on and “Bypass authentication for clients on localhost”, fixes apply while it runs.)</Text>
          </Row>
        ) : null}
        {problems.map((f) => (
          <Row key={f.id} gap={12} align="start" padding={[12, 14]} radius="md" border background="surface">
            <Checkbox checked={!!picked[f.id]} onChange={(v) => setPicked((p) => ({ ...p, [f.id]: v }))} />
            <Column grow gap={2}>
              <Row gap={8} align="baseline" wrap>
                <Text weight={600} grow>{f.title}</Text>
                <Text color="muted">{f.now}</Text>
              </Row>
              <Text color="muted" size="sm">{f.why}</Text>
              <Text size="sm" color="accent">{f.fix}</Text>
            </Column>
          </Row>
        ))}
        {error ? <Text color="danger">{error}</Text> : null}
        {fine.length ? (
          <Disclosure title={`Looks right (${fine.length})`}>
            <Column gap={6} padding={[6, 0, 0, 0]}>
              {fine.map((f) => (
                <Row key={f.id} gap={10} align="center">
                  <Icon name="check" size={14} color="success" />
                  <Text grow>{f.title}</Text>
                  <Text color="muted">{f.now}</Text>
                </Row>
              ))}
            </Column>
          </Disclosure>
        ) : null}
        <Disclosure title="Still slow after fixing?">
          <Column gap={6} padding={[6, 0, 0, 0]}>
            <Text color="muted">A torrent with few or no seeds stays slow whatever the settings: check the Seeds column. Your internet plan’s speed is the ceiling. A VPN without port forwarding finds fewer peers. And a torrent stuck at “Stalled” often just has nobody sharing it right now.</Text>
          </Column>
        </Disclosure>
        {scan.found.length > 1 ? <Text color="muted" size="sm">{`Also found: ${scan.found.filter((p) => p !== scan.path).join(", ")}`}</Text> : null}
      </Column>
      </Scroll>
      <Divider />
      <Column padding={[12, pad, pad - 4, pad]} gap={0} maxWidth={860}>
          <Row gap={8} align="center" wrap>
            {problems.length ? (
              <Button variant="primary" icon="wrench" onPress={apply} disabled={!!busy || !chosen.length || (scan.running && !live)}>
                {live ? `Fix ${chosen.length} now` : `Fix ${chosen.length}`}
              </Button>
            ) : null}
            {scan.backups?.length ? <Button icon="undo-2" onPress={undo} disabled={!!busy || scan.running}>Undo the last fix</Button> : null}
            <Text color="muted" size="sm" grow>{busy || note}</Text>
          </Row>
      </Column>
    </Column>
  );
}