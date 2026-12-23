#!/usr/bin/env python3
"""Facts of stella-engine binaries for comparing builds: compare-engines.py <file> [<file>]. Needs llvm-readobj/readelf."""
import re, subprocess, sys, struct, hashlib

def run(*a):
    return subprocess.run(a, capture_output=True, text=True, errors="replace").stdout

def facts(path):
    data = open(path, "rb").read()
    f = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    if data[:4] == b"\x7fELF":
        d = run("readelf", "-dW", path)
        f["needed"] = re.findall(r"\(NEEDED\).*\[(.*)\]", d)
        f["runpath"] = re.findall(r"\((?:RUNPATH|RPATH)\).*\[(.*)\]", d)
        f["flags"] = re.findall(r"\((?:FLAGS|FLAGS_1)\)\s+(.*)", d)
        v = run("readelf", "-VW", path)
        for lib in ("GLIBC", "GLIBCXX", "GCC", "CXXABI"):
            n = sorted({tuple(int(x) for x in s.split(".")) for s in re.findall(r"Name: %s_([0-9.]+)" % lib, v)})
            f["newest " + lib] = ".".join(map(str, n[-1])) if n else None
        dyn = run("readelf", "--dyn-syms", "-W", path).splitlines()
        syms = [l.split() for l in dyn if re.match(r"\s*\d+:", l)]
        f["dynamic imports"] = sorted({s[7].split("@")[0] for s in syms if len(s) > 7 and s[6] == "UND"})
        f["dynamic exports"] = sorted({s[7].split("@")[0] for s in syms if len(s) > 7 and s[6] != "UND"})
        f["interp"] = re.findall(r"interpreter: (.*)\]", run("readelf", "-lW", path))
        s = run("readelf", "-SW", path)
        f["sections"] = {m[0]: int(m[1], 16) for m in re.findall(r"\] (\S+)\s+\S+\s+[0-9a-f]+ [0-9a-f]+ ([0-9a-f]+)", s)}
        f["comment"] = [l.strip() for l in run("readelf", "-p", ".comment", path).splitlines() if "]" in l]
    else:
        h = run("llvm-readobj", "--file-headers", path)
        for k in ("Machine", "TimeDateStamp", "MajorLinkerVersion", "MinorLinkerVersion", "MajorOperatingSystemVersion", "MajorSubsystemVersion", "MinorSubsystemVersion", "Subsystem", "SizeOfStackReserve", "SizeOfStackCommit", "SizeOfHeapReserve", "ImageBase"):
            m = re.search(r"\b%s: (.*)" % k, h)
            f[k] = m and m[1]
        m = re.search(r"Characteristics \[ \(0x[0-9A-F]+\)\n((?:\s+IMAGE_DLL.*\n)+)", h)
        f["dll characteristics"] = re.findall(r"(IMAGE_DLL\w+)", h)
        s = run("llvm-readobj", "--sections", path)
        f["sections"] = {a: int(b, 16) for a, b in re.findall(r"Name: (\S+) .*?\n\s+VirtualSize: (0x[0-9A-F]+)", s)}
        im = run("llvm-readobj", "--coff-imports", path)
        f["imports"] = {}
        for block in re.split(r"\n(?=(?:Delay)?Import \{)", im):
            n = re.search(r"Name: (.*)", block)
            if n:
                f["imports"].setdefault(("delay " if block.startswith("Delay") else "") + n[1].lower(), []).extend(re.findall(r"Symbol: (\S*)", block))
        f["resources"] = [l.strip() for l in run("llvm-readobj", "--coff-resources", path).splitlines() if re.search(r"Type:|Total Number", l)]
        f["load config"] = [l.strip() for l in run("llvm-readobj", "--coff-load-config", path).splitlines() if re.search(r"GuardFlags|IMAGE_GUARD|CF_|SecurityCookie|CETCompat|Dependent", l)][:12]
        f["debug directory"] = re.findall(r"Type: (\w+) \(", run("llvm-readobj", "--coff-debug-directory", path))
        f["exports"] = re.findall(r"Name: (\S+)", run("llvm-readobj", "--coff-exports", path))
        m = re.search(r"<assembly.*?</assembly>", data.decode("latin1"), re.S)
        f["manifest text"] = m and m[0][:1500]
    return f

def short(v):
    s = repr(v)
    return s if len(s) < 900 else s[:900] + "…(%d)" % len(v)

a = facts(sys.argv[1])
if len(sys.argv) == 2:
    for k, v in a.items(): print(f"{k}: {short(v)}")
    sys.exit()
b = facts(sys.argv[2])
for k in a:
    x, y = a[k], b.get(k)
    if x == y:
        print(f"= {k}: {short(x)}")
    elif isinstance(x, list) and isinstance(y, list):
        print(f"~ {k}: {len(x)} vs {len(y)}; only first {short([i for i in x if i not in y])}; only second {short([i for i in y if i not in x])}")
    elif isinstance(x, dict) and isinstance(y, dict):
        for n in sorted(set(x) | set(y)):
            p, q = x.get(n), y.get(n)
            if p == q: continue
            if isinstance(p, list) and isinstance(q, list):
                print(f"~ {k}[{n}]: only first {short(sorted(set(p)-set(q)))}; only second {short(sorted(set(q)-set(p)))}")
            else: print(f"~ {k}[{n}]: {short(p)} vs {short(q)}")
    else:
        print(f"~ {k}: {short(x)} vs {short(y)}")