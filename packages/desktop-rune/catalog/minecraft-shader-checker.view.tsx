import { Button, Checkbox, Column, Disclosure, Divider, Icon, Row, Scroll, Select, Text, stella, useEffect, useState, useStorage, useViewport } from "@stella/view";

// Minecraft Shader Checker: finds Minecraft and the launchers' instances through the helper beside it,
// checks the loader, Iris, Sodium and OptiFine against Modrinth, lists the shader packs, and fixes what
// keeps the Shader Packs button away, after a backup of the mods folder, with Undo.

type Instance = { id: string; launcher: string; name: string; gameDir: string; gameShown: string; mc: string; loader: string; loaderVersion: string };
type Finding = { id: string; level: "problem" | "ok" | "info"; title: string; now?: string; why: string; fix?: string; help?: string; fixable: boolean };
type Check = {
  instance: Instance;
  findings: Finding[];
  mods: { total: number; known: { file: string; name: string; version: string; mc: string[]; modrinth: boolean }[] };
  packs: { name: string; ok: boolean; note: string; kind: "zip" | "folder" }[];
  target: { iris: string; sodium: string } | null;
  offline: string;
  running: boolean;
  undo: boolean;
};

const errText = (e: unknown) => (e as Error)?.message ?? String(e);
const LOADER: Record<string, string> = { fabric: "Fabric", quilt: "Quilt", neoforge: "NeoForge", forge: "Forge", optifine: "OptiFine" };

async function call<T>(path: string, body?: unknown): Promise<T> {
  const base = await stella.helper();
  const res = await stella.fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const data = await res.json<T & { error?: string }>();
  if ((data as { error?: string })?.error) throw new Error((data as { error?: string }).error);
  return data;
}

export default function MinecraftShaderChecker() {
  const vp = useViewport();
  const pad = vp.width >= 760 ? 28 : 16;
  const [list, setList] = useState<Instance[] | null>(null);
  const [extra, setExtra] = useStorage<string[]>("folders", []);
  const [chosen, setChosen] = useStorage<string>("instance", "");
  const [res, setRes] = useState<Check | null>(null);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  const check = async (id: string) => {
    setError("");
    setBusy("Checking…");
    try {
      const r = await call<Check>("/check", { id, extra });
      setRes(r);
      setPicked(Object.fromEntries(r.findings.filter((f) => f.fixable).map((f) => [f.id, true])));
    } catch (e) {
      setError(errText(e));
      setRes(null);
    }
    setBusy("");
  };

  const load = async (folders = extra, prefer = chosen) => {
    setError("");
    try {
      const r = await call<{ instances: Instance[] }>("/instances", { extra: folders });
      setList(r.instances);
      // the one picked last time, else the first with a mod loader
      const pick = r.instances.find((i) => i.id === prefer) ?? r.instances.find((i) => i.loader && i.loader !== "optifine") ?? r.instances[0];
      if (pick) { setChosen(pick.id); await check(pick.id); }
    } catch (e) {
      setError(errText(e));
      setList([]);
    }
  };
  useEffect(() => { void load(); }, []);

  const addFolder = async () => {
    try {
      const f = await stella.pickFolder();
      if (!f?.path) return;
      const next = [...extra.filter((p) => p !== f.path), f.path];
      setExtra(next);
      await load(next, `folder:${f.path}`);
    } catch (e) {
      setError(errText(e));
    }
  };

  const problems = (res?.findings ?? []).filter((f) => f.level === "problem");
  const fixable = problems.filter((f) => f.fixable);
  const ids = fixable.filter((f) => picked[f.id]).map((f) => f.id);

  const apply = async () => {
    if (!res || !ids.length) return;
    setBusy("Backing up the mods folder and fixing…");
    setError("");
    setNote("");
    try {
      const r = await call<{ done: string[]; backup: string }>("/fix", { id: res.instance.id, ids });
      setNote(`Done. The old mods are kept in ${r.backup}.`);
      await load(extra, res.instance.id);
    } catch (e) {
      setError(errText(e));
    }
    setBusy("");
  };

  const undo = async () => {
    if (!res) return;
    setBusy("Putting the mods back…");
    setError("");
    try {
      await call("/undo", { id: res.instance.id });
      setNote("Undone. The mods folder is back as it was.");
      await load(extra, res.instance.id);
    } catch (e) {
      setError(errText(e));
    }
    setBusy("");
  };

  if (!list) return <Column height={vp.height} align="center" justify="center"><Text color="muted">{error || "Looking for Minecraft…"}</Text></Column>;

  if (!list.length) {
    return (
      <Column height={vp.height} align="center" justify="center" padding={24}>
        <Column gap={16} maxWidth={540} width="full">
          <Text variant="title">No Minecraft found here</Text>
          <Text color="muted">It looks in the Minecraft Launcher’s folder and in Prism Launcher, MultiMC, CurseForge, the Modrinth App and ATLauncher. Play once so the folder exists, or pick the folder that holds your mods folder.</Text>
          {error ? <Text color="danger">{error}</Text> : null}
          <Row gap={8} wrap>
            <Button variant="primary" icon="folder-open" onPress={addFolder}>Pick a folder</Button>
            <Button icon="refresh-cw" onPress={() => load()}>Check again</Button>
          </Row>
        </Column>
      </Column>
    );
  }

  const inst = res?.instance;
  const options = list.map((i) => ({ value: i.id, label: `${i.name} · ${i.launcher}` }));
  const headline = !res ? "" : problems.length ? `${problems.length} ${problems.length === 1 ? "thing keeps" : "things keep"} shaders from working` : "Shaders should work here";

  return (
    <Column height={vp.height} gap={0}>
      <Column padding={[pad - 6, pad, 10, pad]} gap={10} maxWidth={880}>
        <Row gap={8} align="center" wrap>
          <Select value={inst?.id ?? chosen} options={options} onChange={(v) => { setChosen(v); setNote(""); void check(v); }} width={vp.width >= 560 ? 360 : "full"} />
          <Button size="small" variant="ghost" icon="folder-plus" onPress={addFolder}>Other folder</Button>
          <Button size="small" variant="ghost" icon="refresh-cw" onPress={() => load(extra, inst?.id)} disabled={!!busy}>Check again</Button>
        </Row>
        {res ? (
          <Column gap={2}>
            <Text variant="heading">{headline}</Text>
            <Text color="muted" size="sm" lines={1}>{`${inst!.mc ? `Minecraft ${inst!.mc}` : "Minecraft"} · ${inst!.loader ? `${LOADER[inst!.loader] ?? inst!.loader} ${inst!.loaderVersion}`.trim() : "no mod loader"} · ${inst!.gameShown}`}</Text>
          </Column>
        ) : null}
      </Column>
      <Scroll grow>
        <Column padding={[4, pad, pad, pad]} gap={12} maxWidth={880}>
          {res?.running && fixable.length ? (
            <Row gap={10} align="start" padding={[10, 12]} radius="md" background="subtle">
              <Icon name="info" size={16} color="warning" />
              <Text grow>Close Minecraft before fixing. While it runs, its mods can’t be changed.</Text>
            </Row>
          ) : null}
          {res?.offline ? (
            <Row gap={10} align="start" padding={[10, 12]} radius="md" background="subtle">
              <Icon name="wifi-off" size={16} color="warning" />
              <Text grow>{`Couldn’t reach Modrinth, so versions are checked from the jars alone. ${res.offline}`}</Text>
            </Row>
          ) : null}
          {problems.map((f) => (
            <Row key={f.id} gap={12} align="start" padding={[12, 14]} radius="md" border background="surface">
              {f.fixable ? <Checkbox checked={!!picked[f.id]} onChange={(v) => setPicked((p) => ({ ...p, [f.id]: v }))} /> : <Icon name="circle-alert" size={18} color="warning" />}
              <Column grow gap={2}>
                <Text weight={600}>{f.title}</Text>
                {f.now ? <Text color="muted" size="sm">{f.now}</Text> : null}
                <Text size="sm">{f.why}</Text>
                {f.fix ? <Text size="sm" color="accent">{f.fix}</Text> : null}
                {f.help ? <Text size="sm" color="muted">{f.help}</Text> : null}
              </Column>
            </Row>
          ))}
          {error ? <Text color="danger">{error}</Text> : null}
          {res ? (
            <Column gap={8} padding={[12, 14]} radius="md" border background="surface">
              <Row gap={8} align="center">
                <Text weight={600} grow>{`Shader packs (${res.packs.length})`}</Text>
                <Button size="small" variant="ghost" icon="folder-open" onPress={() => call("/reveal", { id: res.instance.id, folder: "shaderpacks" }).catch((e) => setError(errText(e)))}>Open folder</Button>
              </Row>
              {res.packs.length ? res.packs.map((p) => (
                <Row key={p.name} gap={10} align="start">
                  <Icon name={p.ok ? "check" : "x"} size={14} color={p.ok ? "success" : "danger"} />
                  <Column grow gap={0}>
                    <Text lines={1}>{p.name}</Text>
                    {p.note ? <Text color="muted" size="sm">{p.note}</Text> : null}
                  </Column>
                </Row>
              )) : <Text color="muted" size="sm">None yet. Download a pack (a .zip) and put it in the shaderpacks folder, as it is: don’t unzip it.</Text>}
            </Column>
          ) : null}
          {res?.findings.some((f) => f.level !== "problem") ? (
            <Disclosure title={`Looks right (${res.findings.filter((f) => f.level !== "problem").length})`}>
              <Column gap={6} padding={[6, 0, 0, 0]}>
                {res.findings.filter((f) => f.level !== "problem").map((f) => (
                  <Row key={f.id} gap={10} align="start">
                    <Icon name={f.level === "ok" ? "check" : "info"} size={14} color={f.level === "ok" ? "success" : "muted"} />
                    <Column grow gap={0}>
                      <Text>{f.title}</Text>
                      {f.why ? <Text color="muted" size="sm">{f.why}</Text> : null}
                    </Column>
                    <Text color="muted" size="sm">{f.now}</Text>
                  </Row>
                ))}
              </Column>
            </Disclosure>
          ) : null}
          {res ? (
            <Disclosure title={`Mods folder (${res.mods.total} mods)`}>
              <Column gap={6} padding={[6, 0, 0, 0]}>
                {res.mods.known.length ? res.mods.known.map((m) => (
                  <Row key={m.file} gap={10} align="baseline" wrap>
                    <Text grow lines={1}>{m.file}</Text>
                    <Text color="muted" size="sm">{m.mc.length ? `for ${m.mc.join(", ")}` : ""}</Text>
                  </Row>
                )) : <Text color="muted" size="sm">No Iris, Sodium or OptiFine in it.</Text>}
                <Button size="small" variant="ghost" icon="folder-open" onPress={() => call("/reveal", { id: res.instance.id, folder: "mods" }).catch((e) => setError(errText(e)))}>Open the mods folder</Button>
              </Column>
            </Disclosure>
          ) : null}
          <Disclosure title="Still no Shader Packs button?">
            <Column gap={6} padding={[6, 0, 0, 0]}>
              <Text color="muted">It’s in Options › Video Settings › Shader Packs once Iris loads (press O in game too). If the game crashes on start, another mod may clash with Iris: try with only Fabric API, Sodium and Iris in the mods folder. A shader pack needs a graphics card that supports OpenGL 4.</Text>
            </Column>
          </Disclosure>
        </Column>
      </Scroll>
      {res && (fixable.length || res.undo || busy || note) ? <Divider /> : null}
      {res && (fixable.length || res.undo || busy || note) ? (
        <Column padding={[12, pad, pad - 4, pad]} gap={0} maxWidth={880}>
          <Row gap={8} align="center" wrap>
            {fixable.length ? (
              <Button variant="primary" icon="wrench" onPress={apply} disabled={!!busy || !ids.length || res.running}>{`Fix ${ids.length}`}</Button>
            ) : null}
            {res.undo ? <Button icon="undo-2" onPress={undo} disabled={!!busy || res.running}>Undo the last fix</Button> : null}
            <Text color="muted" size="sm" grow>{busy || note || (fixable.length ? "Backs up the mods folder first. Jars come from Modrinth, checksum checked." : "")}</Text>
          </Row>
        </Column>
      ) : null}
    </Column>
  );
}