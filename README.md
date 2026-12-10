# Stella

https://github.com/user-attachments/assets/15f8981d-3a6d-4248-a0aa-d359e83483a3

Stella is an open-source personal AI assistant for Mac, Windows and Linux, with apps for iPhone, iPad and Android.
You talk to it in one ongoing chat, and it does the work: it uses your computer and browser, works with your files, makes documents and small apps, runs schedules, and keeps several tasks going in the background while you keep talking.
It's free on your own AI: the Claude, ChatGPT or Gemini plan you already have, your own API keys, a local model, or a free option such as OpenRouter's free models or a free Gemini key from Google. The desktop app can change any part of itself when you ask.
[Stella Cloud](https://stella.sh/pricing) ($20/month) keeps tasks and schedules running in the cloud with your computer off, on your own AI, and adds 200 GB of Drive, live voice, and images, video, music and 3D.

[Download and get started](https://stella.sh).

## Try it

Download Stella from [stella.sh/download](https://stella.sh/download), or install it from a terminal:

```sh
# Mac or Linux
curl -fsSL https://stella.sh/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://stella.sh/install.ps1 | iex
```

The desktop app works without an account. Sign in to use the same chat on your phone and the web, and to share what Stella makes.

Each example below is a screenshot of the Stella app on a test account, with the message to send if you want to try it yourself.

## It changes itself

Stella's desktop app runs from its own source code, and Stella can change any part of it when you ask: the interface, the runtime its agents and tools run in, the desktop shell, even its own instructions.
This isn't a plugin or extension system that opens up a few chosen parts. The whole app is open to change, and you only have to describe what you want.

<p align="center">
  <img src=".github/assets/readme/self-change.png" width="820" alt="Stella's chat: the message &quot;Change your own app: make my message bubbles and the send button deep green instead of blue.&quot;, Stella's reply that it's done, and a card titled &quot;Deep green user bubbles and send button&quot; with an Undo button. The message bubble and the send button are now deep green.">
</p>

Above, one message changed the colour of the app's own message bubbles and send button.
A task edited the interface code, checked it, and the change swapped into the open window while the conversation stayed where it was, with Undo on the card.

A task writes each change as a draft and checks it, then Stella puts it in for you:

- **Most changes go in live.** Interface changes swap into the open window in under a second, without losing your place. Built-in tool changes swap into the running runtime, and desktop shell changes do too when they can.
- **The rest restart by themselves.** When a change needs a runtime restart or an app relaunch, Stella does it once you step away, never mid-reply. Running tasks carry on and the window comes back where you were.
- **Undo is on every change.** An interface change that breaks something takes itself back.

Automatic updates are on by default; turn them off and changes wait for the Update button.
Your changes reach your other computers with one Update, and when a new Stella version overlaps them, Stella merges the two before installing.

**Try it:** in the desktop app, send *"Make my message bubbles and the send button deep green instead of blue."* To go back, press Undo on the card.

## It makes apps you keep and share

For a tool, tracker, report or small game, Stella builds a view: a native mini-app it draws itself, live in the chat.
Ask for an app and it is kept in your Apps, on your computer, the web and your phone, and what you enter in it stays in sync between them.

<p align="center">
  <img src=".github/assets/readme/app-share.png" width="560" alt="A Stella App called Dinner bill splitter, open over the chat: bill total $84.50, an 18% tip, 3 people, and $33.24 each. Its Share menu is open with Copy link, Open in browser and Stop sharing.">
  <img src=".github/assets/readme/app-shared-phone.png" width="184" alt="The same Dinner bill splitter opened from its public link in a phone browser, with Made with Stella and a Make your own button at the bottom.">
</p>

This bill splitter came from one message and was ready in about a minute and a half.
Share › Copy public link puts it on stellashare.app, where it opens in any browser with no account (right: the same link on a phone). Stop sharing turns the link off at once, and shared links are kept out of search engines.

**Try it:** send *"Make me a small app to split a dinner bill: total, tip percent, number of people, and what each person pays."* Open it from the row under the message box, then press Share › Copy public link.

## It runs on your own AI

Stella is the app and it's free; the thinking comes from a model you choose, and you can mix them per chat:

- **Claude** (Pro, Max, or a Team or Enterprise seat), through Claude Code, Anthropic's own tool. Stella installs it in one click if it's missing.
- **ChatGPT** (Plus, Pro and other ChatGPT plans): sign in with ChatGPT.
- **Gemini**: sign in with your Google account on the desktop app. Google's free plan works too (Gemini 4 Hydrogen, with a weekly limit Google sets).
- **Your own API keys**: Anthropic, OpenAI, Google, xAI, OpenRouter and more, from the model picker.
- **Free options**: OpenRouter's free models (a free key, about 50 requests a day), or a free Gemini API key from Google AI Studio (rate-limited, and Google may use what you send to improve its products). These limits are set by OpenRouter and Google and can change.
- **Local models**: Stella uses a local OpenAI-compatible server. Models on Ollama, LM Studio, Jan, llama.cpp's server and vLLM show up in the model picker by themselves; any other server works by entering its address.

<p align="center">
  <img src=".github/assets/readme/your-ai.png" width="820" alt="The Connect your AI card above the message box: ChatGPT, Claude and Gemini buttons for a plan you already pay for, then free options (Gemini with your Google account, OpenRouter, a Google AI Studio key, a local model) and a link to use an API key.">
</p>

Pick a model for each chat from **AI** in the top bar, type @ to send one message to another engine, or tell Stella which model to use for which kind of work and it keeps that as a rule.

**Try it:** press **AI** in the top bar and sign in to the plan you have, or pick a free option. For a local model, start Ollama or LM Studio and pick the model in the same menu.

## On your phone and your computers

Sign in with the same account on your phone and your computers, and the conversation, Files, Schedule, Apps and task activity follow you.
From the phone, Stella can run work on any of your computers that is on; each computer asks once whether your other devices may start tasks on it.

<p align="center">
  <img src=".github/assets/readme/phone-connect.png" width="360" alt="The Connect to Stella App window on the desktop, with iOS and Android tabs and a QR code to get the phone app.">
</p>

**Try it:** in the desktop app, open **Account › Stella on your phone**, scan the code to get the iPhone or Android app, and sign in with the same account.

## Dictation and voice

- **Dictation.** Press the dictation shortcut (tap Option on a Mac, Ctrl+M on Windows and Linux) and talk. In Stella, your words go into the message box; from any other app, the desktop companion opens and sends what you said to Stella. Signed out, speech is transcribed on your computer by default: by Stella's own speech engine on Windows and Linux (a one-time download), and by Apple's on-device speech recognition on a Mac.
- **Read aloud.** Stella can speak its replies, with Stella Cloud.
- **"Hey Stella".** Turn on the wake word in Settings › Audio to start a voice conversation without clicking; it listens on your computer and stays off until you turn it on.
- **Show Stella.** Record your screen while you talk and draw on it (Option+Shift+S on a Mac, Alt+Shift+S on Windows), and Stella watches the recording, hears what you said and sees what you marked.

## Features

- **Computer and browser use.** Works with your apps, files and browser: on macOS it sees the screen and clicks and types, on Windows and on Linux (Hyprland) it works in the background.
- **Your devices or the cloud.** Run work on any of your connected computers, or with Stella Cloud in the cloud, where it keeps going with your computer off.
- **It can change itself.** Ask and Stella rewrites its own app. No plugins, no limits on what you can change.
- **One chat.** Keep talking in the same conversation across your devices, with memory you can read and edit as plain files.
- **Views and Apps.** Reports, trackers, tools and games Stella builds, kept on all your devices and shareable as a link.
- **Documents.** Real Word, Excel and PowerPoint files and PDFs, with a live preview while Stella works.
- **Scheduling.** Set reminders, recurring tasks and checks that run for you.
- **Connectors.** Connect your services or add any MCP server.
- **Dictation and voice.** Dictation from any app and "Hey Stella" for everyone; read-aloud and live voice conversation with Stella Cloud (live voice also works on your own OpenAI or xAI key).
- **Images, video, music and 3D.** Stella makes them with Stella Cloud.
- **Mobile.** iOS and Android apps, with self-hosted server support too; see the guide below for required app versions.
- **Your engine and models.** Runs on Stella's own runtime (pi) or Claude Code, with Claude, ChatGPT and Gemini plans, provider API keys, local models and free options.
- **Open source.** MIT licensed.

Product docs, written for people and for AI assistants answering questions about Stella: [stella.sh/docs.md](https://stella.sh/docs.md).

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