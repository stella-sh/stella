"""Fail when a Windows stella-engine.exe imports a DLL outside the audited set every supported Windows has.

The launcher installs only stella-engine.exe, and the Windows loader refuses to start a program
whose import table names a missing DLL, before any of its code runs. So the engine's hard imports
must all ship in every supported Windows 10/11, N editions included: no Visual C++ redistributable
(the C runtime is linked in), no Media Foundation (Windows N lacks it; capture.rs loads it when a
recording starts), no WebView2Loader.dll or other app-local DLL. A new import fails this check until
someone confirms it is part of every such Windows and adds it to INBOX. Delay-loaded DLLs are listed
but allowed: the loader doesn't need them to start the program.

Usage: python windows-imports.py <stella-engine.exe>...   (standard library only; any OS)
"""

import struct
import sys

# Lower-case names; audited as inbox system DLLs of Windows 10 and 11, x64 and arm64, N editions included.
INBOX = {
    "advapi32.dll", "bcrypt.dll", "bcryptprimitives.dll", "combase.dll", "comctl32.dll", "crypt32.dll",
    "d3d11.dll", "dwmapi.dll", "dwrite.dll", "dxgi.dll", "gdi32.dll", "imm32.dll", "iphlpapi.dll",
    "kernel32.dll", "ntdll.dll", "ole32.dll", "oleaut32.dll", "setupapi.dll", "shell32.dll", "shlwapi.dll",
    "uiautomationcore.dll", "user32.dll", "uxtheme.dll", "ws2_32.dll",
    "api-ms-win-core-path-l1-1-0.dll", "api-ms-win-core-synch-l1-2-0.dll", "api-ms-win-core-winrt-error-l1-1-0.dll",
    "api-ms-win-core-winrt-l1-1-0.dll", "api-ms-win-shcore-scaling-l1-1-1.dll",
}


def imports(path):
    data = open(path, "rb").read()
    pe = struct.unpack_from("<I", data, 0x3C)[0]
    if data[pe : pe + 4] != b"PE\0\0":
        raise SystemExit(f"{path}: not a PE file")
    sections = struct.unpack_from("<H", data, pe + 6)[0]
    optional_size = struct.unpack_from("<H", data, pe + 20)[0]
    optional = pe + 24
    magic = struct.unpack_from("<H", data, optional)[0]
    directories = optional + (112 if magic == 0x20B else 96)
    table = optional + optional_size
    spans = [struct.unpack_from("<IIII", data, table + 40 * i + 8) for i in range(sections)]

    def offset(rva):
        for size, address, raw_size, raw in spans:
            if address <= rva < address + max(size, raw_size):
                return rva - address + raw
        raise SystemExit(f"{path}: RVA {rva:#x} is outside every section")

    def name(rva):
        at = offset(rva)
        return data[at : data.index(b"\0", at)].decode("ascii")

    found = []
    import_rva = struct.unpack_from("<I", data, directories + 8)[0]
    if import_rva:
        at = offset(import_rva)
        while True:
            entry = struct.unpack_from("<IIIII", data, at)
            if not any(entry):
                break
            found.append(name(entry[3]))
            at += 20
    delay_rva = struct.unpack_from("<I", data, directories + 13 * 8)[0]
    if delay_rva:
        at = offset(delay_rva)
        while True:
            entry = struct.unpack_from("<8I", data, at)
            if not any(entry):
                break
            found.append(name(entry[1]) + " (delay-load)")
            at += 32
    return found


def main(paths):
    failed = False
    for path in paths:
        names = imports(path)
        print(f"{path}: {', '.join(names)}")
        for dll in names:
            if " " not in dll and dll.lower() not in INBOX:
                print(
                    f"::error::{path} imports {dll}, which isn't in the audited set every supported Windows has; "
                    "a Windows without it can't start the engine. Load it on demand, or confirm it ships in every "
                    "supported Windows (N editions too) and add it to INBOX in this script."
                )
                failed = True
    if failed:
        sys.exit(1)
    print("Every import ships in every supported Windows.")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    main(sys.argv[1:])
