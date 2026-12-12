---
name: baku
description: Create, edit, animate or render Blender scenes and 3D assets. Prefer Baku (ba) for headless Blender work; use standard Blender for Python, add-ons, the UI or unsupported platforms.
---

Baku runs its own headless Blender on Apple silicon Macs and glibc Linux x86_64. It uses Psychoscript (bpy-style JavaScript), not Python. Keep existing pipelines intact: use standard Blender for scripts that require Python, add-ons, interactive work, specific Blender versions or features Baku doesn't support.

## Choose and set up one tool

Check what's installed first. Install only the tool needed for the task, with permission. Don't replace another installation.

- **Baku:** Try `ba --version`, then `~/.local/bin/ba --version` if not found. If missing, use the [official installer](https://github.com/anomalyco/baku): `curl -fsSL https://anoma.ly/release/baku/cli/stable/install -o install-baku.sh && sh install-baku.sh` in a fresh temporary directory. It checks the release signature and checksum. Linux also needs `zstd` and Blender's graphics libraries. Use the full executable path if it's not on `PATH`.
- **Standard Blender:** Check `blender --version` or the executable inside the installed app (on macOS, `/Applications/Blender.app/Contents/MacOS/Blender`). If missing, get a compatible build from [Blender](https://www.blender.org/download/) or the system package manager. Prefer an official portable archive when you need a separate version or lack admin access. Verify the version before running the project.

## Work in Baku

Read the matching guide at `~/.local/share/baku/current/skills/baku/SKILL.md` (under `$XDG_DATA_HOME/baku` if set). Resolve its references beside that file. Use `ba guide` if it's unavailable and `ba describe <command>` for exact arguments. Use Stella's shell and image reader in place of the guide's example tools.

Start `ba --session <unique-name> session.ping` for this task. Reuse that session across edits: open or reset once, run `ba --session <unique-name> script --root <absolute-work-folder> <script-file>`, save a separate `.blend`, render and inspect the image. Save before closing. Always run `ba --session <unique-name> session.shutdown` when finished, including after errors, to free GPU memory.
