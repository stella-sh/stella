// EXE Inspector's helper: reads an EXE, DLL or MSI without running it. It parses the PE headers (or the
// MSI's compound file), the Authenticode signature (checking that the file still matches what was signed and
// that the signer's key signed it), what the program was built with or packed by, the installer type,
// notable imports and strings, and the hashes. Where a safe extractor exists it unpacks an installer with
// 7-Zip or innoextract, fetched from their official releases and checked against pinned SHA-256 sums.
// It answers only the App (x-stella-helper-token).
import { createHash, createPublicKey, verify as cryptoVerify, X509Certificate } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readSync, readdirSync, renameSync, statSync, writeFileSync, fstatSync, rmSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, sep } from "node:path";
import { inflateRawSync } from "node:zlib";

const TOKEN = process.env.STELLA_HELPER_TOKEN ?? "";
const DATA = process.env.STELLA_HELPER_DATA || join(homedir(), ".stella-exe-inspector");
const HOME = homedir();
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const ARM = process.arch === "arm64";
const HOMES = [...new Set([HOME, (() => { try { return realpathSync(HOME); } catch { return HOME; } })()])];
const shown = (p: string) => { for (const h of HOMES) if (p.startsWith(h + sep)) return `~${p.slice(h.length)}`; return p; };
mkdirSync(DATA, { recursive: true });
const MAX_READ = 256 * 1024 * 1024;

// ───────── reading the file ─────────
function readHead(path: string, n: number): Buffer {
  const fd = openSync(path, "r");
  try { const size = fstatSync(fd).size; const len = Math.min(size, n); const b = Buffer.alloc(len); readSync(fd, b, 0, len, 0); return b; } finally { closeSync(fd); }
}
async function hashes(path: string) {
  const s256 = createHash("sha256"), s1 = createHash("sha1"), m5 = createHash("md5");
  for await (const chunk of Bun.file(path).stream()) { s256.update(chunk); s1.update(chunk); m5.update(chunk); }
  return { sha256: s256.digest("hex"), sha1: s1.digest("hex"), md5: m5.digest("hex") };
}

// ───────── DER ─────────
type Der = { tag: number; start: number; hdr: number; len: number; end: number; buf: Buffer };
function der(buf: Buffer, at: number): Der {
  const tag = buf[at]!;
  let len = buf[at + 1]!, hdr = 2;
  if (len & 0x80) { const n = len & 0x7f; if (n > 4) throw new Error("bad DER length"); len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[at + 2 + i]!; hdr = 2 + n; }
  if (at + hdr + len > buf.length) throw new Error("DER runs past the end");
  return { tag, start: at, hdr, len, end: at + hdr + len, buf };
}
const kids = (d: Der): Der[] => { const out: Der[] = []; let p = d.start + d.hdr; while (p < d.end) { const c = der(d.buf, p); out.push(c); p = c.end; } return out; };
const body = (d: Der) => d.buf.subarray(d.start + d.hdr, d.end);
const whole = (d: Der) => d.buf.subarray(d.start, d.end);
function oid(d: Der): string {
  const b = body(d); const parts = [Math.floor(b[0]! / 40), b[0]! % 40]; let v = 0;
  for (let i = 1; i < b.length; i++) { v = v * 128 + (b[i]! & 0x7f); if (!(b[i]! & 0x80)) { parts.push(v); v = 0; } }
  return parts.join(".");
}
function find(d: Der, pred: (x: Der) => boolean, depth = 12): Der | null {
  if (pred(d)) return d;
  if (depth <= 0 || !(d.tag & 0x20)) return null;
  for (const k of kids(d)) { const r = find(k, pred, depth - 1); if (r) return r; }
  return null;
}
const derTime = (d: Der) => {
  const s = body(d).toString("latin1");
  const m = d.tag === 0x17 ? /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?/.exec(s) : /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?/.exec(s);
  if (!m) return null;
  const y = d.tag === 0x17 ? (Number(m[1]) >= 50 ? 1900 : 2000) + Number(m[1]) : Number(m[1]);
  return Date.UTC(y, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0));
};
const HASH: Record<string, string> = { "1.3.14.3.2.26": "sha1", "2.16.840.1.101.3.4.2.1": "sha256", "2.16.840.1.101.3.4.2.2": "sha384", "2.16.840.1.101.3.4.2.3": "sha512", "1.2.840.113549.2.5": "md5" };
const unesc = (s: string) => s.replace(/\\(.)/g, "$1");
const cn = (dn: string) => unesc(/(?:^|\n)CN=([^\n]+)/.exec(dn)?.[1] ?? /(?:^|\n)O=([^\n]+)/.exec(dn)?.[1] ?? dn.split("\n")[0] ?? "");
const org = (dn: string) => unesc(/(?:^|\n)O=([^\n]+)/.exec(dn)?.[1] ?? "");

type Signature = {
  signer: string; org: string; issuer: string; root: string; validFrom: string; validTo: string; serial: string;
  signedAt: number | null; digest: string; fileMatches: boolean | null; keyMatches: boolean | null; certs: { subject: string; issuer: string; validTo: string }[]; nested: number;
};
function parseSignature(pkcs7: Buffer, peHash?: (algo: string) => Buffer): Signature {
  const ci = der(pkcs7, 0);
  const sd = kids(kids(ci)[1]!)[0]!; // [0] EXPLICIT SignedData
  const parts = kids(sd);
  const encap = parts[2]!;
  const certSet = parts.find((p) => p.tag === 0xa0);
  const signerInfos = parts[parts.length - 1]!;
  const certs = certSet ? kids(certSet).filter((c) => c.tag === 0x30).map((c) => { try { return new X509Certificate(whole(c)); } catch { return null; } }).filter(Boolean) as X509Certificate[] : [];
  const si = kids(signerInfos)[0]!;
  const sk = kids(si);
  const sid = sk[1]!;
  const serialDer = kids(sid)[1];
  const serial = serialDer ? body(serialDer).toString("hex").replace(/^(00)+/, "").toUpperCase() : "";
  const signerCert = certs.find((c) => c.serialNumber.replace(/^0+/, "").toUpperCase() === serial.replace(/^0+/, "")) ?? certs[0];
  const digestAlg = HASH[oid(kids(sk[2]!)[0]!)] ?? "sha256";
  const signedAttrs = sk.find((x) => x.tag === 0xa0);
  const sigValue = sk.find((x, i) => i > 3 && x.tag === 0x04);
  const unsigned = sk.find((x) => x.tag === 0xa1);
  // what was signed: SpcIndirectDataContent's digest of the file
  const spc = kids(kids(encap)[1]!)[0]!;
  const digestInfo = kids(spc)[1]!;
  const fileAlg = HASH[oid(kids(kids(digestInfo)[0]!)[0]!)] ?? "sha256";
  const fileDigest = body(kids(digestInfo)[1]!);
  let fileMatches: boolean | null = null;
  if (peHash) { try { fileMatches = peHash(fileAlg).equals(fileDigest); } catch { fileMatches = null; } }
  let keyMatches: boolean | null = null;
  if (signedAttrs && sigValue && signerCert) {
    try {
      const md = find(signedAttrs, (x) => x.tag === 0x06 && oid(x) === "1.2.840.113549.1.9.4");
      const mdVal = md ? body(kids(der(signedAttrs.buf, md.end))[0]!) : null;
      const content = body(spc);
      const okDigest = !!mdVal && (createHash(digestAlg).update(content).digest().equals(mdVal) || createHash(digestAlg).update(whole(spc)).digest().equals(mdVal));
      const toVerify = Buffer.from(whole(signedAttrs)); toVerify[0] = 0x31;
      const okSig = cryptoVerify(digestAlg, toVerify, signerCert.publicKey, body(sigValue));
      keyMatches = okDigest && okSig;
    } catch { keyMatches = false; }
  }
  // when it was signed: an RFC 3161 timestamp token or an old-style countersignature
  let signedAt: number | null = null;
  if (unsigned) {
    try {
      const ts = find(unsigned, (x) => x.tag === 0x06 && oid(x) === "1.3.6.1.4.1.311.3.3.1");
      if (ts) { const t = find(der(unsigned.buf, ts.end), (x) => x.tag === 0x18); if (t) signedAt = derTime(t); }
      if (!signedAt) { const cs = find(unsigned, (x) => x.tag === 0x06 && oid(x) === "1.2.840.113549.1.9.5"); if (cs) { const t = find(der(unsigned.buf, cs.end), (x) => x.tag === 0x17 || x.tag === 0x18); if (t) signedAt = derTime(t); } }
    } catch {}
  }
  if (!signedAt && signedAttrs) { const st = find(signedAttrs, (x) => x.tag === 0x06 && oid(x) === "1.2.840.113549.1.9.5"); if (st) { const t = find(der(signedAttrs.buf, st.end), (x) => x.tag === 0x17 || x.tag === 0x18); if (t) signedAt = derTime(t); } }
  let nested = 0;
  if (unsigned) { const n = find(unsigned, (x) => x.tag === 0x06 && oid(x) === "1.3.6.1.4.1.311.2.4.1"); if (n) nested = 1; }
  // the chain inside the signature, signer first
  const chain: X509Certificate[] = [];
  let cur: X509Certificate | undefined = signerCert;
  while (cur && chain.length < 6 && !chain.includes(cur)) { chain.push(cur); cur = certs.find((c) => c !== cur && c.subject === cur!.issuer); }
  const top = chain[chain.length - 1];
  return {
    signer: signerCert ? cn(signerCert.subject) : "", org: signerCert ? org(signerCert.subject) : "", issuer: signerCert ? cn(signerCert.issuer) : "", root: top ? org(top.issuer) || cn(top.issuer) : "",
    validFrom: signerCert?.validFrom ?? "", validTo: signerCert?.validTo ?? "", serial, signedAt, digest: fileAlg, fileMatches, keyMatches,
    certs: chain.map((c) => ({ subject: cn(c.subject), issuer: cn(c.issuer), validTo: c.validTo })), nested,
  };
}

// ───────── PE ─────────
type Section = { name: string; vaddr: number; vsize: number; raw: number; rawSize: number; entropy: number; flags: number };
function entropy(b: Buffer): number {
  if (!b.length) return 0;
  const c = new Uint32Array(256); for (let i = 0; i < b.length; i++) c[b[i]!]!++;
  let e = 0; for (const n of c) if (n) { const p = n / b.length; e -= p * Math.log2(p); }
  return Math.round(e * 100) / 100;
}
const MACHINE: Record<number, string> = { 0x14c: "x86 (32-bit)", 0x8664: "x64 (64-bit)", 0xaa64: "ARM64", 0x1c0: "ARM", 0x1c4: "ARM (Thumb-2)", 0x200: "Itanium" };
const SUBSYS: Record<number, string> = { 1: "Driver or native", 2: "Windows app (GUI)", 3: "Console program", 9: "Windows CE", 10: "EFI app", 11: "EFI boot driver", 12: "EFI runtime driver", 16: "Windows boot app" };

function parsePE(b: Buffer, size: number) {
  if (b.length < 64 || b.readUInt16LE(0) !== 0x5a4d) return null;
  const pe = b.readUInt32LE(0x3c);
  if (pe + 24 > b.length || b.readUInt32LE(pe) !== 0x4550) return null;
  const coff = pe + 4;
  const machine = b.readUInt16LE(coff), nsec = b.readUInt16LE(coff + 2), stamp = b.readUInt32LE(coff + 4), optSize = b.readUInt16LE(coff + 16), chars = b.readUInt16LE(coff + 18);
  const opt = coff + 20;
  const magic = b.readUInt16LE(opt);
  const is64 = magic === 0x20b;
  const linker = `${b[opt + 2]}.${b[opt + 3]}`;
  const entry = b.readUInt32LE(opt + 16);
  const sizeOfHeaders = b.readUInt32LE(opt + 60);
  const checksumAt = opt + 64;
  const subsystem = b.readUInt16LE(opt + 68), dllChars = b.readUInt16LE(opt + 70);
  const ddAt = opt + (is64 ? 112 : 96);
  const nDirs = Math.min(16, b.readUInt32LE(opt + (is64 ? 108 : 92)));
  const dir = (i: number) => (i < nDirs ? { rva: b.readUInt32LE(ddAt + i * 8), size: b.readUInt32LE(ddAt + i * 8 + 4) } : { rva: 0, size: 0 });
  const secAt = opt + optSize;
  const sections: Section[] = [];
  for (let i = 0; i < nsec && secAt + i * 40 + 40 <= b.length; i++) {
    const s = secAt + i * 40;
    const name = b.toString("latin1", s, s + 8).replace(/\0.*$/s, "");
    const vsize = b.readUInt32LE(s + 8), vaddr = b.readUInt32LE(s + 12), rawSize = b.readUInt32LE(s + 16), raw = b.readUInt32LE(s + 20), flags = b.readUInt32LE(s + 36);
    sections.push({ name, vaddr, vsize, raw, rawSize, flags, entropy: entropy(b.subarray(raw, Math.min(b.length, raw + Math.min(rawSize, 32 * 1024 * 1024)))) });
  }
  const off = (rva: number) => { for (const s of sections) if (rva >= s.vaddr && rva < s.vaddr + Math.max(s.vsize, s.rawSize)) return rva - s.vaddr + s.raw; return rva < sizeOfHeaders ? rva : -1; };
  const cstr = (o: number, max = 256) => { if (o < 0 || o >= b.length) return ""; const e = b.indexOf(0, o); return b.toString("latin1", o, e < 0 ? Math.min(b.length, o + max) : Math.min(e, o + max)); };
  // imports
  const imports: { dll: string; funcs: string[] }[] = [];
  try {
    const imp = dir(1);
    let d = off(imp.rva);
    for (let n = 0; imp.rva && d > 0 && n < 512; n++, d += 20) {
      const oft = b.readUInt32LE(d), nameRva = b.readUInt32LE(d + 12), ft = b.readUInt32LE(d + 16);
      if (!nameRva && !ft) break;
      const funcs: string[] = [];
      let t = off(oft || ft);
      for (let k = 0; t > 0 && k < 4000; k++, t += is64 ? 8 : 4) {
        const v = is64 ? Number(b.readBigUInt64LE(t)) : b.readUInt32LE(t);
        if (!v) break;
        const ordinal = is64 ? b.readBigUInt64LE(t) >> 63n === 1n : (v & 0x80000000) !== 0;
        funcs.push(ordinal ? `#${v & 0xffff}` : cstr(off(v & 0x7fffffff) + 2));
      }
      imports.push({ dll: cstr(off(nameRva)), funcs });
    }
  } catch {}
  // exports
  let exportName = "", exports: string[] = [];
  try {
    const ex = dir(0);
    const e = off(ex.rva);
    if (ex.rva && e > 0) {
      exportName = cstr(off(b.readUInt32LE(e + 12)));
      const n = Math.min(b.readUInt32LE(e + 24), 5000), names = off(b.readUInt32LE(e + 32));
      for (let i = 0; i < n && names > 0; i++) exports.push(cstr(off(b.readUInt32LE(names + i * 4))));
    }
  } catch {}
  // resources: version info, manifest, RCDATA names
  const res = { version: {} as Record<string, string>, manifest: "", rcdata: [] as string[], types: [] as number[] };
  try {
    const rd = dir(2), base = off(rd.rva);
    if (rd.rva && base > 0) {
      const name = (o: number) => { const p = base + (o & 0x7fffffff); const n = b.readUInt16LE(p); return b.toString("utf16le", p + 2, p + 2 + n * 2); };
      const entries = (p: number) => { const n = b.readUInt16LE(p + 12) + b.readUInt16LE(p + 14); const out: { id: number | string; to: number; dir: boolean }[] = []; for (let i = 0; i < n && i < 2000; i++) { const e = p + 16 + i * 8; const id = b.readUInt32LE(e), to = b.readUInt32LE(e + 4); out.push({ id: id & 0x80000000 ? name(id) : id, to: base + (to & 0x7fffffff), dir: !!(to & 0x80000000) }); } return out; };
      const leaf = (p: number): Buffer | null => { let q = p; for (let depth = 0; depth < 3; depth++) { const es = entries(q); if (!es.length) return null; if (!es[0]!.dir) { const dataAt = es[0]!.to; const o = off(b.readUInt32LE(dataAt)); const n = b.readUInt32LE(dataAt + 4); return o > 0 ? b.subarray(o, Math.min(b.length, o + n)) : null; } q = es[0]!.to; } return null; };
      for (const t of entries(base)) {
        if (typeof t.id === "number") res.types.push(t.id);
        if (t.id === 16) { const v = leaf(t.to); if (v) res.version = versionInfo(v); }
        if (t.id === 24) { const v = leaf(t.to); if (v) res.manifest = v.toString("utf8").slice(0, 20000); }
        if (t.id === 10 && t.dir) res.rcdata = entries(t.to).map((e) => String(e.id)).slice(0, 50);
      }
    }
  } catch {}
  // .NET
  let dotnet = "";
  try {
    const clr = dir(14);
    if (clr.rva) { const c = off(clr.rva); const md = off(b.readUInt32LE(c + 8)); dotnet = md > 0 && b.readUInt32LE(md) === 0x424a5342 ? cstr(md + 16, 64) : "yes"; }
  } catch {}
  // debug: the PDB path the builder's machine wrote
  let pdb = "";
  try {
    const dbg = dir(6), d0 = off(dbg.rva);
    for (let i = 0; dbg.rva && d0 > 0 && i < dbg.size / 28 && i < 16; i++) { const e = d0 + i * 28; if (b.readUInt32LE(e + 12) === 2) { const p = b.readUInt32LE(e + 24); if (b.toString("latin1", p, p + 4) === "RSDS") pdb = cstr(p + 24, 400); } }
  } catch {}
  const sec = dir(4);
  const lastRaw = sections.reduce((m, s) => Math.max(m, s.raw + s.rawSize), sizeOfHeaders);
  const certEnd = sec.rva && sec.size ? sec.rva + sec.size : 0;
  const overlay = Math.max(0, size - lastRaw - (sec.rva >= lastRaw ? sec.size : 0));
  const rich = b.subarray(0x80, pe).includes(Buffer.from("Rich"));
  return {
    machine: MACHINE[machine] ?? `0x${machine.toString(16)}`, is64, dll: !!(chars & 0x2000), subsystem: SUBSYS[subsystem] ?? `Subsystem ${subsystem}`, subsystemId: subsystem,
    stamp: stamp && stamp !== 0xffffffff ? stamp * 1000 : 0, linker, entry, sections, imports, exportName, exports, res, dotnet, pdb, rich,
    aslr: !!(dllChars & 0x40), dep: !!(dllChars & 0x100), cfg: !!(dllChars & 0x4000), highEntropy: !!(dllChars & 0x20),
    overlay, overlayAt: lastRaw, cert: sec.rva && sec.size ? { at: sec.rva, size: sec.size } : null, checksumAt, secDirAt: ddAt + 4 * 8, certEnd,
  };
}
function versionInfo(v: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const text = v.toString("utf16le");
  for (const key of ["CompanyName", "FileDescription", "FileVersion", "ProductName", "ProductVersion", "OriginalFilename", "InternalName", "LegalCopyright", "Comments"]) {
    const i = text.indexOf(key + "\0");
    if (i < 0) continue;
    let j = i + key.length + 1;
    while (j < text.length && text[j] === "\0") j++;
    const e = text.indexOf("\0", j);
    const val = text.slice(j, e < 0 ? j + 200 : e).trim();
    if (val) out[key] = val.slice(0, 200);
  }
  return out;
}
/** The Authenticode hash: the whole file but the checksum, the certificate table's entry, and the table itself. */
function peHashFn(path: string, pe: NonNullable<ReturnType<typeof parsePE>>) {
  return (algo: string) => {
    const h = createHash(algo);
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      const ranges: [number, number][] = [[0, pe.checksumAt], [pe.checksumAt + 4, pe.secDirAt], [pe.secDirAt + 8, pe.cert ? pe.cert.at : size]];
      if (pe.cert && pe.cert.at + pe.cert.size < size) ranges.push([pe.cert.at + pe.cert.size, size]);
      const buf = Buffer.alloc(4 * 1024 * 1024);
      for (const [a, z] of ranges) for (let p = a; p < z; ) { const n = readSync(fd, buf, 0, Math.min(buf.length, z - p), p); if (n <= 0) break; h.update(buf.subarray(0, n)); p += n; }
      return h.digest();
    } finally { closeSync(fd); }
  };
}
function certTable(path: string, at: number, size: number): Buffer | null {
  const fd = openSync(path, "r");
  try { const b = Buffer.alloc(Math.min(size, 16 * 1024 * 1024)); readSync(fd, b, 0, b.length, at); if (b.readUInt16LE(6) !== 2) return null; return b.subarray(8, Math.min(b.length, b.readUInt32LE(0))); } finally { closeSync(fd); }
}

// ───────── MSI: an OLE compound file ─────────
function cfbStreams(path: string, wanted: string[] | null): Record<string, Buffer> {
  const b = readHead(path, MAX_READ);
  if (b.readUInt32LE(0) !== 0xe011cfd0 || b.readUInt32LE(4) !== 0xe11ab1a1) return {};
  const ss = 1 << b.readUInt16LE(30), mss = 1 << b.readUInt16LE(32);
  const dirStart = b.readUInt32LE(48), cutoff = b.readUInt32LE(56), miniFatStart = b.readUInt32LE(60), difatStart = b.readUInt32LE(68), nDifat = b.readUInt32LE(72);
  const sector = (n: number) => b.subarray(512 + n * ss, 512 + (n + 1) * ss);
  const fatSecs: number[] = [];
  for (let i = 0; i < 109; i++) { const s = b.readUInt32LE(76 + i * 4); if (s < 0xfffffffa) fatSecs.push(s); }
  let d = difatStart;
  for (let k = 0; k < nDifat && d < 0xfffffffa; k++) { const s = sector(d); for (let i = 0; i < ss / 4 - 1; i++) { const v = s.readUInt32LE(i * 4); if (v < 0xfffffffa) fatSecs.push(v); } d = s.readUInt32LE(ss - 4); }
  const fat = (n: number) => { const per = ss / 4; const fs = fatSecs[Math.floor(n / per)]; return fs === undefined ? 0xfffffffe : sector(fs).readUInt32LE((n % per) * 4); };
  const chain = (start: number, limit = 1 << 20) => { const out: Buffer[] = []; for (let s = start, k = 0; s < 0xfffffffa && k < limit; s = fat(s), k++) out.push(sector(s)); return Buffer.concat(out); };
  const dirs = chain(dirStart);
  const entries: { name: string; type: number; start: number; size: number }[] = [];
  for (let p = 0; p + 128 <= dirs.length; p += 128) { const nl = dirs.readUInt16LE(p + 64); entries.push({ name: dirs.toString("utf16le", p, p + Math.max(0, nl - 2)), type: dirs[p + 66]!, start: dirs.readUInt32LE(p + 116), size: dirs.readUInt32LE(p + 120) }); }
  const root = entries[0]!;
  const ministream = chain(root.start);
  const minifat = chain(miniFatStart);
  const out: Record<string, Buffer> = {};
  for (const e of entries) {
    if ((wanted && !wanted.includes(e.name)) || e.type !== 2) continue;
    if (e.size < cutoff) { const parts: Buffer[] = []; for (let s = e.start, k = 0; s < 0xfffffffa && k < 1 << 16; s = minifat.readUInt32LE(s * 4), k++) parts.push(ministream.subarray(s * mss, (s + 1) * mss)); out[e.name] = Buffer.concat(parts).subarray(0, e.size); }
    else out[e.name] = chain(e.start).subarray(0, e.size);
  }
  return out;
}
// ───────── an MSI's File table: real file names for the files in its cabinets ─────────
function msiStreamName(raw: string): string {
  const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz._";
  let out = "";
  for (const ch of raw) {
    const c = ch.charCodeAt(0);
    if (c === 0x4840) out += "!";
    else if (c >= 0x3800 && c < 0x4800) { const v = c - 0x3800; out += chars[v & 0x3f]! + chars[(v >> 6) & 0x3f]!; }
    else if (c >= 0x4800 && c < 0x4840) out += chars[c - 0x4800]!;
    else out += ch;
  }
  return out;
}
function msiFileNames(path: string): Map<string, string> {
  const names = new Map<string, string>();
  try {
    const raw = cfbStreams(path, null);
    const s: Record<string, Buffer> = {};
    for (const [k, v] of Object.entries(raw)) s[msiStreamName(k)] = v;
    const pool = s["!_StringPool"], data = s["!_StringData"], cols = s["!_Columns"], file = s["!File"];
    if (!pool || !data || !cols || !file) return names;
    const long = (pool.readUInt32LE(0) & 0x80000000) !== 0;
    const strs: string[] = [""];
    let at = 0;
    for (let p = 4; p + 4 <= pool.length; p += 4) {
      let len = pool.readUInt16LE(p), refs = pool.readUInt16LE(p + 2);
      if (len === 0 && refs !== 0 && p + 8 <= pool.length) { len = (refs << 16) | pool.readUInt16LE(p + 4); p += 4; }
      strs.push(data.toString("utf8", at, at + len));
      at += len;
    }
    const ref = long ? 3 : 2;
    const readRef = (b: Buffer, o: number) => (ref === 3 ? b.readUInt16LE(o) | (b[o + 2]! << 16) : b.readUInt16LE(o));
    // _Columns: Table, Number, Name, Type (stored column by column)
    const cRows = Math.floor(cols.length / (ref * 2 + 4));
    const fileCols: { n: number; type: number }[] = [];
    for (let r = 0; r < cRows; r++) {
      const table = strs[readRef(cols, r * ref)];
      if (table !== "File") continue;
      const num = cols.readUInt16LE(cRows * ref + r * 2) ^ 0x8000;
      const type = cols.readUInt16LE(cRows * (ref + 2 + ref) + r * 2) ^ 0x8000;
      fileCols.push({ n: num, type });
    }
    fileCols.sort((a, b) => a.n - b.n);
    const width = (t: number) => (t & 0x0800 ? ref : (t & 0xff) === 4 ? 4 : 2);
    const rowSize = fileCols.reduce((sum, c) => sum + width(c.type), 0);
    if (!rowSize) return names;
    const rows = Math.floor(file.length / rowSize);
    let colAt = 0;
    const colStart: number[] = [];
    for (const c of fileCols) { colStart.push(colAt); colAt += width(c.type) * rows; }
    for (let r = 0; r < rows; r++) {
      const key = strs[readRef(file, colStart[0]! + r * ref)] ?? "";
      const fname = strs[readRef(file, colStart[2]! + r * ref)] ?? "";
      const long = fname.includes("|") ? fname.split("|")[1]! : fname;
      if (key && long) names.set(key, long);
    }
  } catch {}
  return names;
}
function summaryInfo(s: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const off = s.readUInt32LE(44), count = s.readUInt32LE(off + 4);
    const names: Record<number, string> = { 2: "Title", 3: "Subject", 4: "Author", 5: "Keywords", 6: "Comments", 7: "Platform", 9: "Package code", 12: "Created", 18: "Made with" };
    for (let i = 0; i < count && i < 64; i++) {
      const id = s.readUInt32LE(off + 8 + i * 8), at = off + s.readUInt32LE(off + 12 + i * 8), type = s.readUInt32LE(at);
      if (!names[id]) continue;
      if (type === 30) { const n = s.readUInt32LE(at + 4); out[names[id]!] = s.toString("latin1", at + 8, at + 8 + n).replace(/\0+$/, ""); }
      else if (type === 64) { const ft = s.readBigUInt64LE(at + 4); out[names[id]!] = new Date(Number(ft / 10000n) - 11644473600000).toISOString(); }
    }
  } catch {}
  return out;
}

// ───────── what it's built with, packed by, installs with ─────────
type Tag = { kind: "runtime" | "packer" | "installer"; name: string; note: string; extract?: "7z" | "inno" };
function detect(b: Buffer, pe: ReturnType<typeof parsePE>, name: string): Tag[] {
  const has = (s: string) => b.includes(Buffer.from(s, "latin1"));
  const hasW = (s: string) => b.includes(Buffer.from(s, "utf16le"));
  const secs = new Set((pe?.sections ?? []).map((s) => s.name));
  const dlls = new Set((pe?.imports ?? []).map((i) => i.dll.toLowerCase()));
  const v = pe?.res.version ?? {};
  const t: Tag[] = [];
  const add = (kind: Tag["kind"], n: string, note: string, extract?: Tag["extract"]) => { if (!t.some((x) => x.name === n)) t.push({ kind, name: n, note, extract }); };
  // installers
  const ver = (re: RegExp) => { const m = re.exec(b.toString("latin1", 0, Math.min(b.length, 8 * 1024 * 1024))); return m?.[1] ?? ""; };
  if (has("Inno Setup Setup Data") || has("Inno Setup Messages") || /Inno Setup/i.test(v.Comments ?? "")) add("installer", `Inno Setup ${ver(/Inno Setup Setup Data \(([\d.]+)/)}`.trim(), "A setup program made with Inno Setup. Its files are packed inside.", "inno");
  if (has("NullsoftInst") || has("Nullsoft Install System")) add("installer", `NSIS ${ver(/Nullsoft Install System v?([\d.]+)/)}`.trim(), "A setup program made with NSIS (Nullsoft). Its files are packed inside.", "7z");
  if (secs.has(".wixburn")) add("installer", "WiX Burn bundle", "A WiX setup bundle that runs one or more MSI packages it carries.");
  if (has("InstallShield") || hasW("InstallShield")) add("installer", "InstallShield", "A setup program made with InstallShield.");
  if (has("Squirrel") && (has("SquirrelSetup") || has(".nupkg"))) add("installer", "Squirrel (Electron app installer)", "Installs an app into your user folder and keeps it updated.");
  if (has("Advanced Installer") || hasW("Advanced Installer")) add("installer", "Advanced Installer", "A setup program made with Advanced Installer.");
  const inOverlay = (sig: number[] | string) => !!pe && pe.overlay > 32 && b.indexOf(typeof sig === "string" ? Buffer.from(sig, "latin1") : Buffer.from(sig), pe.overlayAt) >= 0;
  if (inOverlay([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) add("installer", "7-Zip self-extracting archive", "A 7-Zip archive with a small program that unpacks it.", "7z");
  if (inOverlay("PK\x03\x04") && !t.some((x) => x.kind === "installer")) add("installer", "ZIP self-extracting archive", "A ZIP archive with a small program that unpacks it.", "7z");
  if (inOverlay("Rar!\x1a\x07")) add("installer", "WinRAR self-extracting archive", "A RAR archive with a small program that unpacks it.", "7z");
  if (pe?.res.rcdata.includes("PYTHONSCRIPT")) add("runtime", "py2exe (Python)", "A Python program packed with py2exe.");
  // runtimes
  if (pe?.dotnet) add("runtime", `.NET ${/v?([\d.]+)/.exec(pe.dotnet)?.[1] === "4.0.30319" ? "Framework 4 or .NET" : pe.dotnet}`.trim(), "Built for .NET: its code can be read back with a .NET decompiler like ILSpy.");
  if (b.includes(Buffer.from([0x8b, 0x12, 0x02, 0xb9, 0x6a, 0x61, 0x20, 0x38, 0x72, 0x7b, 0x93, 0x02, 0x14, 0xd7, 0xa0, 0x32]))) add("runtime", ".NET single-file app", "A .NET app with its runtime and libraries bundled into one file.");
  const go = ver(/\xff Go buildinf:[\s\S]{0,40}?(go1\.[\d.]+)/) || ver(/(go1\.\d+(?:\.\d+)?)\x00/);
  if (has("\xff Go buildinf:") || has("Go build ID:") || go) add("runtime", `Go ${go.replace(/^go/, "")}`.trim(), "Written in Go: one self-contained program.");
  if (has("/rustc/") || has("rust_panic") || has("RUST_BACKTRACE")) add("runtime", "Rust", "Written in Rust.");
  if (has("MEI\x0c\x0b\x0a\x0b\x0e")) add("runtime", `PyInstaller (Python ${ver(/python(3\d{1,2}|2\d)\.dll/i).replace(/^(\d)(\d+)$/, "$1.$2")})`.replace(" ()", "").replace("Python )", "Python)"), "A Python program packed with PyInstaller. It unpacks itself to a temporary folder when it runs.");
  if (has("NUITKA_ONEFILE") || has("__nuitka")) add("runtime", "Nuitka (Python)", "A Python program compiled with Nuitka.");
  if (has("ELECTRON_RUN_AS_NODE") || has("electron.asar") || dlls.has("ffmpeg.dll") && has("Chromium")) add("runtime", "Electron", "A desktop app built on Chromium and Node.js. Its code sits in resources/app.asar beside the program.");
  if (dlls.has("nw.dll") || dlls.has("nw_elf.dll")) add("runtime", "NW.js", "A desktop app built on Chromium and Node.js.");
  if (dlls.has("webview2loader.dll") && has("tauri")) add("runtime", "Tauri", "A desktop app with a web interface and a Rust core.");
  if (dlls.has("flutter_windows.dll")) add("runtime", "Flutter", "A Flutter app.");
  if (dlls.has("unityplayer.dll")) add("runtime", "Unity", "A Unity game or app. A GameAssembly.dll beside it means IL2CPP; a Managed folder means Mono (readable with a .NET decompiler).");
  if (has("GDPC") && (has("Godot Engine") || has("godot"))) add("runtime", "Godot", "A Godot game. Its game data may be packed inside the program.");
  else if (has("Godot Engine")) add("runtime", "Godot", "A Godot game.");
  if ([...dlls].some((d) => /^qt[56]core/.test(d))) add("runtime", "Qt", "Uses the Qt framework.");
  if (secs.has("CODE") && secs.has("DATA") || has("Embarcadero") || has("Borland") || pe?.res.rcdata.includes("DVCLAL")) add("runtime", "Delphi", "Written in Delphi (Pascal).");
  if (has("AU3!EA06") || has(">>>AUTOIT SCRIPT<<<") || hasW("AutoIt")) add("runtime", "AutoIt", "An AutoIt script packed into a program. AutoIt is popular for automation, and also with malware authors.");
  if (has(">AUTOHOTKEY SCRIPT<") || pe?.res.rcdata.includes(">AUTOHOTKEY SCRIPT<")) add("runtime", "AutoHotkey", "An AutoHotkey script packed into a program.");
  if (has("launch4j") || has("Launch4j")) add("runtime", "Java (Launch4j)", "A Java program wrapped as an .exe; it needs Java to run.");
  if (pe?.rich && !t.some((x) => x.kind === "runtime")) add("runtime", "C or C++ (Microsoft Visual C++)", "Built with Microsoft’s compiler.");
  if (has("GCC: (") || has("mingw") || has("MinGW")) if (!t.some((x) => x.kind === "runtime")) add("runtime", "C or C++ (MinGW / GCC)", "Built with GCC.");
  // packers
  if (secs.has("UPX0") || secs.has("UPX1") || has("UPX!")) add("packer", "UPX", "Compressed with UPX, a common, harmless packer (also used to hide malware). upx -d unpacks it.");
  for (const [s, n] of [[".MPRESS1", "MPRESS"], [".themida", "Themida"], [".winlice", "WinLicense"], [".vmp0", "VMProtect"], [".aspack", "ASPack"], [".enigma1", "Enigma Protector"], ["PEC2", "PECompact"], [".petite", "Petite"], [".nsp0", "NsPack"]] as const)
    if (secs.has(s) || [...secs].some((x) => x.toLowerCase() === s.toLowerCase())) add("packer", n, n === "Themida" || n === "VMProtect" || n === "WinLicense" || n === "Enigma Protector" ? "Protected against reverse engineering. Paid software uses this, and so does malware." : "Compressed by a packer.");
  const hot = (pe?.sections ?? []).filter((s) => s.entropy >= 7.2 && s.rawSize > 4096 && !/rsrc/i.test(s.name));
  if (hot.length && !t.some((x) => x.kind === "packer")) add("packer", "Packed or encrypted data", `${hot.map((s) => s.name || "(no name)").join(", ")} looks compressed or encrypted (entropy ${hot[0]!.entropy} of 8).`);
  if (/\.msi$/i.test(name)) add("installer", "Windows Installer (MSI)", "Windows itself installs it. The files sit in cabinet archives inside, which Extract unpacks under their real names.", "7z");
  return t;
}

// ───────── strings worth a look ─────────
const NOISE = /(schemas\.microsoft\.com|www\.w3\.org|schemas\.openxmlformats|ocsp\.|crl\.|\.crl$|digicert\.com|verisign\.com|symantec\.com|sectigo\.com|globalsign\.(com|net)|usertrust\.com|comodoca\.com|thawte\.com|entrust\.net|microsoft\.com\/pki|go\.microsoft\.com\/fwlink|ns\.adobe\.com|purl\.org|xmlsoap\.org|openssl\.org\/support)/i;
function strings(b: Buffer, skip: [number, number] | null) {
  // SSH algorithm and extension names look like addresses ("aes256-gcm@openssh.com"); they aren't.
  const SSH_NAME = /@(?:openssh\.com|libssh\.org|ssh\.com)$|(?:^|-)(?:sha\d*|cbc|ctr|gcm|etm|cert|hmac|kex|aes\d*|rsa|dss|ecdsa|ed25519|curve25519|zlib|chacha20|poly1305)(?:-|\d|@)/i;
  const found = { urls: new Set<string>(), ips: new Set<string>(), registry: new Set<string>(), commands: new Set<string>(), paths: new Set<string>(), emails: new Set<string>() };
  const add = (s: string) => {
    for (const m of s.matchAll(/\b(?:https?|ftp):\/\/[^\s"'<>(){}\\^`|]{3,200}/gi)) if (!NOISE.test(m[0])) found.urls.add(m[0].replace(/[.,;:)]+$/, ""));
    // an IP address, not a version number: a port, or every part above 9 and none a leading zero
    for (const m of s.matchAll(/(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?::\d{2,5})?(?![\d.])/g)) {
      const [ip, port] = m[0].split(":");
      const parts = ip!.split(".").map(Number);
      if (/^(0|127|255)\./.test(ip!) || parts.every((p) => p === 0)) continue;
      if (port || (parts[0]! >= 11 && parts.filter((p) => p >= 10).length >= 3)) found.ips.add(m[0]);
    }
    for (const m of s.matchAll(/\b(?:HKEY_[A-Z_]+|HKLM|HKCU)\\[^\x00"]{3,200}|\bSOFTWARE\\(?:Microsoft\\Windows\\CurrentVersion\\(?:Run|RunOnce|Policies)|Policies\\Microsoft\\Windows Defender)[^\x00"]{0,120}/gi)) found.registry.add(m[0]);
    for (const m of s.matchAll(/\b(?:powershell(?:\.exe)?\s+(?:[-/]\w+|IEX\b|Invoke-)[^\x00]{2,200}|cmd(?:\.exe)?\s+\/[ck]\s+[^\x00]{3,200}|-EncodedCommand\s+\S{10,}|bitsadmin\s+\/transfer[^\x00]{0,150}|certutil(?:\.exe)?\s+-urlcache[^\x00]{0,150}|schtasks(?:\.exe)?\s+\/create[^\x00]{0,150}|reg(?:\.exe)?\s+add\s+[^\x00]{4,150}|vssadmin(?:\.exe)?\s+delete[^\x00]{0,100}|wmic\s+shadowcopy[^\x00]{0,100}|netsh\s+(?:advfirewall|firewall)[^\x00]{0,150}|Add-MpPreference[^\x00]{0,150}|Set-MpPreference[^\x00]{0,150})/gi)) found.commands.add(m[0].trim());
    for (const m of s.matchAll(/(?:%(?:APPDATA|LOCALAPPDATA|TEMP|TMP|PROGRAMDATA|USERPROFILE|WINDIR|SYSTEMROOT)%|[A-Z]:\\(?:Users|ProgramData|Windows\\Temp|Temp))\\?[^\x00"<>|*?]{0,160}/gi)) found.paths.add(m[0]);
    for (const m of s.matchAll(/\b[\w.+-]{2,40}@[\w-]{2,40}\.(?:com|net|org|io|ru|cn|info|biz|xyz|top|me|de|uk)\b/gi)) if (!SSH_NAME.test(m[0])) found.emails.add(m[0]);
  };
  const scanLen = Math.min(b.length, 96 * 1024 * 1024);
  let run = "", runAt = 0;
  for (let i = 0; i <= scanLen; i++) {
    const c = i < scanLen ? b[i]! : 0;
    if (skip && i >= skip[0] && i < skip[1]) { if (run.length >= 6) add(run); run = ""; i = skip[1] - 1; continue; }
    if (c >= 0x20 && c < 0x7f) { if (!run) runAt = i; run += String.fromCharCode(c); if (run.length > 4000) { add(run); run = ""; } }
    else { if (run.length >= 6) add(run); run = ""; }
  }
  void runAt;
  // UTF-16LE text
  let w = "";
  for (let i = 0; i + 1 < scanLen; i += 2) {
    const c = b[i]!, hi = b[i + 1]!;
    if (skip && i >= skip[0] && i < skip[1]) { if (w.length >= 6) add(w); w = ""; i = skip[1] - 2 + ((skip[1] - i) % 2); continue; }
    if (hi === 0 && c >= 0x20 && c < 0x7f) { w += String.fromCharCode(c); if (w.length > 4000) { add(w); w = ""; } }
    else { if (w.length >= 6) add(w); w = ""; }
  }
  for (let i = 1; i + 1 < Math.min(scanLen, 32 * 1024 * 1024); i += 2) {
    const c = b[i]!, hi = b[i + 1]!;
    if (hi === 0 && c >= 0x20 && c < 0x7f) { w += String.fromCharCode(c); } else { if (w.length >= 8) add(w); w = ""; }
  }
  const cap = (s: Set<string>) => [...s].slice(0, 300);
  return { urls: cap(found.urls), ips: cap(found.ips), registry: cap(found.registry), commands: cap(found.commands), paths: cap(found.paths), emails: cap(found.emails) };
}
const NOTABLE: [RegExp, string, "watch" | "info"][] = [
  [/^(VirtualAllocEx|WriteProcessMemory|CreateRemoteThread(Ex)?|NtUnmapViewOfSection|ZwUnmapViewOfSection|QueueUserAPC|SetThreadContext|NtWriteVirtualMemory)$/, "Can write into other running programs (process injection)", "watch"],
  [/^(SetWindowsHookEx[AW]?|GetAsyncKeyState|RegisterRawInputDevices)$/, "Can watch the keyboard everywhere (hotkeys use this too)", "watch"],
  [/^(URLDownloadToFile[AW]?|URLDownloadToCacheFile[AW]?)$/, "Can download files from the internet", "watch"],
  [/^(InternetOpenUrl[AW]?|InternetOpen[AW]?|WinHttpOpen|HttpSendRequest[AW]?|WSAStartup|connect)$/, "Talks to the internet", "info"],
  [/^(CreateService[AW]?|StartService[AW]?)$/, "Can install a Windows service", "watch"],
  [/^(CheckRemoteDebuggerPresent|NtQueryInformationProcess|OutputDebugString[AW]?)$/, "Checks whether it’s being debugged", "info"],
  [/^(AdjustTokenPrivileges|OpenProcessToken|LookupPrivilegeValue[AW]?)$/, "Changes its own privileges", "info"],
  [/^(CryptEncrypt|BCryptEncrypt|CryptGenKey)$/, "Encrypts data", "info"],
  [/^(WinExec|ShellExecute(Ex)?[AW]?|CreateProcess[AW]?)$/, "Can start other programs", "info"],
  [/^(RegSetValueEx[AW]?|RegCreateKeyEx[AW]?)$/, "Writes to the registry", "info"],
  [/^(BitBlt|GetDesktopWindow)$/, "Can capture the screen (any app that draws uses some of these)", "info"],
  [/^(IsUserAnAdmin|ShellExecuteEx[AW]?)$/, "", "info"],
];

// ───────── inspect ─────────
async function inspect(path: string) {
  const st = statSync(path);
  if (!st.isFile()) throw new Error("That isn’t a file.");
  const name = basename(path);
  const b = readHead(path, MAX_READ);
  const kind = b.readUInt16LE(0) === 0x5a4d ? "pe" : b.readUInt32LE(0) === 0xe011cfd0 ? "cfb" : "other";
  if (kind === "other") throw new Error("This isn’t a Windows program (EXE or DLL) or an MSI package.");
  const pe = kind === "pe" ? parsePE(b, st.size) : null;
  if (kind === "pe" && !pe) throw new Error("It starts like a Windows program but its headers are damaged.");
  let msi: Record<string, string> = {};
  let signature: (Signature & { error?: string }) | null = null;
  let os: { status: string; message: string } | null = null;
  if (pe?.cert) {
    try { const p7 = certTable(path, pe.cert.at, pe.cert.size); if (p7) signature = parseSignature(p7, peHashFn(path, pe)); }
    catch (e) { signature = { error: `The signature is damaged: ${(e as Error).message}` } as Signature & { error: string }; }
  }
  if (kind === "cfb") {
    const s = cfbStreams(path, ["\u0005SummaryInformation", "\u0005DigitalSignature"]);
    if (s["\u0005SummaryInformation"]) msi = summaryInfo(s["\u0005SummaryInformation"]);
    if (s["\u0005DigitalSignature"]) { try { signature = parseSignature(s["\u0005DigitalSignature"]); } catch (e) { signature = { error: `The signature is damaged: ${(e as Error).message}` } as Signature & { error: string }; } }
  }
  if (WIN) os = await windowsVerdict(path);
  const tags = detect(b, pe, name);
  if (kind === "cfb" && /wix|windows installer xml/i.test(msi["Made with"] ?? "")) tags.push({ kind: "installer", name: "Made with WiX", note: msi["Made with"]! });
  const skip: [number, number] | null = pe?.cert ? [pe.cert.at, pe.cert.at + pe.cert.size] : null;
  const str = strings(b, skip);
  const fnNames = (pe?.imports ?? []).flatMap((i) => i.funcs);
  const notable: { what: string; level: "watch" | "info"; funcs: string[] }[] = [];
  // Go programs list many system functions their runtime may never call
  const goish = tags.some((t) => t.name.startsWith("Go"));
  for (const [re, what, level] of NOTABLE) { if (!what) continue; const fs = [...new Set(fnNames.filter((f) => re.test(f)))]; if (fs.length) notable.push({ what, level: goish ? "info" : level, funcs: fs }); }
  const manifestLevel = /requestedExecutionLevel[^>]*level\s*=\s*["']([^"']+)/i.exec(pe?.res.manifest ?? "")?.[1] ?? "";
  const h = await hashes(path);
  return {
    path, name, shownPath: shown(path), size: st.size, kind: kind === "cfb" ? "msi" : pe!.dll ? "dll" : "exe", truncated: st.size > MAX_READ,
    pe: pe ? {
      machine: pe.machine, is64: pe.is64, dll: pe.dll, subsystem: pe.subsystem, built: pe.stamp, linker: pe.linker, aslr: pe.aslr, dep: pe.dep, cfg: pe.cfg,
      sections: pe.sections.map((s) => ({ name: s.name, size: s.rawSize, vsize: s.vsize, entropy: s.entropy, exec: !!(s.flags & 0x20000000), write: !!(s.flags & 0x80000000) })),
      imports: pe.imports.map((i) => ({ dll: i.dll, count: i.funcs.length, funcs: i.funcs.slice(0, 400) })), exportName: pe.exportName, exports: pe.exports.slice(0, 300), exportCount: pe.exports.length,
      version: pe.res.version, admin: manifestLevel, overlay: pe.overlay, pdb: pe.pdb, dotnet: pe.dotnet,
    } : null,
    msi, signature, os, tags, notable, strings: str, hashes: h,
    extract: extractorFor(tags),
  };
}

async function windowsVerdict(path: string) {
  try {
    const p = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "$s = Get-AuthenticodeSignature -LiteralPath $env:EXE_PATH; [pscustomobject]@{ status = [string]$s.Status; message = [string]$s.StatusMessage } | ConvertTo-Json -Compress"], { env: { ...process.env, EXE_PATH: path }, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const t = setTimeout(() => p.kill(), 20000);
    const out = await new Response(p.stdout).text();
    clearTimeout(t);
    const j = JSON.parse(out.trim());
    return { status: String(j.status ?? ""), message: String(j.message ?? "") };
  } catch {
    return null;
  }
}

// ───────── extracting, with tools fetched from their official releases (pinned SHA-256) ─────────
type Tool = { url: string; sha256: string; file: string };
const SEVENZIP: Record<string, Tool[]> = {
  "win32-x64": [{ url: "https://github.com/ip7z/7zip/releases/download/26.06/7zr.exe", sha256: "e80db2dad715a6c5adabe292d31ed54e11f4e9b99ca349827b50573b175891bc", file: "7zr.exe" }, { url: "https://github.com/ip7z/7zip/releases/download/26.06/7z2606-x64.exe", sha256: "9b697f65ecc2d9b0152f5ee96d72dde522a7827690349d9307935dacf40f42ec", file: "7z-setup.exe" }],
  "win32-arm64": [{ url: "https://github.com/ip7z/7zip/releases/download/26.06/7zr.exe", sha256: "e80db2dad715a6c5adabe292d31ed54e11f4e9b99ca349827b50573b175891bc", file: "7zr.exe" }, { url: "https://github.com/ip7z/7zip/releases/download/26.06/7z2606-arm64.exe", sha256: "036a00d478ef81f4b4b85fb37b0f934d558341f3f51aa7d36d2a26454740e625", file: "7z-setup.exe" }],
  darwin: [{ url: "https://github.com/ip7z/7zip/releases/download/26.06/7z2606-mac.tar.xz", sha256: "b6f17920b4240940461dac8ef4009891881ac44d2a5ead625ede2ec8472185dd", file: "7z.tar.xz" }],
  "linux-x64": [{ url: "https://github.com/ip7z/7zip/releases/download/26.06/7z2606-linux-x64.tar.xz", sha256: "2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e", file: "7z.tar.xz" }],
  "linux-arm64": [{ url: "https://github.com/ip7z/7zip/releases/download/26.06/7z2606-linux-arm64.tar.xz", sha256: "edcc408aacce77da5223728f2eceb5e9f6dc713b8a9df934ad21e2a7f7560627", file: "7z.tar.xz" }],
};
const INNO: Record<string, Tool> = {
  win32: { url: "https://github.com/dscharrer/innoextract/releases/download/1.9/innoextract-1.9-windows.zip", sha256: "6989342c9b026a00a72a38f23b62a8e6a22cc5de69805cf47d68ac2fec993065", file: "innoextract.zip" },
  "linux-x64": { url: "https://github.com/dscharrer/innoextract/releases/download/1.9/innoextract-1.9-linux.tar.xz", sha256: "008efe5011476ccc4aae17c3e22038b5a1bc5c7aad2b9d4d869537bf3874d21f", file: "innoextract.tar.xz" },
};
const plat = WIN ? `win32-${ARM ? "arm64" : "x64"}` : MAC ? "darwin" : `linux-${ARM ? "arm64" : "x64"}`;
const TOOLS = join(DATA, "tools");
function extractorFor(tags: Tag[]) {
  const t = tags.find((x) => x.extract);
  if (!t) return null;
  if (t.extract === "inno" && !INNO[WIN ? "win32" : plat] && !Bun.which("innoextract")) return { tool: "inno", available: false, note: MAC ? "Unpacking Inno Setup on a Mac needs innoextract (Homebrew: brew install innoextract)." : "There’s no innoextract build for this computer." };
  return { tool: t.extract!, available: true, note: t.extract === "inno" ? "Unpacks with innoextract 1.9." : "Unpacks with 7-Zip 26.06." };
}
async function fetchTool(t: Tool, dir: string) {
  const dest = join(dir, t.file);
  if (existsSync(dest) && createHash("sha256").update(await Bun.file(dest).bytes()).digest("hex") === t.sha256) return dest;
  const res = await fetch(t.url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`Couldn’t download the extractor (${res.status}).`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== t.sha256) throw new Error("The extractor that downloaded doesn’t match the one this App trusts, so it wasn’t used.");
  mkdirSync(dir, { recursive: true });
  writeFileSync(dest + ".part", bytes);
  renameSync(dest + ".part", dest);
  return dest;
}
async function run(cmd: string[], cwd?: string, onLine?: (l: string) => void): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  let out = "";
  const read = async (s: ReadableStream<Uint8Array>) => { const d = new TextDecoder(); let tail = ""; for await (const c of s) { const t = d.decode(c, { stream: true }); out += t; if (out.length > 200000) out = out.slice(-100000); tail += t; const ls = tail.split(/[\r\n\b]+/); tail = ls.pop() ?? ""; for (const l of ls) onLine?.(l); } };
  await Promise.all([read(p.stdout), read(p.stderr)]);
  return { code: await p.exited, out };
}
async function sevenZip(): Promise<string> {
  const dir = join(TOOLS, "7zip-26.06");
  const want = WIN ? join(dir, "7z.exe") : join(dir, "7zz");
  if (existsSync(want)) return want;
  const list = SEVENZIP[plat];
  if (!list) throw new Error("There’s no 7-Zip build for this computer.");
  const got = await Promise.all(list.map((t) => fetchTool(t, join(TOOLS, "downloads"))));
  mkdirSync(dir, { recursive: true });
  if (WIN) { const r = await run([got[0]!, "x", "-y", `-o${dir}`, got[1]!, "7z.exe", "7z.dll", "License.txt"]); if (r.code !== 0) throw new Error("Couldn’t set up 7-Zip."); }
  else { const r = await run(["tar", "-xJf", got[0]!, "-C", dir]); if (r.code !== 0 || !existsSync(want)) throw new Error("Couldn’t set up 7-Zip."); chmodSync(want, 0o755); }
  return want;
}
async function innoextract(): Promise<string> {
  const onPath = Bun.which("innoextract");
  const key = WIN ? "win32" : plat;
  const t = INNO[key];
  if (!t) { if (onPath) return onPath; throw new Error(MAC ? "Unpacking Inno Setup on a Mac needs innoextract (Homebrew: brew install innoextract)." : "There’s no innoextract build for this computer."); }
  const dir = join(TOOLS, "innoextract-1.9");
  const want = WIN ? join(dir, "innoextract.exe") : join(dir, "innoextract-1.9-linux", "bin", "amd64", "innoextract");
  if (existsSync(want)) return want;
  const got = await fetchTool(t, join(TOOLS, "downloads"));
  mkdirSync(dir, { recursive: true });
  if (WIN) { const r = await run(["tar", "-xf", got, "-C", dir]); if (r.code !== 0) throw new Error("Couldn’t set up innoextract."); }
  else { const r = await run(["tar", "-xJf", got, "-C", dir]); if (r.code !== 0) throw new Error("Couldn’t set up innoextract."); chmodSync(want, 0o755); }
  if (!existsSync(want)) throw new Error("Couldn’t set up innoextract.");
  return want;
}

type Job = { path: string; out: string; percent: number | null; files: number; current: string; finished: boolean; error: string };
let job: Job | null = null;
async function extract(path: string) {
  if (job && !job.finished) throw new Error("It’s already unpacking.");
  const r = await inspect(path);
  const ex = r.extract;
  if (!ex?.available) throw new Error(ex?.note ?? "There’s no safe way to unpack this one.");
  const stem = basename(path, extname(path));
  let out = join(dirname(path), `${stem} (unpacked)`);
  for (let n = 2; existsSync(out); n++) out = join(dirname(path), `${stem} (unpacked ${n})`);
  const j: Job = (job = { path, out, percent: ex.tool === "7z" ? 0 : null, files: 0, current: "Getting the extractor…", finished: false, error: "" });
  (async () => {
    try {
      if (ex.tool === "7z") {
        const bin = await sevenZip();
        j.current = "";
        mkdirSync(out, { recursive: true });
        const res = await run([bin, "x", "-y", "-bsp1", "-bb1", `-o${out}`, path], undefined, (l) => {
          const m = /(\d+)%\s*(\d+)?\s*-?\s*(.*)$/.exec(l.trim());
          if (m) { j.percent = Number(m[1]); if (m[3]) j.current = m[3]; }
          if (/^- /.test(l)) { j.files++; j.current = l.slice(2); }
        });
        if (res.code !== 0 && res.code !== 1) j.error = /Can not open the file as archive|Cannot open the file as archive/i.test(res.out) ? "7-Zip can’t open this one as an archive." : `7-Zip stopped: ${res.out.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" ")}`;
        // an MSI's files sit in cabinets among its tables: unpack those, and keep the tables in a folder of their own
        if (!j.error && r.kind === "msi") {
          const streams = join(out, "MSI tables and streams");
          mkdirSync(streams, { recursive: true });
          for (const n of readdirSync(out)) if (n !== basename(streams)) renameSync(join(out, n), join(streams, n));
          const cabs = readdirSync(streams).filter((n) => /\.cab$/i.test(n));
          j.files = 0;
          for (const c of cabs) {
            j.current = c;
            const rc = await run([bin, "x", "-y", "-bb1", `-o${out}`, join(streams, c)], undefined, (l) => { if (/^- /.test(l)) { j.files++; j.current = l.slice(2); } });
            if (rc.code !== 0 && rc.code !== 1) j.error = `7-Zip couldn’t unpack ${c}.`;
          }
          if (!cabs.length) j.files = readdirSync(streams).length;
          // name the files as the package does (File table), where they're still under their internal ids
          const real = msiFileNames(path);
          const taken = new Set(readdirSync(out).map((n) => n.toLowerCase()));
          for (const n of readdirSync(out)) {
            const to = real.get(n);
            if (!to || to === n || /[\\/:*?"<>|]/.test(to) || taken.has(to.toLowerCase())) continue;
            renameSync(join(out, n), join(out, to));
            taken.add(to.toLowerCase());
          }
        }
        j.percent = 100;
      } else {
        const bin = await innoextract();
        j.current = "";
        mkdirSync(out, { recursive: true });
        const res = await run([bin, "-e", "-d", out, "--progress=off", "--color=off", path], undefined, (l) => { const m = /^ - "(.+?)"/.exec(l.trim().replace(/^-/, " -")) ?? /^\s*-\s+"?(.+?)"?\s*(\[|$)/.exec(l); if (m) { j.files++; j.current = m[1]!; } });
        if (res.code !== 0) j.error = /not a supported Inno Setup installer|Not a supported/i.test(res.out) ? "innoextract 1.9 doesn’t know this Inno Setup version." : `innoextract stopped: ${res.out.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" ")}`;
      }
      if (!j.files) { try { j.files = (readdirSync(out, { recursive: true }) as string[]).length; } catch {} }
    } catch (e) {
      j.error = (e as Error).message;
    } finally {
      j.current = "";
      j.finished = true;
    }
  })();
  return { started: true, out: shown(out) };
}

function reveal(path: string) {
  if (!existsSync(path)) throw new Error("That folder isn’t there anymore.");
  Bun.spawn(WIN ? ["explorer.exe", path] : MAC ? ["open", path] : ["xdg-open", path], { stdout: "ignore", stderr: "ignore" });
  return { ok: true };
}

Bun.serve({
  port: Number(process.env.PORT) || 0,
  hostname: "127.0.0.1",
  idleTimeout: 180,
  async fetch(req) {
    if (!TOKEN || req.headers.get("x-stella-helper-token") !== TOKEN) return new Response("forbidden", { status: 403 });
    const url = new URL(req.url);
    try {
      if (url.pathname === "/ok") return Response.json({ ok: true, version: 1 });
      const body = (req.method === "POST" ? await req.json().catch(() => ({})) : {}) as { path?: string };
      if (url.pathname === "/inspect") { if (typeof body.path !== "string") throw new Error("No file given."); return Response.json(await inspect(body.path)); }
      if (url.pathname === "/extract") { if (typeof body.path !== "string") throw new Error("No file given."); return Response.json(await extract(body.path)); }
      if (url.pathname === "/progress") return Response.json(job ? { ...job, outShown: shown(job.out) } : null);
      if (url.pathname === "/reveal") { if (typeof body.path !== "string") throw new Error("No folder."); return Response.json(reveal(body.path)); }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      return Response.json({ error: code === "ENOENT" ? "It isn’t there anymore." : code === "EACCES" || code === "EPERM" ? "The system won’t let Stella read it." : (error as Error)?.message || String(error) });
    }
    return new Response("not found", { status: 404 });
  },
});