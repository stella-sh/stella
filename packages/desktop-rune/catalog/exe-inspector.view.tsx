import { Button, Column, Disclosure, Divider, Icon, Progress, Row, Scroll, Segmented, Table, Text, stella, useInterval, useState, useStorage, useViewport } from "@stella/view";

// EXE Inspector: picks an EXE, DLL or MSI and, through the helper beside it, shows what it is without
// running it: the signature and whether the file still matches it, what it was built or packed with,
// the installer type (with Extract where a safe extractor exists), notable imports and strings, and
// its hashes with a VirusTotal lookup link.

type Sig = { signer: string; org: string; issuer: string; root: string; validFrom: string; validTo: string; signedAt: number | null; digest: string; fileMatches: boolean | null; keyMatches: boolean | null; certs: { subject: string; issuer: string; validTo: string }[]; nested: number; error?: string };
type Tag = { kind: "runtime" | "packer" | "installer"; name: string; note: string };
type Result = {
  path: string; name: string; shownPath: string; size: number; kind: "exe" | "dll" | "msi"; truncated: boolean;
  pe: null | { machine: string; is64: boolean; dll: boolean; subsystem: string; built: number; linker: string; aslr: boolean; dep: boolean; cfg: boolean; sections: { name: string; size: number; vsize: number; entropy: number; exec: boolean; write: boolean }[]; imports: { dll: string; count: number; funcs: string[] }[]; exportName: string; exports: string[]; exportCount: number; version: Record<string, string>; admin: string; overlay: number; pdb: string; dotnet: string };
  msi: Record<string, string>;
  signature: Sig | null;
  os: { status: string; message: string } | null;
  tags: Tag[];
  notable: { what: string; level: "watch" | "info"; funcs: string[] }[];
  strings: Record<"urls" | "ips" | "registry" | "commands" | "paths" | "emails", string[]>;
  hashes: { sha256: string; sha1: string; md5: string };
  extract: { tool: string; available: boolean; note: string } | null;
};
type Job = { out: string; outShown: string; percent: number | null; files: number; current: string; finished: boolean; error: string };

const errText = (e: unknown) => (e as Error)?.message ?? String(e);
const bytes = (b: number) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} B`);
const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
const STRINGS: { key: keyof Result["strings"]; label: string }[] = [
  { key: "urls", label: "Links" }, { key: "ips", label: "IP addresses" }, { key: "commands", label: "Commands" }, { key: "registry", label: "Registry" }, { key: "paths", label: "Paths" }, { key: "emails", label: "Emails" },
];

async function call<T>(path: string, body?: unknown): Promise<T> {
  const base = await stella.helper();
  const res = await stella.fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const data = await res.json<T & { error?: string }>();
  if ((data as { error?: string })?.error) throw new Error((data as { error?: string }).error);
  return data;
}

function Line(props: { icon: string; color?: string; title: string; detail?: string; children?: unknown }) {
  return (
    <Row gap={10} align="start">
      <Icon name={props.icon} size={16} color={props.color ?? "muted"} />
      <Column grow gap={1}>
        <Text weight={600}>{props.title}</Text>
        {props.detail ? <Text color="muted" size="sm">{props.detail}</Text> : null}
        {props.children as never}
      </Column>
    </Row>
  );
}

export default function ExeInspector() {
  const vp = useViewport();
  const wide = vp.width >= 760;
  const pad = wide ? 28 : 16;
  const [res, setRes] = useState<Result | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [tab, setTab] = useState<string>("urls");
  const [job, setJob] = useState<Job | null>(null);
  const [, setLast] = useStorage<string>("last", "");

  const open = async () => {
    setError("");
    setNote("");
    let path: string | undefined;
    try { path = (await stella.pickFile({ accept: [".exe", ".dll", ".msi", ".sys", ".scr", ".ocx", ".cpl", ".com"] }))?.path; } catch (e) { setError(errText(e)); return; }
    if (!path) return;
    setBusy("Reading it…");
    try {
      const r = await call<Result>("/inspect", { path });
      setRes(r);
      setJob(null);
      setLast(r.name);
      const first = STRINGS.find((s) => r.strings[s.key].length);
      setTab(first?.key ?? "urls");
    } catch (e) {
      setError(errText(e));
    }
    setBusy("");
  };

  const running = !!job && !job.finished;
  useInterval(async () => { try { setJob(await call<Job>("/progress")); } catch (e) { setError(errText(e)); } }, running ? 300 : null);

  const extract = async () => {
    if (!res) return;
    setError("");
    try { await call("/extract", { path: res.path }); setJob(await call<Job>("/progress")); } catch (e) { setError(errText(e)); }
  };

  if (!res) {
    return (
      <Column height={vp.height} align="center" justify="center" padding={24}>
        <Column gap={20} maxWidth={540} width="full">
          <Column gap={8}>
            <Text variant="title">What is this program?</Text>
            <Text color="muted">Pick an EXE, DLL or MSI to see who signed it, what it’s made with, what kind of installer it is and what’s inside. It’s only read, never run.</Text>
          </Column>
          <Row gap={8}>
            <Button variant="primary" size="large" icon="file-search" onPress={open} disabled={!!busy}>{busy ? "Reading…" : "Pick a file"}</Button>
          </Row>
          {busy ? <Text color="muted">{busy}</Text> : null}
          {error ? <Text color="danger">{error}</Text> : null}
          <Row gap={10} align="center">
            <Icon name="shield-check" size={16} color="muted" />
            <Text color="muted">Nothing is uploaded. The VirusTotal button only looks up its fingerprint.</Text>
          </Row>
        </Column>
      </Column>
    );
  }

  const s = res.signature;
  const pe = res.pe;
  const kindLabel = res.kind === "msi" ? "Windows Installer package" : pe ? `${pe.is64 ? "64-bit" : pe.machine.startsWith("ARM") ? pe.machine : "32-bit"} ${pe.dll ? "library (DLL)" : pe.subsystem.toLowerCase().includes("console") ? "console program" : pe.subsystem.includes("GUI") ? "Windows app" : pe.subsystem.toLowerCase()}` : "";
  const installer = res.tags.find((t) => t.kind === "installer");
  const runtimes = res.tags.filter((t) => t.kind === "runtime");
  const packers = res.tags.filter((t) => t.kind === "packer");
  const watch = res.notable.filter((n) => n.level === "watch");
  const info = res.notable.filter((n) => n.level === "info");
  const v = pe?.version ?? {};
  const product = v.ProductName || res.msi.Subject || "";
  const company = v.CompanyName || res.msi.Author || "";

  // the signature, in one line
  let sigIcon = "shield-alert", sigColor = "warning", sigTitle = "Not signed", sigDetail = "Nobody vouched for it with a code-signing certificate. Small open-source tools often aren’t signed; big companies’ programs almost always are.";
  if (s?.error) { sigIcon = "shield-x"; sigColor = "danger"; sigTitle = "The signature is damaged"; sigDetail = s.error; }
  else if (s) {
    const changed = s.fileMatches === false || s.keyMatches === false;
    sigIcon = changed ? "shield-x" : "shield-check";
    sigColor = changed ? "danger" : "success";
    sigTitle = changed ? `Signed by ${s.signer}, but it doesn’t match` : `Signed by ${s.signer}`;
    sigDetail = changed
      ? (s.fileMatches === false ? "The file was changed after it was signed. Don’t trust it: get it again from its maker." : "The signature wasn’t made by the certificate it carries.")
      : [s.fileMatches ? "The file is unchanged since it was signed" : res.kind === "msi" ? "Windows checks that the package is unchanged" : "", s.issuer ? `certificate from ${s.issuer}` : "", s.signedAt ? `signed ${day(s.signedAt)}` : ""].filter(Boolean).join(" · ");
  }
  const osLine = res.os ? (res.os.status === "Valid" ? "Windows trusts this signature." : `Windows says: ${res.os.status}${res.os.message ? `. ${res.os.message}` : ""}`) : s && !s.error ? "Whether Windows trusts the certificate chain is checked on Windows." : "";

  return (
    <Column height={vp.height} gap={0}>
      <Column padding={[pad - 6, pad, 10, pad]} gap={2} maxWidth={900}>
        <Row gap={12} align="center" wrap>
          <Column grow gap={1}>
            <Text variant="heading" lines={1}>{res.name}</Text>
            <Text color="muted" size="sm" lines={1}>{[kindLabel, bytes(res.size), product && company ? `${product} · ${company}` : product || company].filter(Boolean).join(" · ")}</Text>
          </Column>
          <Button size="small" variant="ghost" icon="file-search" onPress={open} disabled={!!busy || running}>Pick another</Button>
        </Row>
      </Column>
      <Scroll grow>
        <Column padding={[4, pad, pad, pad]} gap={12} maxWidth={900}>
          {error ? <Text color="danger">{error}</Text> : null}
          <Column gap={14} padding={[14, 16]} radius="md" border background="surface">
            <Line icon={sigIcon} color={sigColor} title={sigTitle} detail={sigDetail}>{osLine ? <Text color="muted" size="sm">{osLine}</Text> : null}</Line>
            {installer ? (
              <Line icon="package" color="accent" title={installer.name} detail={installer.note}>
                {res.extract && !res.extract.available ? <Text color="muted" size="sm">{res.extract.note}</Text> : null}
              </Line>
            ) : null}
            {runtimes.map((t) => <Line key={t.name} icon="code" title={`Made with ${t.name}`} detail={t.note} />)}
            {packers.map((t) => <Line key={t.name} icon="archive" color="warning" title={t.name === "Packed or encrypted data" ? t.name : `Packed with ${t.name}`} detail={t.note} />)}
            {pe?.admin === "requireAdministrator" ? <Line icon="shield" color="warning" title="Asks for administrator rights" detail="Windows shows a permission prompt when it starts. Installers do this; a small tool rarely needs to." /> : null}
            {watch.map((n) => <Line key={n.what} icon="eye" color="warning" title={n.what} detail={n.funcs.join(", ")} />)}
          </Column>

          {res.extract?.available || job ? (
            <Column gap={8} padding={[12, 14]} radius="md" border background="surface">
              {running && job ? (
                <Column gap={6}>
                  <Progress value={job.percent === null ? undefined : job.percent / 100} />
                  <Text size="sm" lines={1}>{job.current || `Unpacking… ${job.files ? `${job.files} files` : ""}`}</Text>
                </Column>
              ) : job?.finished ? (
                <Row gap={8} align="center" wrap>
                  <Icon name={job.error ? "triangle-alert" : "circle-check"} size={16} color={job.error ? "danger" : "success"} />
                  <Text grow>{job.error || `Unpacked ${job.files} files to ${job.outShown}`}</Text>
                  {!job.error ? <Button size="small" icon="folder-open" onPress={() => call("/reveal", { path: job.out }).catch((e) => setError(errText(e)))}>Show the files</Button> : null}
                </Row>
              ) : (
                <Row gap={8} align="center" wrap>
                  <Text grow color="muted" size="sm">{`Takes the files out into a new folder beside it, without running the installer. ${res.extract!.note}`}</Text>
                  <Button variant="primary" icon="package-open" onPress={extract}>Extract</Button>
                </Row>
              )}
            </Column>
          ) : null}

          <Column gap={10} padding={[12, 14]} radius="md" border background="surface">
            <Text weight={600}>Fingerprint</Text>
            <Text mono size="sm" selectable>{res.hashes.sha256}</Text>
            <Row gap={8} wrap>
              <Button size="small" variant="primary" icon="external-link" onPress={() => stella.openUrl(`https://www.virustotal.com/gui/file/${res.hashes.sha256}`)}>Look it up on VirusTotal</Button>
              <Button size="small" icon="copy" onPress={() => stella.clipboard.writeText(res.hashes.sha256).then(() => setNote("Copied the SHA-256.")).catch((e) => setError(errText(e)))}>Copy SHA-256</Button>
              <Text color="muted" size="sm" grow>{note}</Text>
            </Row>
            <Disclosure title="SHA-1 and MD5">
              <Column gap={4} padding={[6, 0, 0, 0]}>
                <Text mono size="sm" selectable>{`SHA-1  ${res.hashes.sha1}`}</Text>
                <Text mono size="sm" selectable>{`MD5    ${res.hashes.md5}`}</Text>
              </Column>
            </Disclosure>
          </Column>

          <Column gap={10} padding={[12, 14]} radius="md" border background="surface">
            <Text weight={600}>Strings worth a look</Text>
            {STRINGS.some((x) => res.strings[x.key].length) ? <Segmented value={tab} options={STRINGS.filter((x) => res.strings[x.key].length).map((x) => ({ value: x.key, label: `${x.label} ${res.strings[x.key].length}` }))} onChange={setTab} /> : null}
            {res.strings[tab as keyof Result["strings"]].length ? (
              <Column gap={4}>
                {res.strings[tab as keyof Result["strings"]].slice(0, 120).map((x, i) => <Text key={i} size="sm" mono selectable lines={2}>{x}</Text>)}
                {res.strings[tab as keyof Result["strings"]].length > 120 ? <Text color="muted" size="sm">{`And ${res.strings[tab as keyof Result["strings"]].length - 120} more.`}</Text> : null}
              </Column>
            ) : <Text color="muted" size="sm">None found.</Text>}
            {info.length ? (
              <Disclosure title={`What it can do, from the system functions it uses (${info.length})`}>
                <Column gap={6} padding={[6, 0, 0, 0]}>
                  <Text color="muted" size="sm">Ordinary programs use most of these. They matter together with the rest of this page.</Text>
                  {info.map((n) => (
                    <Column key={n.what} gap={0}>
                      <Text size="sm">{n.what}</Text>
                      <Text color="muted" size="sm" lines={2}>{n.funcs.join(", ")}</Text>
                    </Column>
                  ))}
                </Column>
              </Disclosure>
            ) : null}
          </Column>

          {Object.keys(v).length || Object.keys(res.msi).length ? (
            <Disclosure title="About it">
              <Column gap={4} padding={[6, 0, 0, 0]}>
                {Object.entries(Object.keys(v).length ? v : res.msi).map(([k, val]) => (
                  <Row key={k} gap={10} align="baseline">
                    <Text color="muted" size="sm" width={150}>{k.replace(/([a-z])([A-Z])/g, "$1 $2")}</Text>
                    <Text size="sm" grow selectable>{val}</Text>
                  </Row>
                ))}
              </Column>
            </Disclosure>
          ) : null}

          {s && !s.error ? (
            <Disclosure title="Signature details">
              <Column gap={6} padding={[6, 0, 0, 0]}>
                {s.certs.map((c, i) => <Text key={i} size="sm">{`${i === 0 ? "Signer" : "Issued by"}: ${c.subject}${i === 0 ? `, valid until ${day(Date.parse(c.validTo))}` : ""}`}</Text>)}
                {s.root ? <Text size="sm">{`Chain ends at ${s.root}`}</Text> : null}
                <Text color="muted" size="sm">{`Hash ${s.digest.toUpperCase()}${s.nested ? " · signed twice (SHA-1 and SHA-256)" : ""}`}</Text>
              </Column>
            </Disclosure>
          ) : null}

          {pe ? (
            <Disclosure title="Program file details">
              <Column gap={10} padding={[6, 0, 0, 0]}>
                {[
                  ["Machine", pe.machine],
                  ["Kind", pe.subsystem + (pe.dll ? ", DLL" : "")],
                  ["Built", pe.built ? day(pe.built) : "No date (common for Go, Rust and reproducible builds)"],
                  ["Linker", pe.linker],
                  ["Protections", [pe.aslr && "ASLR", pe.dep && "DEP", pe.cfg && "Control Flow Guard"].filter(Boolean).join(", ") || "None"],
                  ["Data after the program", pe.overlay ? bytes(pe.overlay) : "None"],
                  ...(pe.pdb ? [["Debug file path", pe.pdb]] : []),
                  ...(pe.exportCount ? [["Exports", `${pe.exportCount}${pe.exportName ? ` (${pe.exportName})` : ""}`]] : []),
                ].map(([k, val]) => (
                  <Row key={k} gap={10} align="baseline">
                    <Text color="muted" size="sm" width={150}>{k}</Text>
                    <Text size="sm" grow selectable>{val}</Text>
                  </Row>
                ))}
                <Table
                  columns={[{ key: "name", title: "Section" }, { key: "size", title: "Size", align: "end" }, { key: "entropy", title: "Entropy", align: "end" }, { key: "flags", title: "" }]}
                  rows={pe.sections.map((x) => ({ name: x.name || "(none)", size: bytes(x.size), entropy: x.entropy.toFixed(2), flags: [x.exec && "code", x.write && "writable"].filter(Boolean).join(", ") }))}
                />
                <Text weight={600} size="sm">{`Uses ${pe.imports.length} system libraries`}</Text>
                {pe.imports.map((im) => (
                  <Row key={im.dll} gap={10} align="baseline">
                    <Text size="sm" grow lines={1}>{im.dll}</Text>
                    <Text color="muted" size="sm">{im.count}</Text>
                  </Row>
                ))}
              </Column>
            </Disclosure>
          ) : null}
          {res.truncated ? <Text color="muted" size="sm">It’s very large, so only its first 256 MB were searched for strings.</Text> : null}
        </Column>
      </Scroll>
    </Column>
  );
}