import type { AnswerPage } from "@/lib/answers";
import { ENGINES_PATH, ENGINE_INDEX } from "@/lib/engines";

const CHECKED_DEC6 =
  "Checked on 6 December 2026 against each product’s own site, docs and pricing pages, and Stella’s source code. Features, plans and prices change; tell us at stella.sh if something here is out of date.";

const SRC = "https://github.com/stella-sh/stella/blob/master/packages";

const STELLA_SOURCES = {
  dictationShortcut: { label: "Stella source: dictation shortcut and companion", href: `${SRC}/desktop-rune/main/api/dictation.js` },
  dictationRoute: { label: "Stella source: where dictation is transcribed", href: `${SRC}/desktop-rune/ui/features/dictation/services/dictation-transcriber.ts` },
  phonon: { label: "Stella source: Phonon dictation engine", href: "https://github.com/stella-sh/stella/tree/master/packages/desktop-rune/engine/phonon" },
  localServers: { label: "Stella source: local model servers", href: `${SRC}/contracts/local-model.ts` },
};

const enginesOn = (os: string): string => {
  const names = ENGINE_INDEX.filter((engine) => engine.platforms.includes(os)).map((engine) => `${engine.name} (${engine.kind.toLowerCase()})`);
  return names.length ? `Separate downloads, not part of the app: ${names.join(", ")}. See [Stella engines](${ENGINES_PATH}).` : "None";
};

export const LOCAL_ANSWER_PAGES: AnswerPage[] = [
  {
    slug: "wispr-flow-alternative",
    kind: "compare",
    desktopOnly: true,
    queries: [
      "Wispr Flow alternative",
      "free local Wispr Flow alternative",
      "Wispr Flow vs Handy",
      "offline dictation app for Mac, Windows and Linux",
    ],
    metaTitle: "Stella vs Wispr Flow vs Handy: desktop dictation compared by OS",
    metaDescription:
      "Stella’s dictation types only into Stella, not into other apps. Wispr Flow (cloud, Mac, Windows and phones) and Handy (free, offline, Mac, Windows and Linux) type into any app. Sourced, checked 6 December 2026.",
    eyebrow: "Dictation",
    headline: "Stella vs Wispr Flow vs Handy.",
    answer:
      "Stella’s dictation types only into Stella (its own message box, or its desktop companion when you’re in another app), not into other apps, so it is not a Wispr Flow replacement. To have your words typed into any app, pick Handy (free, open source, offline on Mac, Windows and Linux) or Wispr Flow (cloud transcription with clean-up on Mac, Windows, iPhone and Android; free with a weekly limit, Pro $15 a month). What Stella adds is free dictation for talking to an assistant, transcribed on your own computer: on Windows and Linux by its own Phonon engine, and on a Mac with Apple’s on-device speech recognition while you’re signed out.",
    tables: [
      {
        id: "dictation-by-os",
        title: "Dictation by OS",
        columns: ["Stella", "Wispr Flow", "Handy"],
        us: 0,
        rows: [
          {
            label: "Where the words go",
            cells: [
              "Stella’s own message box. In another app, the shortcut opens Stella’s desktop companion and sends what you said to Stella. Never into other apps.",
              "The text field you’re in, in any app",
              "The text field you’re in, in any app",
            ],
          },
          {
            label: "macOS",
            cells: [
              "Yes. Signed out: Apple’s on-device speech recognition. Signed in: Stella’s cloud dictation.",
              "Yes",
              "Yes (Apple silicon and Intel)",
            ],
          },
          {
            label: "Windows",
            cells: [
              "Yes. Signed out or on Free: on your PC, with Stella’s Phonon engine. Paid plans: Stella’s cloud dictation.",
              "Yes",
              "Yes",
            ],
          },
          {
            label: "Linux",
            cells: [
              "Yes, as on Windows",
              "Not listed: Wispr lists Mac, Windows, iPhone, iPad and Android",
              "Yes. On Wayland, bind a desktop shortcut to `handy --toggle-transcription`, and install wtype or dotool so it can type.",
            ],
          },
          {
            label: "Phone",
            cells: [
              "The mic in the Stella app’s message box (iPhone and Android)",
              "The Flow keyboard on iPhone and iPad, a floating bubble on Android",
              "Not listed: Windows, macOS and Linux",
            ],
          },
          {
            label: "Default shortcut",
            cells: [
              "Tap Option on a Mac, Ctrl+M on Windows and Linux; press again to finish",
              "Hold Fn on a Mac (Ctrl+Option without an Apple Fn key), Ctrl+Win on Windows",
              "Option+Space on a Mac; hold or tap, and changeable",
            ],
          },
          {
            label: "Where your audio is transcribed",
            cells: [
              "On your computer when signed out, and on Free on Windows and Linux. Signed in on a Mac, or a paid plan on Windows and Linux, it goes to Stella’s servers for a cloud speech model.",
              "Always in the cloud. Audio is deleted once transcribed unless Dictation cloud storage is on.",
              "On your computer. Optional AI clean-up can use a cloud provider you set up.",
            ],
          },
          {
            label: "Offline",
            cells: [
              "Windows and Linux after a one-time 173 MB model download; a signed-out Mac with Apple’s on-device recognition",
              "No: transcription needs an internet connection",
              "Yes, once a model is downloaded",
            ],
          },
          {
            label: "Price",
            cells: [
              "Dictation is on every plan, Free included. The app is open source (MIT).",
              "Free with a weekly word limit. Pro $15 a month, or $144 a year.",
              "Free and open source (MIT)",
            ],
          },
        ],
        note: "Signed out with your own OpenRouter key added, Stella transcribes with that key instead. Wispr Flow rows come from Wispr’s own help center and pricing page; Handy rows from handy.computer and its GitHub README.",
      },
    ],
    picks: [
      {
        title: "Pick Handy if",
        items: [
          "You want free, offline dictation typed into any app on Mac, Windows or Linux.",
          "You want to choose the speech model yourself (Parakeet, Whisper and others).",
        ],
      },
      {
        title: "Pick Wispr Flow if",
        items: [
          "You want polished text typed into any app on Mac, Windows, iPhone and Android.",
          "Cloud transcription is fine for you.",
        ],
      },
      {
        title: "Pick Stella if",
        items: [
          "What you say is meant for an assistant that then does the work on your computer.",
          "You want that dictation free and transcribed on your own Windows or Linux PC, or on a signed-out Mac.",
        ],
      },
    ],
    stepsTitle: "Try Stella’s local dictation.",
    steps: [
      {
        title: "Install Stella",
        body: "On Windows or Linux, [download Stella](/download) and stay signed out (or on Free). The first time, the message box shows Stella fetching its 173 MB speech model.",
      },
      {
        title: "Dictate",
        body: "Press Ctrl+M, or the mic in the message box, and talk. Press Ctrl+M again and the words are in Stella’s message box.",
      },
      {
        title: "Check it’s local",
        body: "Turn off Wi-Fi and dictate again: the transcript still arrives, because the model runs on your computer.",
      },
      {
        title: "From another app",
        body: "Press Ctrl+M while another app is in front. Stella’s desktop companion opens and listens; press again and what you said goes to Stella as a message.",
      },
    ],
    questions: [
      {
        q: "Can Stella type my dictation into other apps?",
        a: "No. Stella’s dictation fills Stella’s own message box, and from another app the shortcut sends what you said to Stella through its desktop companion. To have your words typed into any app, use Handy or Wispr Flow next to Stella. You can also ask Stella to write something into another app for you: she types it there with [computer use](/ai/assistant-that-uses-your-computer).",
      },
      {
        q: "Is Stella’s dictation free and on-device?",
        a: "Free on every plan. On Windows and Linux it runs on your computer when you are signed out or on Free: Stella’s own Rust engine, [open source](https://github.com/stella-sh/stella/tree/master/packages/desktop-rune/engine/phonon), runs a 173 MB speech model on the CPU. On a Mac, signed out, it uses Apple’s on-device speech recognition. Signed in on a Mac, or on a paid plan on Windows and Linux, your audio goes to Stella’s servers for a cloud speech model.",
      },
      {
        q: "Does Wispr Flow work on Linux?",
        a: "Wispr lists Mac, Windows, iPhone, iPad and Android, and its help center says transcription always happens in the cloud. Handy and Stella both run on Linux.",
      },
      {
        q: "Does Handy send my audio anywhere?",
        a: "Handy’s site and docs say all its models run on your computer and nothing is sent to the cloud. Its optional post-processing step can call a cloud AI provider if you set one up.",
      },
    ],
    checked: CHECKED_DEC6,
    sources: [
      { label: "Wispr Flow pricing", href: "https://wisprflow.ai/pricing" },
      { label: "Wispr Flow Help: plans", href: "https://docs.wisprflow.ai/articles/9559327591-flow-plans-and-what-s-included" },
      { label: "Wispr Flow Help: what is Flow", href: "https://docs.wisprflow.ai/articles/2772472373-what-is-flow" },
      { label: "Wispr Flow Help: first dictation and shortcuts", href: "https://docs.wisprflow.ai/articles/6409258247-starting-your-first-dictation" },
      { label: "Wispr Flow data controls", href: "https://wisprflow.ai/data-controls" },
      { label: "Wispr Flow privacy", href: "https://wisprflow.ai/privacy" },
      { label: "Handy", href: "https://handy.computer/" },
      { label: "Handy docs: getting started", href: "https://handy.computer/docs/getting-started" },
      { label: "Handy docs: models", href: "https://handy.computer/docs/models" },
      { label: "Handy docs: post-processing", href: "https://handy.computer/docs/post-processing" },
      { label: "Handy on GitHub", href: "https://github.com/cjpais/Handy" },
      STELLA_SOURCES.dictationShortcut,
      STELLA_SOURCES.dictationRoute,
      STELLA_SOURCES.phonon,
    ],
  },
  {
    slug: "local-ai-app",
    kind: "compare",
    desktopOnly: true,
    queries: [
      "LM Studio alternative with a personal assistant",
      "Jan alternative",
      "run Stella with a local model",
      "local AI assistant for Mac, Windows and Linux",
      "Ollama desktop assistant",
    ],
    metaTitle: "Run Stella with a local AI model on Mac, Windows or Linux (vs LM Studio, Jan and Msty)",
    metaDescription:
      "Stella doesn’t run language models itself: it uses your Ollama, LM Studio, Jan, llama.cpp or vLLM server. What runs on your computer, what stays there signed out vs signed in, and how it compares with LM Studio, Jan and Msty Studio.",
    eyebrow: "Local AI",
    headline: "Stella with a local model.",
    answer:
      "Stella doesn’t run language models itself: it uses the local model server you already run (Ollama, LM Studio, Jan, llama.cpp’s server or vLLM) and finds them on their usual ports. Signed out, your conversations, memory and files stay on your computer, and with a local model the AI runs there too. Some things still go online: updates, one-time downloads of Stella’s speech models, anonymous usage counts unless you turn them off, and any web search, browsing or connected service you ask for. LM Studio, Jan and Msty Studio download and run models inside the app; Stella is the assistant on top that works in your files, apps and browser.",
    tables: [
      {
        id: "by-os",
        title: "What runs on your computer, by OS",
        columns: ["macOS", "Windows", "Linux"],
        rows: [
          {
            label: "Chat and tasks",
            cells: [
              "A local model through Ollama, LM Studio, Jan, llama.cpp or vLLM",
              "A local model through Ollama, LM Studio, Jan, llama.cpp or vLLM",
              "A local model through Ollama, LM Studio, Jan, llama.cpp or vLLM",
            ],
          },
          {
            label: "Setup",
            cells: [
              "Start your model server; its models appear in Stella’s model picker",
              "Start your model server; its models appear in Stella’s model picker",
              "Start your model server; its models appear in Stella’s model picker",
            ],
          },
          {
            label: "Dictation",
            cells: [
              "Apple’s on-device speech recognition, when signed out",
              "Stella’s Phonon engine on the CPU (173 MB model), when signed out or on Free",
              "Stella’s Phonon engine on the CPU (173 MB model), when signed out or on Free",
            ],
          },
          {
            label: "“Hey Stella”",
            cells: ["Listens on your computer", "Listens on your computer", "Listens on your computer"],
          },
          {
            label: "Stella’s own engines",
            cells: [enginesOn("macOS"), enginesOn("Windows"), enginesOn("Linux")],
          },
        ],
        note: "Stella looks for model servers at their default addresses: Ollama 127.0.0.1:11434, LM Studio :1234, Jan :1337, llama.cpp :8080, vLLM :8000. Any other OpenAI-compatible address can be entered by hand.",
      },
      {
        id: "signed-in-or-out",
        title: "Signed out vs signed in",
        columns: ["Signed out", "Signed in"],
        rows: [
          {
            label: "Where a local model runs",
            cells: ["On your computer, through your model server", "On your computer, through your model server"],
          },
          {
            label: "Conversations",
            cells: [
              "On that computer only",
              "Stored encrypted in Stella’s cloud so they sync. Turn off Save chat history in the cloud to keep them on the computer.",
            ],
          },
          {
            label: "Memory",
            cells: ["Plain files in ~/.stella/memories on that computer", "The same files, synced across your devices"],
          },
          {
            label: "Phone, web and cloud tasks",
            cells: [
              "Not available",
              "Available. Stella’s cloud can’t reach a model server on your computer, so cloud tasks use another model.",
            ],
          },
          {
            label: "Dictation",
            cells: [
              "On your computer (Windows, Linux and Mac)",
              "On your computer on Free on Windows and Linux; Stella’s cloud dictation on a Mac and on paid plans",
            ],
          },
          {
            label: "Still goes online",
            cells: [
              "Updates, one-time speech-model downloads, anonymous usage counts unless turned off, and web searches, browsing or services you ask for",
              "All of that, plus sync and anything you send to Stella’s models or your ChatGPT, Claude or Gemini plan",
            ],
          },
        ],
      },
      {
        id: "vs-local-apps",
        title: "Stella vs LM Studio, Jan and Msty Studio",
        columns: ["Stella", "LM Studio", "Jan", "Msty Studio"],
        us: 0,
        rows: [
          {
            label: "Runs models itself",
            cells: [
              "No. Uses a local server, LM Studio’s and Jan’s included",
              "Yes: llama.cpp and MLX",
              "Yes: a bundled llama.cpp engine",
              "Yes: Ollama, llama.cpp and MLX",
            ],
          },
          {
            label: "Computers",
            cells: [
              "Mac (macOS 12+, Apple silicon and Intel), Windows 10 and 11, Linux x64 and arm64",
              "Mac (Apple silicon, macOS 14+), Windows x64 and ARM, Linux x64 and ARM64",
              "Mac (macOS 13.6+), Windows 10+, Linux",
              "Mac (macOS 11+, Apple silicon and Intel), Windows 10 and 11 (x64; ARM64 on 11), Linux x64",
            ],
          },
          {
            label: "Cloud models too",
            cells: [
              "Your ChatGPT, Claude or Gemini plan, API keys, or Stella’s own models",
              "Optional Bionic cloud models on paid plans",
              "Yes, with your API key",
              "Yes, online models",
            ],
          },
          {
            label: "Agent",
            cells: [
              "Background tasks that use your apps, browser, files and terminal; schedules; a phone app",
              "Bionic: documents, coding, automations and computer control",
              "Built-in web search and fetch; MCP tools",
              "Agent Mode; MCP tools",
            ],
          },
          {
            label: "Price",
            cells: [
              "Free. Local models never use a Stella budget.",
              "Free. Bionic+ $20 a month, Pro $100 a month.",
              "Free and open source (Apache 2.0)",
              "Free. Aurum $149 a year per user, or $349 once.",
            ],
          },
        ],
      },
    ],
    picks: [
      {
        title: "Pick LM Studio, Jan or Msty Studio if",
        items: [
          "You want one app that finds, downloads and runs models for you.",
          "Chatting with a model, or with your documents, is the main job.",
        ],
      },
      {
        title: "Pick Stella if",
        items: [
          "You already run a model server and want an assistant on top that works in your files, apps and browser.",
          "You want to switch between a local model and your ChatGPT, Claude or Gemini plan in one chat.",
        ],
      },
    ],
    stepsTitle: "From install to first reply.",
    steps: [
      {
        title: "Start a model server",
        body: "Install Ollama and run `ollama pull qwen3`, or load a model in LM Studio or Jan and start its local server.",
      },
      {
        title: "Install Stella",
        body: "[Download Stella](/download), or run `curl -fsSL https://stella.sh/install.sh | sh` on Mac or Linux, `irm https://stella.sh/install.ps1 | iex` in PowerShell. No account needed.",
      },
      {
        title: "Pick the model",
        body: "Open the model picker (Models in the top bar). Models on those servers show up by themselves; for another address, enter it with the model name.",
      },
      {
        title: "Ask something",
        body: "Send a message. If nothing answers, Stella says which address it tried and what to do, for example `ollama pull` the model.",
      },
    ],
    questions: [
      {
        q: "Does anything leave my computer with a local model?",
        a: "Signed out, nothing about your conversations goes to Stella’s servers, and a local model answers on your computer. Stella still checks for updates, downloads its speech models once, sends anonymous usage counts unless you turn them off in Settings › Privacy, and reaches the sites and services you ask it to use. Details: [plans, privacy and self-hosting](/docs/plans-privacy-and-self-hosting).",
      },
      {
        q: "Can I use LM Studio or Jan with Stella?",
        a: "Yes. Start the app’s local server and its models appear in Stella’s model picker; Stella checks LM Studio on port 1234 and Jan on 1337.",
      },
      {
        q: "What are Stella’s engines?",
        a: `Standalone, open-source inference engines the Stella team publishes for image, music, video and language models, each measured against a named baseline. They are separate downloads, not part of the Stella app: see [Stella engines](${ENGINES_PATH}).`,
      },
    ],
    checked: CHECKED_DEC6,
    sources: [
      { label: "LM Studio", href: "https://lmstudio.ai/" },
      { label: "LM Studio system requirements", href: "https://lmstudio.ai/docs/app/system-requirements" },
      { label: "LM Studio pricing", href: "https://lmstudio.ai/pricing" },
      { label: "LM Studio offline operation", href: "https://lmstudio.ai/docs/app/offline" },
      { label: "Jan quickstart", href: "https://docs.jan.ai/desktop/quickstart" },
      { label: "Jan on GitHub", href: "https://github.com/janhq/jan" },
      { label: "Msty Studio", href: "https://msty.ai/products/studio/" },
      { label: "Msty pricing", href: "https://msty.ai/pricing" },
      STELLA_SOURCES.localServers,
      STELLA_SOURCES.dictationRoute,
    ],
  },
  {
    slug: "self-modifying-ai-app",
    kind: "answer",
    desktopOnly: true,
    queries: [
      "self-modifying AI desktop app",
      "AI app that rewrites its own UI",
      "apps like Claude Artifacts but native and persistent",
      "desktop AI app with live mini-app views",
      "AI assistant that edits its own source code with git worktrees",
    ],
    metaTitle: "Self-modifying AI app: Stella Views vs changes to Stella’s own code (and Claude artifacts)",
    metaDescription:
      "Stella changes in two different ways: Views, native mini-apps she writes and keeps on every device, and changes to her own desktop app’s source code, made as a checked draft with Undo. How each works, and how they differ from Claude artifacts.",
    eyebrow: "Views and self-changes",
    headline: "What changes when you ask Stella.",
    answer:
      "Stella changes in two different ways, and they aren’t the same thing. A View is a small native app Stella writes for you as one TSX file (a tracker, a dashboard, a tool) that she draws herself and keeps in Apps or Views on your computer, phone and the web; her own app stays as it was. A change to Stella herself rewrites the desktop app’s own source code: she prepares it as a draft, checks the app still starts, and it goes in by itself or when you press Update, with Undo on its card. A Claude artifact is closest to a View: something Claude makes that opens beside the chat.",
    visual: "change-card",
    tables: [
      {
        id: "what-changes",
        title: "A View, a change to Stella, a Claude artifact",
        columns: ["A Stella View", "A change to Stella’s app", "A Claude artifact"],
        rows: [
          {
            label: "What changes",
            cells: [
              "Something new: one .view.tsx file",
              "Stella’s own source code: her interface, runtime or desktop shell",
              "Something new: a design, deck, document, dashboard or small tool",
            ],
          },
          {
            label: "Where you ask",
            cells: [
              "Any Stella chat, on the computer, the web or the phone",
              "The desktop app on Mac, Windows or Linux",
              "Claude on the web and Claude Desktop; view and edit on iOS and Android",
            ],
          },
          {
            label: "Where it shows",
            cells: [
              "Live in the chat, then in Apps or Views on your computer, phone and the web",
              "In Stella herself on that computer; your other computers get it with one Update",
              "Beside the conversation",
            ],
          },
          {
            label: "How it’s drawn",
            cells: ["Natively by Stella in your theme, not as a web page; works offline", "It is the app", "Not published"],
          },
          {
            label: "Your data in it",
            cells: [
              "What you enter syncs between your devices",
              "Chats, memory and settings are untouched",
              "Can store data, on paid plans",
            ],
          },
          {
            label: "Editing it",
            cells: [
              "Open copies switch to the new version in milliseconds and keep their state",
              "A look change swaps in after a short pause; deeper changes when you step away from Stella",
              "Edit it and come back to it",
            ],
          },
          {
            label: "Undo",
            cells: [
              "Undo a change or go back to an earlier version",
              "Undo on the change’s card; a look change that breaks something undoes itself",
              "Not published",
            ],
          },
          {
            label: "Sharing",
            cells: [
              "As a link; visitors get their own copy of its data",
              "Only your own computers",
              "Share with others",
            ],
          },
        ],
        note: "Claude artifact rows come from Anthropic’s help article. A View and a change to Stella both stay after a restart.",
      },
    ],
    stepsTitle: "Try both.",
    steps: [
      {
        title: "Make a View",
        body: "Ask: “make me a water tracker I can tap from my phone.” It appears live in the chat and stays in Apps on your computer, phone and the web.",
      },
      {
        title: "Change the View",
        body: "Ask: “add a weekly chart.” The open view switches to the new version and keeps what you entered; undo goes back a version.",
      },
      {
        title: "Change Stella herself",
        body: "On the desktop, ask: “make the send button and my message bubbles teal.” Stella prepares the change as a draft, checks the app still starts, and shows a card with Undo.",
      },
      {
        title: "Keep it or undo it",
        body: "With Automatic updates on it goes in by itself; otherwise press Update on the card. Undo puts Stella back as she was.",
      },
    ],
    questions: [
      {
        q: "Is a View the same as Stella changing herself?",
        a: "No. A View is a new mini-app Stella makes for you; Stella’s own app doesn’t change. A self-change edits the code Stella’s desktop app runs from. More on that: [An AI app that changes itself](/ai/ai-app-that-changes-itself).",
      },
      {
        q: "How does Stella edit her own code safely?",
        a: "Stella’s desktop app runs from its own [open-source](https://github.com/stella-sh/stella) git checkout, which is never edited in place. Each change is made in a separate git worktree on a draft branch, checked that the app still starts, and only then applied, with Undo on its card. How it goes in: [Changing Stella itself](/docs/self-modification).",
      },
      {
        q: "Do Views work on my phone?",
        a: "Yes. Views run in the Stella app on iPhone and Android, in the web chat at stella.sh/chat and in the desktop app, and what you enter in one syncs between them. More: [Documents, views, apps and media](/docs/apps-files-and-media).",
      },
    ],
    checked: CHECKED_DEC6,
    sources: [
      { label: "Claude Help: What are artifacts", href: "https://support.claude.com/en/articles/17153992-what-are-artifacts-and-how-do-i-use-them" },
      { label: "Stella docs: changing Stella itself", href: "https://stella.sh/docs/self-modification" },
      { label: "Stella docs: views and apps", href: "https://stella.sh/docs/apps-files-and-media" },
      { label: "Stella on GitHub", href: "https://github.com/stella-sh/stella" },
    ],
  },
];