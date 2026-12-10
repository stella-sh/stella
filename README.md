# Stella

https://github.com/user-attachments/assets/15f8981d-3a6d-4248-a0aa-d359e83483a3

A personal AI assistant you talk to in one chat, working on your computers, in the cloud and on your phone.

[Download and get started](https://stella.sh).

## It changes itself

Stella's desktop app runs from its own source code, and Stella can change any part of it when you ask: the interface, the runtime its agents and tools run in, the desktop shell, even its own instructions.
This isn't a plugin or extension system that opens up a few chosen parts. The whole app is open to change, and you only have to describe what you want.

A task writes the change as a draft and checks it, then Stella puts it in for you:

- **Most changes go in live.** Interface changes swap into the open window in under a second, without losing your place. Built-in tool changes swap into the running runtime, and desktop shell changes do too when they can.
- **The rest restart by themselves.** When a change needs a runtime restart or an app relaunch, Stella does it once you step away, never mid-reply. Running tasks carry on and the window comes back where you were.
- **Undo is on every change.** An interface change that breaks something takes itself back.

Automatic updates are on by default; turn them off and changes wait for the Update button.

## Features

- **Computer and browser use.** Works with your apps, files and browser.
- **Your devices or the cloud.** Run work on any of your connected computers or in the cloud.
- **It can change itself.** Ask and Stella rewrites its own app. No plugins, no limits on what you can change.
- **One chat.** Keep talking in the same conversation across your devices.
- **Scheduling.** Set reminders, recurring tasks and checks that run for you.
- **Connectors.** Connect your services or add any MCP server.
- **Mobile.** iOS and Android apps, with self-hosted server support too; see the guide below for required app versions.
- **Your engine and models.** Runs on Stella's own runtime (pi) or Claude Code, with ChatGPT sign-in, provider API keys and local models also supported.
- **Open source.** MIT licensed.

## Self-hosting

Run your own Stella server on your own Cloudflare account.
Your conversations, files, memory and settings stay there.

The simplest way: give your AI agent this link and ask it to do the setup:

**https://stella.sh/self-host.md**

You need a Cloudflare account on Workers Paid ($5/month plus usage) and your own Claude or ChatGPT subscription for models.
The guide covers setup, connecting your apps, required app versions and updates.
For the manual reference, see [SELF_HOSTING.md](SELF_HOSTING.md).

## License

[MIT](LICENSE).

## Credits

Record screen's capture builder (keyframes, marks, auto-crop and contact sheets) is adapted from [Scrawl](https://github.com/kitlangton/scrawl) by Kit Langton, under the MIT license ([notice](packages/native/show/LICENSE-scrawl)).

Linux computer use (reading and acting on apps through AT-SPI, matching a window's accessibility root by process and title, window-relative coordinates, per-window Hyprland capture, the wlr virtual pointer for foreground input, and which toolkits and compositors drop which background input) follows [Cua](https://github.com/trycua/cua)'s Linux driver by Cua AI, Inc., under the MIT license ([notice](packages/runtime/kernel/computer-use/linux/LICENSE-cua)).
