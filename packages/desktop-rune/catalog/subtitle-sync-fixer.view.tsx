import { useState, useEffect, useMemo, useRef, memo, Column, Row, Text, Button, Pressable, Icon, List, TextField, Select, Segmented, Divider, Scroll, useViewport, stella } from "@stella/view";
import type { PickedFile } from "@stella/view";

// ---------- small helpers ----------
const breathe = () => new Promise<void>((r) => setTimeout(r, 0));
/** Yields once ~10 ms of work has gone by (views stop past 100 ms without waiting). */
const pacer = () => {
  let since = Date.now();
  return async (): Promise<void> => {
    if (Date.now() - since < 10) return;
    await breathe();
    since = Date.now();
  };
};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const SHOW_MAX = 3000;

// ---------- encodings ----------
// The file is edited as raw units (one char per byte, or per UTF-16 unit) and only ASCII timestamps change,
// so everything else, whatever its encoding or line endings, is written back byte for byte.
type Enc = "utf8" | "utf8bom" | "utf16le" | "utf16be" | "cp1252" | "cp1251";
const ENC_LABEL: Record<Enc, string> = {
  utf8: "UTF-8",
  utf8bom: "UTF-8",
  utf16le: "UTF-16",
  utf16be: "UTF-16",
  cp1252: "Western (Windows-1252)",
  cp1251: "Cyrillic (Windows-1251)",
};
const CP1252_HIGH = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";
const CP1251_HIGH =
  "ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—\u0098™љ›њќћџ\u00a0ЎўЈ¤Ґ¦§Ё©Є«¬\u00ad®Ї°±Ііґµ¶·ё№є»јЅѕїАБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюя";

async function looksUtf8(b: Uint8Array, start: number): Promise<boolean> {
  const pace = pacer();
  let i = start;
  while (i < b.length) {
    if ((i & 1023) === 0) await pace();
    const c = b[i];
    if (c < 0x80) {
      i++;
      continue;
    }
    const n = c >= 0xf0 && c <= 0xf4 ? 3 : c >= 0xe0 ? 2 : c >= 0xc2 && c < 0xe0 ? 1 : -1;
    if (n < 0 || c > 0xf4) return false;
    for (let k = 1; k <= n; k++) {
      if (i + k >= b.length) return true; // cut off at the end: still UTF-8
      if ((b[i + k] & 0xc0) !== 0x80) return false;
    }
    i += n + 1;
  }
  return true;
}
function guessSingleByte(b: Uint8Array): Enc {
  // Cyrillic text is nearly all high bytes; Western text has only the odd accented letter
  let high = 0;
  let letters = 0;
  const n = Math.min(b.length, 50_000);
  for (let i = 0; i < n; i++) {
    const c = b[i];
    if (c >= 0xc0) high++;
    else if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) letters++;
  }
  return high > 50 && high > letters ? "cp1251" : "cp1252";
}
async function detect(b: Uint8Array): Promise<{ enc: Enc; skip: number }> {
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return { enc: "utf8bom", skip: 3 };
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return { enc: "utf16le", skip: 2 };
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return { enc: "utf16be", skip: 2 };
  if (await looksUtf8(b, 0)) return { enc: "utf8", skip: 0 };
  return { enc: guessSingleByte(b), skip: 0 };
}
/** Bytes to raw units: one char per byte, or per UTF-16 code unit. */
async function toUnits(b: Uint8Array, enc: Enc, skip: number): Promise<string> {
  const pace = pacer();
  const parts: string[] = [];
  const CH = 1024;
  if (enc === "utf16le" || enc === "utf16be") {
    const le = enc === "utf16le";
    for (let i = skip; i + 1 < b.length; i += CH * 2) {
      await pace();
      const end = Math.min(b.length - 1, i + CH * 2);
      const codes: number[] = [];
      for (let j = i; j < end; j += 2) codes.push(le ? b[j] | (b[j + 1] << 8) : (b[j] << 8) | b[j + 1]);
      parts.push(String.fromCharCode.apply(null, codes));
    }
    return parts.join("");
  }
  for (let i = skip; i < b.length; i += CH) {
    await pace();
    const codes: number[] = [];
    const end = Math.min(b.length, i + CH);
    for (let j = i; j < end; j++) codes.push(b[j]);
    parts.push(String.fromCharCode.apply(null, codes));
  }
  return parts.join("");
}
/**
 * Raw units back to the file's bytes, as a data: URI for saveFile, with the original start (BOM) in front.
 * Built a little at a time straight to base64: one big byte array stalls the view.
 */
async function toDataUri(s: string, enc: Enc, head: number[]): Promise<string> {
  const pace = pacer();
  const wide = enc === "utf16le" || enc === "utf16be";
  const out: string[] = [];
  let pending = String.fromCharCode.apply(null, head);
  const STEP = 1024;
  for (let i = 0; i < s.length; i += STEP) {
    await pace();
    const part = s.slice(i, i + STEP);
    if (!wide) pending += part;
    else {
      const codes: number[] = [];
      for (let j = 0; j < part.length; j++) {
        const c = part.charCodeAt(j);
        if (enc === "utf16le") codes.push(c & 0xff, c >> 8);
        else codes.push(c >> 8, c & 0xff);
      }
      pending += String.fromCharCode.apply(null, codes);
    }
    const whole = pending.length - (pending.length % 3);
    if (whole >= 3072) {
      out.push(btoa(pending.slice(0, whole)));
      pending = pending.slice(whole);
    }
  }
  if (pending) out.push(btoa(pending));
  return "data:application/octet-stream;base64," + out.join("");
}
/** Raw units of a cue's text to readable text, for the preview only. */
function readable(units: string, enc: Enc): string {
  if (enc === "utf16le" || enc === "utf16be") return units;
  if (enc === "cp1252" || enc === "cp1251") {
    const table = enc === "cp1252" ? CP1252_HIGH : CP1251_HIGH;
    let out = "";
    for (let i = 0; i < units.length; i++) {
      const c = units.charCodeAt(i);
      out += c < 0x80 || (enc === "cp1252" && c >= 0xa0) ? units[i] : table[c - 0x80] ?? units[i];
    }
    return out;
  }
  let out = "";
  for (let i = 0; i < units.length; ) {
    const c = units.charCodeAt(i);
    if (c < 0x80) {
      out += units[i++];
      continue;
    }
    const n = c >= 0xf0 ? 3 : c >= 0xe0 ? 2 : 1;
    let cp = c & (n === 3 ? 0x07 : n === 2 ? 0x0f : 0x1f);
    for (let k = 1; k <= n; k++) cp = (cp << 6) | (units.charCodeAt(i + k) & 0x3f);
    out += String.fromCodePoint(cp);
    i += n + 1;
  }
  return out;
}

// ---------- times ----------
type Style = { hours: number; sep: string; frac: number };
const SRT_TIME = "(?:(\\d{1,2}):)?(\\d{1,2}):(\\d{1,2})([,.])(\\d{1,3})";
const TIMING = new RegExp(`^([^\\S\\r\\n]*)${SRT_TIME}([^\\S\\r\\n]*-->[^\\S\\r\\n]*)${SRT_TIME}`, "gm");
const ASS_LINE = /^((?:Dialogue|Comment):[^,\r\n]*,)(\d+):(\d{1,2}):(\d{1,2})\.(\d{1,3}),(\d+):(\d{1,2}):(\d{1,2})\.(\d{1,3})/gm;
const VTT_INLINE = /<((?:\d+:)?\d{2}:\d{2}\.\d{3})>/g;

function toMs(h: string | undefined, m: string, s: string, frac: string): number {
  return ((Number(h ?? 0) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Math.round((Number(frac) / Math.pow(10, frac.length)) * 1000);
}
const pad = (n: number, w: number) => {
  const s = String(n);
  return s.length >= w ? s : "0".repeat(w - s.length) + s;
};
function fmt(ms: number, st: Style): string {
  const total = Math.max(0, Math.round(ms));
  const scale = st.frac === 3 ? 1 : st.frac === 2 ? 10 : 100;
  let units = Math.round(total / scale);
  const per = 1000 / scale;
  const frac = units % per;
  units = (units - frac) / per;
  const s = units % 60;
  const m = Math.floor(units / 60) % 60;
  const h = Math.floor(units / 3600);
  const hm = st.hours > 0 || h > 0 ? pad(h, Math.max(st.hours, h > 0 ? 2 : 0)) + ":" : "";
  return `${hm}${pad(m, 2)}:${pad(s, 2)}${st.sep}${pad(frac, st.frac)}`;
}
/** What people type: "2.5", "-1.2", "1:23.4", "00:01:23,456". Null when it isn't a time. */
function parseUserTime(text: string): number | null {
  const t = text.trim().replace(",", ".");
  if (!t) return null;
  const neg = t.startsWith("-");
  const parts = (neg ? t.slice(1) : t).split(":");
  if (parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
  let sec = 0;
  for (const p of parts) sec = sec * 60 + Number(p);
  return (neg ? -1 : 1) * Math.round(sec * 1000);
}
const clock = (ms: number) => fmt(ms, { hours: 2, sep: ",", frac: 3 });
const human = (ms: number) => {
  const s = Math.abs(ms) / 1000;
  return `${s >= 10 ? s.toFixed(1).replace(/\.0$/, "") : s.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")} s`;
};

// ---------- the file ----------
type Kind = "srt" | "vtt" | "ass";
type Cue = { n: number; start: number; end: number; text: string };
type Loaded = { name: string; path?: string; kind: Kind; enc: Enc; crlf: boolean; cues: Cue[] };

async function parseCues(units: string, kind: Kind, enc: Enc): Promise<Cue[]> {
  const pace = pacer();
  const cues: Cue[] = [];
  if (kind === "ass") {
    const lines = units.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if ((i & 63) === 0) await pace();
      const m = /^Dialogue:[^,]*,(\d+):(\d{1,2}):(\d{1,2})\.(\d{1,3}),(\d+):(\d{1,2}):(\d{1,2})\.(\d{1,3}),(?:[^,]*,){6}(.*)$/.exec(lines[i].replace(/\r$/, ""));
      if (!m) continue;
      const text = readable(m[9], enc).replace(/\{[^}]*\}/g, "").replace(/\\[Nn]/g, " ").trim();
      cues.push({ n: cues.length + 1, start: toMs(m[1], m[2], m[3], m[4]), end: toMs(m[5], m[6], m[7], m[8]), text });
    }
    return cues;
  }
  const lines = units.split("\n");
  const one = new RegExp(`^\\s*${SRT_TIME}\\s*-->\\s*${SRT_TIME}`);
  for (let i = 0; i < lines.length; i++) {
    if ((i & 63) === 0) await pace();
    const m = one.exec(lines[i]);
    if (!m) continue;
    const text: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j].replace(/\r$/, "");
      if (!l.trim()) break;
      text.push(l);
      if (text.length > 6) break;
    }
    const plain = readable(text.join(" "), enc).replace(/<[^>]*>/g, "").replace(/\{\\[^}]*\}/g, "").trim();
    cues.push({ n: cues.length + 1, start: toMs(m[1], m[2], m[3], m[5]), end: toMs(m[6], m[7], m[8], m[10]), text: plain });
  }
  return cues;
}

/** Rewrites every timestamp t as a·t + b, touching nothing else; counts the times that would go below zero. */
async function rewrite(units: string, kind: Kind, a: number, b: number): Promise<{ out: string; clamped: number }> {
  const pace = pacer();
  let clamped = 0;
  const map = (ms: number) => {
    const v = a * ms + b;
    if (v < 0) clamped++;
    return Math.max(0, v);
  };
  const srtTime = (h: string | undefined, m: string, s: string, sep: string, frac: string) =>
    fmt(map(toMs(h, m, s, frac)), { hours: h === undefined ? 0 : h.length, sep, frac: 3 });
  // a chunk at a time, cut at line ends, so a long file never holds the view
  const pieces: string[] = [];
  const CH = 2048;
  for (let at = 0; at < units.length; ) {
    await pace();
    let end = Math.min(units.length, at + CH);
    if (end < units.length) {
      const nl = units.indexOf("\n", end);
      end = nl < 0 ? units.length : nl + 1;
    }
    let part = units.slice(at, end);
    if (kind === "ass") {
      part = part.replace(ASS_LINE, (_all, head: string, h1: string, m1: string, s1: string, f1: string, h2: string, m2: string, s2: string, f2: string) => {
        const st = { hours: 1, sep: ".", frac: 2 };
        return `${head}${fmt(map(toMs(h1, m1, s1, f1)), st)},${fmt(map(toMs(h2, m2, s2, f2)), st)}`;
      });
    } else {
      part = part.replace(TIMING, (_all, lead: string, h1, m1, s1, sep1, f1, arrow: string, h2, m2, s2, sep2, f2) =>
        lead + srtTime(h1, m1, s1, sep1, f1) + arrow + srtTime(h2, m2, s2, sep2, f2),
      );
      if (kind === "vtt") {
        part = part.replace(VTT_INLINE, (_all, t: string) => {
          const p = t.split(/[:.]/);
          const [h, m, s, f] = p.length === 4 ? p : [undefined, p[0], p[1], p[2]];
          return "<" + fmt(map(toMs(h, m, s, f)), { hours: h === undefined ? 0 : h.length, sep: ".", frac: 3 }) + ">";
        });
      }
    }
    pieces.push(part);
    at = end;
  }
  return { out: pieces.join(""), clamped };
}

// ---------- rows ----------
const CueRow = memo(function CueRow(props: { cue: Cue; start: number; end: number; moved: boolean }) {
  const { cue } = props;
  return (
    <Row gap={12} padding={[7, 8]} align="start">
      <Text size="sm" color="muted" mono width={44}>
        {cue.n}
      </Text>
      <Column grow gap={2}>
        <Row gap={8} align="center" wrap>
          <Text size="sm" mono weight={500}>
            {clock(props.start)} → {clock(props.end)}
          </Text>
          {props.moved ? (
            <Text size="xs" color="muted" mono strike>
              {clock(cue.start)}
            </Text>
          ) : null}
        </Row>
        <Text size="sm" color="muted" lines={2}>
          {cue.text || " "}
        </Text>
      </Column>
    </Row>
  );
});

const FPS = ["23.976", "24", "25", "29.97", "30"];

// ---------- the app ----------
export default function SubtitleSyncFixer() {
  const vp = useViewport();
  const wide = vp.width >= 760;
  const pad = wide ? 24 : 16;
  // the bytes and raw units live in refs: they can be megabytes
  const bytesRef = useRef<Uint8Array | null>(null);
  const unitsRef = useRef("");
  const [file, setFile] = useState<Loaded | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [mode, setMode] = useState("shift");
  const [dir, setDir] = useState("later");
  const [amount, setAmount] = useState("");
  const [aCue, setACue] = useState("1");
  const [aAt, setAAt] = useState("");
  const [bCue, setBCue] = useState("");
  const [bAt, setBAt] = useState("");
  const [fpsFrom, setFpsFrom] = useState("25");
  const [fpsTo, setFpsTo] = useState("23.976");

  const open = async () => {
    setError("");
    setSaved("");
    let picked: PickedFile | null = null;
    try {
      picked = await stella.pickFile({ accept: [".srt", ".vtt", ".ass", ".ssa"] });
    } catch (e) {
      setError(errText(e));
      return;
    }
    if (!picked) return;
    setBusy("Reading the subtitles…");
    try {
      const lower = picked.name.toLowerCase();
      const b = await picked.bytes();
      const { enc, skip } = await detect(b);
      const units = await toUnits(b, enc, skip);
      const kind: Kind = /\.(ass|ssa)$/.test(lower) || /^\s*\[Script Info\]/i.test(units.slice(0, 200)) ? "ass" : lower.endsWith(".vtt") || /^\s*WEBVTT/.test(units.slice(0, 20)) ? "vtt" : "srt";
      const cues = await parseCues(units, kind, enc);
      if (!cues.length) {
        setError(`${picked.name} has no subtitle timings this can read. It takes .srt, .vtt, .ass and .ssa files.`);
        setBusy("");
        return;
      }
      bytesRef.current = b;
      unitsRef.current = units;
      setFile({ name: picked.name, path: picked.path, kind, enc, crlf: units.includes("\r\n"), cues });
      setAmount("");
      setACue("1");
      setAAt("");
      setBCue(String(cues.length));
      setBAt("");
    } catch (e) {
      setError(errText(e));
    }
    setBusy("");
  };

  // the change as t' = a·t + b, or a reason it can't be made yet
  const plan = useMemo((): { a: number; b: number; note: string; error?: string } => {
    if (!file) return { a: 1, b: 0, note: "" };
    if (mode === "shift") {
      if (!amount.trim()) return { a: 1, b: 0, note: "" };
      const v = parseUserTime(amount);
      if (v === null) return { a: 1, b: 0, note: "", error: "Type seconds, like 2.5 or 1:02.5" };
      const ms = Math.abs(v) * (dir === "later" ? 1 : -1) * (v < 0 ? -1 : 1);
      return { a: 1, b: ms, note: ms ? `Every line ${human(ms)} ${ms > 0 ? "later" : "earlier"}` : "" };
    }
    if (mode === "fps") {
      const from = Number(fpsFrom);
      const to = Number(fpsTo);
      if (from === to) return { a: 1, b: 0, note: "" };
      return { a: from / to, b: 0, note: `Stretched from ${fpsFrom} to ${fpsTo} fps` };
    }
    const ia = Number(aCue);
    const ib = Number(bCue);
    const n = file.cues.length;
    if (!Number.isInteger(ia) || ia < 1 || ia > n || !Number.isInteger(ib) || ib < 1 || ib > n) return { a: 1, b: 0, note: "", error: `Line numbers go from 1 to ${n.toLocaleString()}` };
    if (ia === ib) return { a: 1, b: 0, note: "", error: "Pick two different lines" };
    const x = aAt.trim() ? parseUserTime(aAt) : null;
    const y = bAt.trim() ? parseUserTime(bAt) : null;
    if ((aAt.trim() && x === null) || (bAt.trim() && y === null)) return { a: 1, b: 0, note: "", error: "Type times like 1:23.4 or 00:01:23,400" };
    if (x === null || y === null) return { a: 1, b: 0, note: "" };
    const ta = file.cues[ia - 1].start;
    const tb = file.cues[ib - 1].start;
    if (ta === tb) return { a: 1, b: 0, note: "", error: "Those two lines start at the same time" };
    const a = (y - x) / (tb - ta);
    if (!(a > 0)) return { a: 1, b: 0, note: "", error: "The later line has to stay later" };
    return { a, b: x - a * ta, note: `Line ${ia} at ${clock(x)}, line ${ib} at ${clock(y)}` };
  }, [file, mode, amount, dir, fpsFrom, fpsTo, aCue, aAt, bCue, bAt]);

  const changed = !!file && !plan.error && (plan.a !== 1 || plan.b !== 0);
  const map = (t: number) => Math.max(0, plan.a * t + plan.b);
  const below = useMemo(() => (file && changed ? file.cues.filter((c) => plan.a * c.start + plan.b < 0).length : 0), [file, plan, changed]);
  const shown = useMemo(() => (file ? (file.cues.length > SHOW_MAX ? file.cues.slice(0, SHOW_MAX) : file.cues) : []), [file]);

  const nudge = (d: number) => {
    const cur = (parseUserTime(amount) ?? 0) * (dir === "later" ? 1 : -1);
    const next = Math.round(cur + d);
    setDir(next < 0 ? "earlier" : "later");
    setAmount(next ? String(Math.abs(next) / 1000) : "");
    setSaved("");
  };

  const save = async () => {
    if (!file || !bytesRef.current) return;
    setError("");
    setSaved("");
    setBusy("Writing the fixed copy…");
    try {
      const { out } = await rewrite(unitsRef.current, file.kind, plan.a, plan.b);
      const b = bytesRef.current;
      const head = file.enc === "utf8bom" ? [b[0], b[1], b[2]] : file.enc === "utf16le" || file.enc === "utf16be" ? [b[0], b[1]] : [];
      const dot = file.name.lastIndexOf(".");
      const base = dot > 0 ? file.name.slice(0, dot) : file.name;
      const ext = dot > 0 ? file.name.slice(dot) : ".srt";
      const name = /\.fixed$/i.test(base) ? file.name : `${base}.fixed${ext}`;
      const uri = await toDataUri(out, file.enc, head);
      const where = await stella.saveFile(name, uri);
      if (where) setSaved(where);
    } catch (e) {
      setError(errText(e));
    }
    setBusy("");
  };

  // ---------- first screen ----------
  if (!file) {
    return (
      <Column height={vp.height} align="center" justify="center" padding={24}>
        <Column gap={24} maxWidth={520} width="full">
          <Column gap={8}>
            <Text variant="title">Fix subtitles that are out of sync</Text>
            <Text color="muted">Open a subtitle file, move or stretch its timing until it matches the video, and save a fixed copy.</Text>
          </Column>
          <Row>
            <Button variant="primary" size="large" icon="file-text" onPress={open} disabled={!!busy}>
              {busy ? "Reading…" : "Open subtitles"}
            </Button>
          </Row>
          {error ? <Text color="danger">{error}</Text> : null}
          <Column gap={10}>
            {[
              ["file-type", "SRT, VTT, ASS and SSA, in any text encoding"],
              ["timer", "Shift, match two lines, or fix a frame-rate mismatch"],
              ["shield-check", "Your original file is never changed"],
            ].map(([icon, text]) => (
              <Row key={icon} gap={10} align="center">
                <Icon name={icon} size={16} color="muted" />
                <Text color="muted">{text}</Text>
              </Row>
            ))}
          </Column>
        </Column>
      </Column>
    );
  }

  // ---------- editor ----------
  const n = file.cues.length;
  const first = file.cues[0];
  const last = file.cues[n - 1];
  const header = (
    <Row gap={12} align="center">
      <Icon name="captions" size={20} color="accent" />
      <Column grow gap={2}>
        <Text weight={600} lines={1}>
          {file.name}
        </Text>
        <Text size="sm" color="muted" lines={1}>
          {n.toLocaleString()} lines · {ENC_LABEL[file.enc]}
          {file.crlf ? " · Windows line endings" : ""}
        </Text>
      </Column>
      <Button variant="ghost" icon="folder-open" onPress={open} tooltip="Open other subtitles" disabled={!!busy} />
      <Button variant="primary" icon="save" onPress={save} disabled={!changed || !!busy}>
        {busy ? "Saving…" : "Save fixed copy"}
      </Button>
    </Row>
  );

  const timeField = (label: string, value: string, onChange: (v: string) => void, placeholder: string, width?: number) => (
    <Column gap={4} grow={width ? undefined : true} width={width}>
      <Text size="xs" color="muted">
        {label}
      </Text>
      <TextField
        value={value}
        placeholder={placeholder}
        onChange={(v) => {
          onChange(v);
          setSaved("");
        }}
      />
    </Column>
  );
  const cueAt = (v: string) => {
    const i = Number(v);
    return Number.isInteger(i) && i >= 1 && i <= n ? file.cues[i - 1] : null;
  };

  const controls = (
    <Column gap={16}>
      <Segmented
        value={mode}
        onChange={(v) => {
          setMode(v);
          setSaved("");
        }}
        options={[
          { value: "shift", label: "Shift" },
          { value: "points", label: "Two lines" },
          { value: "fps", label: "Frame rate" },
        ]}
      />
      {mode === "shift" ? (
        <Column gap={12}>
          <Segmented value={dir} onChange={(v) => { setDir(v); setSaved(""); }} options={[{ value: "later", label: "Later" }, { value: "earlier", label: "Earlier" }]} />
          {timeField("Seconds", amount, setAmount, "2.5")}
          <Row gap={8} wrap>
            {[
              [-1000, "−1 s"],
              [-100, "−0.1 s"],
              [100, "+0.1 s"],
              [1000, "+1 s"],
            ].map(([d, label]) => (
              <Button key={String(label)} size="small" onPress={() => nudge(Number(d))}>
                {String(label)}
              </Button>
            ))}
          </Row>
        </Column>
      ) : mode === "points" ? (
        <Column gap={12}>
          <Text size="sm" color="muted">
            Play the video, note when two lines are spoken (one early, one late), and type those times.
          </Text>
          {[
            [aCue, setACue, aAt, setAAt],
            [bCue, setBCue, bAt, setBAt],
          ].map(([cue, setCue, at, setAt], k) => {
            const c = cueAt(cue as string);
            return (
              <Column key={k} gap={6}>
                <Row gap={8} align="end">
                  {timeField("Line", cue as string, setCue as (v: string) => void, k ? String(n) : "1", 72)}
                  {timeField("Should start at", at as string, setAt as (v: string) => void, c ? clock(c.start) : "1:23.4")}
                </Row>
                {c ? (
                  <Text size="xs" color="muted" lines={1}>
                    Now {clock(c.start)} · {c.text}
                  </Text>
                ) : null}
              </Column>
            );
          })}
        </Column>
      ) : (
        <Column gap={12}>
          <Row gap={8} align="end">
            <Column gap={4} grow>
              <Text size="xs" color="muted">
                Subtitles were made for
              </Text>
              <Select value={fpsFrom} onChange={(v) => { setFpsFrom(v); setSaved(""); }} options={FPS.map((f) => ({ value: f, label: `${f} fps` }))} />
            </Column>
            <Column gap={4} grow>
              <Text size="xs" color="muted">
                Video plays at
              </Text>
              <Select value={fpsTo} onChange={(v) => { setFpsTo(v); setSaved(""); }} options={FPS.map((f) => ({ value: f, label: `${f} fps` }))} />
            </Column>
          </Row>
          <Row gap={8} wrap>
            <Button size="small" onPress={() => { setFpsFrom("25"); setFpsTo("23.976"); setSaved(""); }}>
              25 → 23.976
            </Button>
            <Button size="small" onPress={() => { setFpsFrom("23.976"); setFpsTo("25"); setSaved(""); }}>
              23.976 → 25
            </Button>
          </Row>
          <Text size="sm" color="muted">
            Use this when the lines start in sync and drift further off as the video goes on.
          </Text>
        </Column>
      )}
      {plan.error ? <Text color="danger">{plan.error}</Text> : null}
      <Divider />
      <Column gap={4}>
        <Text size="sm" color="muted">
          First line {clock(first.start)}
          {changed ? ` → ${clock(map(first.start))}` : ""}
        </Text>
        <Text size="sm" color="muted">
          Last line {clock(last.start)}
          {changed ? ` → ${clock(map(last.start))}` : ""}
        </Text>
      </Column>
      {below ? (
        <Text size="sm" color="warning">
          {below.toLocaleString()} {below === 1 ? "line would start" : "lines would start"} before 0:00, so {below === 1 ? "it starts" : "they start"} at 0:00.
        </Text>
      ) : null}
      {saved ? (
        <Row gap={8} align="center">
          <Icon name="circle-check" size={16} color="success" />
          <Text size="sm" grow>
            Saved {saved}
          </Text>
        </Row>
      ) : null}
      {error ? <Text color="danger">{error}</Text> : null}
    </Column>
  );

  const listHeight = wide ? Math.max(240, vp.height - pad * 2 - 90) : 440;
  const preview = (
    <Column gap={8} grow>
      <Text weight={500}>{changed ? plan.note : "Timing now"}</Text>
      <List
        height={listHeight}
        items={shown}
        itemKey={(c) => String(c.n)}
        estimatedItemHeight={54}
        renderItem={(c) => <CueRow cue={c} start={changed ? map(c.start) : c.start} end={changed ? map(c.end) : c.end} moved={changed} />}
      />
      {n > SHOW_MAX ? (
        <Text size="sm" color="muted">
          The first {SHOW_MAX.toLocaleString()} lines are shown; all {n.toLocaleString()} are fixed.
        </Text>
      ) : null}
    </Column>
  );

  return (
    <Column height={vp.height}>
      {wide ? (
        <Column padding={pad} gap={16} grow>
          {header}
          <Row gap={24} grow align="start">
            <Scroll width={340} height={vp.height - pad * 2 - 70}>
              {controls}
            </Scroll>
            {preview}
          </Row>
        </Column>
      ) : (
        <Scroll height={vp.height}>
          <Column padding={pad} gap={16}>
            {header}
            {controls}
            {preview}
          </Column>
        </Scroll>
      )}
    </Column>
  );
}