/** /learn-more (and /how-it-works, which redirects there). */
export const learnMore = {
  meta: {
    title: "Learn More",
    description: "Learn what Stella can do, how to use it, and what changed recently.",
  },
  finale: {
    title: "Your assistant, wherever you need it.",
    body: "Use Stella in your browser, desktop app, or mobile app.",
  },
  openStella: "Open Stella",
  hero: {
    eyebrow: "Learn more",
    title: "Stella, <em>in detail.</em>",
    lede: "Your personal AI assistant, available in your browser, desktop app, and mobile app. Ask once, keep talking, and Stella figures out which app, file, browser, model, or tool should handle the work.",
    lede2: "Background tasks report their progress inline without making you manage separate threads.",
  },
  sectionsLabel: "Learn More sections",
  sections: {
    whatStellaIs: "What Stella is",
    oneChat: "One chat",
    capabilities: "Capabilities",
    access: "Access",
    privacy: "Privacy",
    models: "Models",
    whatsNew: "What's new",
    howTo: "How-to guides",
  },
  whatStellaIs: {
    eyebrow: "What Stella is",
    title: "One assistant, wherever you are",
    body: [
      "Stella works with your files, apps, and browser to help you get things done.",
      "You can use Stella for research, writing, spreadsheets, PDFs, Word documents, browser tasks, computer control, image generation, video and 3D workflows, media prompts, scheduling, reminders, dictation, realtime voice, and connected apps.",
      "Keep your work in one conversation, whether you use Stella in your browser, on your desktop, or on your phone.",
    ],
  },
  oneChat: {
    eyebrow: "One chat",
    title: "You keep talking in the same place",
    body: [
      "Most AI apps make you choose a mode, start a new thread, pick a specialist, then remember where everything went. Stella keeps the top-level experience continuous.",
      "Behind the scenes, Stella can split work into smaller jobs, run several tasks side by side, keep track of what's running, and bring the result back into the conversation. Orchestrator mode is the default, so you stay in one conversation instead of becoming the project manager for your assistant.",
    ],
  },
  capabilities: {
    eyebrow: "Capabilities",
    title: "What Stella can do",
    items: {
      computer: {
        title: "Use your computer",
        body: "Inspect the screen, click, type, open apps, navigate windows, and work with what is actually in front of you.",
      },
      web: {
        title: "Use the web",
        body: "Browse, search, read pages, fill forms, and use browser context when it helps.",
      },
      files: {
        title: "Work with files",
        body: "Read, write, organize, summarize, and transform documents, spreadsheets, PDFs, presentations, images, and generated outputs.",
      },
      media: {
        title: "Create media",
        body: "Help make images, video, audio, 3D assets, small apps, games, mockups, and visual artifacts. Image, video, music, and 3D generation come with Stella Cloud.",
      },
      voice: {
        title: "Listen and speak",
        body: "Use in-app dictation, OS-wide dictation, read-aloud, and realtime voice. Wake-word activation is optional. Dictation and wake word are on every plan; read-aloud and realtime voice come with Stella Cloud.",
      },
      routines: {
        title: "Run routines",
        body: "Create reminders, recurring check-ins, scheduled work, and automations from plain English.",
      },
      apps: {
        title: "Connect apps",
        body: "Use supported services, including the Stella mobile app, Google Workspace, and Store-backed integrations.",
      },
      models: {
        title: "Choose your model",
        body: "Use Stella's managed provider, bring your own keys, use local models, pick OpenRouter-style options where supported, or select Claude Code as the engine.",
      },
    },
  },
  access: {
    eyebrow: "Access",
    title: "Ways to reach Stella",
    items: {
      browser: {
        title: "Browser",
        body: "Open Stella in your browser to chat, start tasks, and work with files. No installation needed.",
      },
      desktop: {
        title: "Desktop app",
        body: "Use Stella on macOS, Windows, or Linux, with access to your computer and desktop apps.",
      },
      mobile: {
        title: "Mobile app",
        body: "Chat and manage tasks from your phone. Connect the desktop app when you want Stella to work on that computer.",
      },
      quickAccess: {
        title: "Quick access on desktop",
        body: "Capture, chat, add context, or start voice from the app or page you are already using.",
      },
      miniWindow: {
        title: "Mini window on desktop",
        body: "Keep a smaller Stella window nearby for quick asks without taking over your screen.",
      },
      voice: {
        title: "Voice and dictation",
        body: "Dictate into Stella or talk in realtime. The desktop app also supports dictation into other apps.",
      },
    },
  },
  privacy: {
    eyebrow: "Privacy",
    title: "Your privacy",
    body: "Read our <link>Privacy Policy</link> for details on how Stella handles your information and the choices available to you.",
  },
  models: {
    eyebrow: "Models",
    title: "Your own plan, BYOK, local models, or Claude Code",
    body: [
      "Stella runs on the AI you connect: your ChatGPT, Claude or Gemini plan, your own provider credentials, a local runtime, or Claude Code directly as the assistant engine. Free options include a Gemini API key from Google AI Studio, Gemini with a Google account on the desktop app, and OpenRouter's free models. Provider and engine options depend on the client you use.",
      "On your own plan or key, requests go to that provider under its own policies.",
      "Plus, Pro and Max subscribers also have Stella Provider, Stella's own models. Those requests pass through Stella's infrastructure so billing and limits can work. Responses may be buffered briefly for stream recovery, and providers may retain submitted data under their policies.",
    ],
  },
  whatsNew: {
    eyebrow: "What's new",
    title: "A running changelog",
    lede: "Stella ships preview updates almost daily. The full log, grouped by date with new features and fixes, lives on its own page so you can scroll the history without leaving Learn More.",
    readChangelog: "Read the changelog",
  },
  /** Text inside the animated chat mock-ups. */
  mock: {
    morningStamp: "Today 9:12 AM",
    downloadsAsk: "Clean up my Downloads folder?",
    downloadsReply: "Done. 214 files sorted into 9 folders, and 3.2 GB of old installers moved to the Bin.",
    eveningStamp: "Today 7:42 PM",
    receiptsAsk: "Total last month's receipts for my expense report",
    receiptsReply: "Done. 23 receipts, $1,486.20, in Expenses October.xlsx. Two had no date, so I flagged them.",
    inProgress: "In progress",
    birthdayAsk: "Plan Mum's birthday and turn my notes into a deck",
    taskBirthday: "Planning the birthday",
    taskDeck: "Building the deck",
    birthdayReply: "Booked Nopa for 8 on the 14th. The deck is still going.",
  },
};