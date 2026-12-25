---
name: baku
description: Create, edit, animate or render Blender scenes and 3D assets. Prefer Baku (ba) for headless Blender on Windows x64, Apple silicon and glibc Linux x86_64; use standard Blender for Python, add-ons, the UI or unsupported platforms.
---

Baku runs its own headless Blender on Windows x64, Apple silicon Macs and glibc Linux x86_64. The stable Blender build uses Psychoscript (bpy-style JavaScript), not Python. Keep existing pipelines intact: use standard Blender for scripts that require Python, add-ons, interactive work, specific Blender versions or features Baku doesn't support.

## Choose and set up one tool

Check what's installed first. Install only the tool needed for the task, with permission. Don't replace another installation.

- **Baku:** Before starting, run the [official installer](https://github.com/anomalyco/baku) once in a fresh temporary directory. Use stable for new installs and keep the installed channel on updates. It verifies the release signature and checksum, skips a current build and keeps the previous version. Don't update during any session (even another task's), or again during this task. If updating fails, use the installed build. Resolve its executable once and use that full path as `ba` throughout the task, not a moving link.

  **Windows x64:** Use the helper beside this skill from Stella's background shell. It runs the signed-release installer in hidden PowerShell without elevation or PATH changes. It builds a temporary .NET launcher so the daemon's renderer inherits a hidden console and private desktop, and keeps sockets under a short fixed runtime path. Verification requires OpenSSH 8.1+ or OpenSSL 3 (Git for Windows includes both).

  ```sh
  helper="$HOME/.stella/skills/baku/windows.mjs"
  task=$(bun "$helper" setup) && bun "$helper" "$task" --version
  ```

  Keep the printed guide path and the value of `task` across shell calls (`echo "$task"` to see it). Substitute `bun "$helper" "$task"` for **every** `ba` below, including shutdown. Never launch `ba.exe`, `ba.cmd` or `ba update` directly: a detached renderer can flash a terminal. If setup is blocked, don't bypass security controls; use standard Blender instead. Use a short unique session name (e.g. 8 random hex digits) and absolute Windows paths. Try `--preset workbench` for a GPU preview; for CPU rendering use `--engine CYCLES --device CPU`. After shutdown, remove only the temporary folder returned by setup.

  **Apple silicon / Linux x86_64:** Linux also needs `zstd` and Blender's graphics libraries. Skip the installer if `pgrep -x ba-daemon` finds a session. Resolve with `readlink -f ~/.local/bin/ba` after setup.

  ```sh
  curl -fsSL https://anoma.ly/release/baku/cli/stable/install -o install-baku.sh &&
    BAKU_CHANNEL="$(sed -n 's/.*"channel":"\([a-z]*\)".*/\1/p' ~/.local/share/baku/install.json 2>/dev/null)" sh install-baku.sh
  ```

- **Standard Blender:** Check `blender --version` or the executable inside the installed app (on macOS, `/Applications/Blender.app/Contents/MacOS/Blender`). If missing, get a compatible build from [Blender](https://www.blender.org/download/) or the system package manager. Prefer an official portable archive when you need a separate version or lack admin access. Verify the version before running the project.

## Work in Baku

Read the matching guide, `skills/baku/SKILL.md` in the resolved version's folder. Resolve its references beside that file. Use `ba guide` if it's unavailable and `ba describe <command>` for exact arguments. Commands change between releases, so follow the guide where it differs from this file. Use Stella's shell and image reader in place of the guide's example tools.

Start `ba --session <unique-name> session.ping` for this task. Reuse that session across edits: open or reset once, run `ba --session <unique-name> script --root <absolute-work-folder> <script-file>`, save a separate `.blend`, render and inspect the image. Save before closing. Always run `ba --session <unique-name> session.shutdown` when finished, including after errors, to free GPU memory.
