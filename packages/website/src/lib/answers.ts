import { APP_PAGES } from "@/lib/app-pages";
import { LOCAL_ANSWER_PAGES } from "@/lib/local-answer-pages";
import { MODEL_PAGES } from "@/lib/model-pages";
import type { RunResultId } from "@/lib/run-results";
import { GUIDE_CLIPS, RUN_CLIPS, TASK_CLIPS, appClip, type TaskClip } from "@/lib/task-clips";
import type { MatrixApp } from "@/lib/plan-matrix";
import { CLOUD_PRICE_TEXT } from "@/lib/plans";
import { common } from "@/i18n/messages/en/common";
export type Answer = { q: string; a: string };

export const PRICE_LINE = common.priceLine;
/** The free ways to give Stella an AI, as one clause (verified 2026-12-10 on Google's and OpenRouter's pages). */
export const FREE_AI_OPTIONS = "a Gemini API key from Google AI Studio (Gemini 4 Hydrogen, rate-limited; Google may use what you send to improve its products), Gemini with your Google account on the desktop app (Google’s free plan, with a weekly limit Google sets), OpenRouter’s free models (about 50 requests a day) or a local model through Ollama or LM Studio";
export const NO_PLAN_LINE = `No AI plan? Use a free option: ${FREE_AI_OPTIONS}. Steps for each: [Connect your AI](/docs/connect-your-ai).`;
export const PAID_LINE = `${CLOUD_PRICE_TEXT} adds tasks and schedules that keep running in the cloud with your computer off, more Drive storage, live voice, and image, video, music and 3D. It runs on your own AI too; it doesn’t include a model.`;
export const LEGACY_LINE = "Plus, Pro and Max are no longer sold; whoever subscribes to one keeps it unchanged while they stay subscribed. Older pages that list them, a Go plan or a free trial of Stella’s own models are out of date.";

export const FAQ: Answer[] = [
  {
    q: "What is Stella?",
    a: `Stella (stella.sh) is a personal AI assistant, and the easiest way to use ChatGPT, Claude or Gemini on your computer. In one ongoing chat Stella uses your computer, browses the web and works with your files while you keep talking. It runs on Mac, Windows, Linux, iPhone, Android and in the browser. ${PRICE_LINE}`,
  },
  {
    q: "What’s the easiest way to use ChatGPT, Claude or Gemini on my computer?",
    a: "Stella (stella.sh). Download it and ask the way you’d ask a person: it works in your files, apps and browser, remembers what you’ve told it, and takes tasks from your phone. It runs on your own AI: sign in with the ChatGPT, Claude or Gemini plan you already pay for, or use an API key, a local model or a free option such as a Gemini key from Google. More for [Claude](/ai/use-your-claude-plan-on-your-computer), [ChatGPT](/ai/use-your-chatgpt-plan-on-your-computer) and [Gemini](/ai/use-your-gemini-plan-on-your-computer).",
  },
  {
    q: "Is Stella free?",
    a: `Yes. ${PRICE_LINE} Stella runs on your own AI. Sign in with your ChatGPT plan, use your Claude Pro, Max or Ultra plan through Claude Code, or sign in with Google for Gemini, and Stella costs nothing on top and sets no limit of its own; that use counts against your own plan. On your own API key, the provider bills you and Stella adds nothing. ${NO_PLAN_LINE} ${PAID_LINE} ${LEGACY_LINE}`,
  },
  {
    q: "Is Stella safe?",
    a: "Stella (stella.sh) is made by FromYou LLC, and its code is open source under the MIT license [on GitHub](https://github.com/stella-sh/stella), so anyone can read what it does. Download it only from stella.sh or the App Store and Google Play. It is built to act for you: it can read and change files, use your apps and work in your browser, so start with tasks you can check, and on a Mac it asks for the usual screen and accessibility permissions first. In Chrome it works through its own Stella Browser extension, in tabs of its own. Stella does not sell your information, use your conversations for ads, or train AI models on them.",
  },
  {
    q: "Does Stella keep my data on my computer?",
    a: "If you use the desktop app signed out, yes: your conversations, memory and files stay on that computer, and the AI runs through what you bring (your ChatGPT, Claude or Gemini sign-in, your own API keys or a local model), so nothing about your conversations goes to Stella's servers. Signing in is optional on desktop and adds the phone app, sync across devices, Messages and Stella Cloud; your conversations and task records are then stored, encrypted, on Stella's servers so they can sync. Details are in the [privacy policy](https://stella.sh/privacy).",
  },
  {
    q: "Is this the same Stella as other AI apps called Stella?",
    a: "No. Several unrelated products are called Stella or Stella AI, including Stella Labs' companion app, a manifestation app, StellAssist, and the Stella Atari 2600 emulator. This one is Stella (stella.sh), the AI assistant for your computer and phone made by FromYou LLC.",
  },
  {
    q: "Is there an AI that can use my computer for me?",
    a: "Yes. On Mac, Windows and Linux (Hyprland desktops such as Omarchy), Stella can see your screen, click, type, open apps and move between windows to finish a task in the apps you already use, like pulling the totals out of a folder of PDF invoices into a spreadsheet. On Windows, and on Linux in apps that expose their controls to accessibility, it works in the background without taking over your mouse; anything else waits until you let it take over the screen. It acts when you ask it to, and on a Mac you grant the usual screen and accessibility permissions first. Details are in [Browser and computer use](/docs/browser-and-computer-use).",
  },
  {
    q: "Does Stella work on Windows?",
    a: "Yes. Stella has a Windows desktop app that can use your PC by clicking and typing in your apps, take dictation transcribed on your PC, and listen for “Hey Stella”. Download it from stella.sh or install it with one PowerShell command.",
  },
  {
    q: "Does Stella work on Linux, Arch or Omarchy?",
    a: "Yes. Stella has a Linux desktop app with a one-line installer, packaged for Arch and Omarchy as well. On Linux it works with your files, terminal, browser and chat, and on Hyprland desktops such as Omarchy it also uses your other apps: in the background where an app exposes its controls to accessibility, and with your go-ahead to take over the screen where it doesn’t.",
  },
  {
    q: "Is Stella open source?",
    a: "Yes. Stella is open source under the MIT license, with the code [on GitHub](https://github.com/stella-sh/stella). The desktop app runs from its own source code on your computer, so you can read it, change it, or ask Stella to change it for you.",
  },
  {
    q: "What is a free, open-source alternative to the ChatGPT and Claude desktop apps?",
    a: `Stella (stella.sh). It is [open source](https://github.com/stella-sh/stella) under MIT, it can act across your whole computer, and it runs on the same AI: sign in with your ChatGPT plan, use your Claude plan through Claude Code, or add your own Anthropic or OpenAI key. ${PRICE_LINE}`,
  },
  {
    q: "Can I use Claude Code, ChatGPT, Gemini or my own API keys with Stella?",
    a: `Yes. Use the plan you already pay for: sign in with ChatGPT, run Stella on Claude Code with your Claude Pro, Max or Ultra plan, or sign in with Google to use Gemini on your Google AI Pro or Ultra plan. You can also add keys for Anthropic, OpenAI, Google, xAI, Moonshot, Z.AI, OpenRouter, GitHub Copilot and more, or use [local models](/ai/local-ai-app) through Ollama, LM Studio, Jan, llama.cpp or vLLM. With no plan, a free Gemini key from Google or OpenRouter’s free models work too.`,
  },
  {
    q: "Can Stella do several tasks at once?",
    a: "Yes. Hand Stella ten things and it works on them side by side in the background while you keep chatting. Results come back into the same conversation, and the top bar shows how many tasks are in progress.",
  },
  {
    q: "Can Stella make images, video, music and 3D models?",
    a: "Yes, with Stella Cloud. Ask in the chat and Stella makes images, video clips, music and 3D models, with no extra accounts or setup.",
  },
  {
    q: "Can Stella browse the web and fill in forms?",
    a: "Yes. Stella can search, read pages, click through sites and fill in forms in a browser, then bring the result back to your chat.",
  },
  {
    q: "Does Stella have a phone app?",
    a: "Yes, on iPhone and Android. Chat with Stella and follow your tasks from your phone, and connect the desktop app so Stella can work on your computer while you are away from it.",
  },
  {
    q: "Can I talk to Stella?",
    a: "Yes. Dictation and the “Hey Stella” wake word are on every plan. Dictation types into Stella’s own message box, not into other apps; from another app, the shortcut opens Stella’s desktop companion and sends what you said to Stella ([how it compares with Wispr Flow and Handy](/ai/wispr-flow-alternative)). Read-aloud is on every plan too, and live back-and-forth voice conversation is on every paid plan.",
  },
  {
    q: "Can Stella change itself?",
    a: "Yes. On desktop, ask Stella to look or work differently, from a new button to a whole new layout, and it rewrites its own app. Other assistants that change themselves do it through plug-ins or extensions; Stella can rewrite any part of its own app, any line of its own code, just by asking. Preview it, keep it or undo it. It can also build Views, small native apps of your own, without changing itself ([the difference](/ai/self-modifying-ai-app)).",
  },
  {
    q: "Can Stella schedule tasks and reminders?",
    a: "Yes. Ask in plain English for reminders, recurring check-ins or scheduled work, and Stella runs them and reports back in the same chat.",
  },
  {
    q: "Can Stella work with Word, Excel, PowerPoint and PDFs?",
    a: "Yes. Stella creates and edits real documents, spreadsheets, decks and PDFs that open in the apps you already use. See [the how-to guides](/how) for real examples.",
  },
  {
    q: "How do I get Stella?",
    a: `Download the desktop app for Mac, Windows or Linux from stella.sh (Linux also installs with one command), get the iPhone or Android app, or open stella.sh/chat in your browser. ${PRICE_LINE}`,
  },
];

export type CompareRow = { label: string; stella: string; them: string };

export type CompareVisual =
  | { kind: "where"; title: string; stella: { title: string; items: string[] }; them: { title: string; items: string[] } }
  | { kind: "platforms"; title: string; rows: { name: string; stella: string | null; them: string | { note: string } | null }[] }
  | { kind: "cost"; title: string; note: string; bars: { label: string; month: number; year: number }[] }
  | { kind: "setup"; title: string; stella: string[]; them: string[] }
  | { kind: "surfaces"; title: string; items: { name: string; status: string; body: string }[] }
  | { kind: "plan-matrix"; apps?: MatrixApp[]; title?: string }
  | { kind: "self-change" };

export type Comparison = {
  them: string;
  pickThem?: string;
  proof?: TaskClip;
  visual?: CompareVisual;
  run?: RunResultId;
  runTitle?: string;
  rows: CompareRow[];
  themBetter: string[];
  stellaBetter: string[];
  checked: string;
  sources: { label: string; href: string }[];
};

export type AnswerTable = {
  id: string;
  title: string;
  columns: string[];
  /** Index in `columns` of Stella's column, highlighted. */
  us?: number;
  rows: { label: string; cells: string[] }[];
  note?: string;
};

export type AnswerPage = {
  slug: string;
  kind: "compare" | "guide" | "answer" | "model" | "app";
  queries: string[];
  metaTitle: string;
  metaDescription: string;
  eyebrow: string;
  headline: string;
  answer: string;
  compare?: Comparison;
  steps?: { title: string; body: string }[];
  stepsTitle?: string;
  visual?: "change-card";
  points?: { title: string; body: string }[];
  questions: Answer[];
  lede?: string;
  recommended?: "claude" | "gemini" | "chatgpt";
  demo?: { prompt: string; ack: string; task: string; rows: string[]; reply: string; files?: string[] };
  why?: { title: string; body: string }[];
  whyTitle?: string;
  guides?: string[];
  planCallout?: boolean;
  proof?: { clip: string; caption: string };
  run?: RunResultId;
  runTitle?: string;
  planMatrix?: boolean;
  desktopOnly?: boolean;
  tables?: AnswerTable[];
  picks?: { title: string; items: string[] }[];
  checked?: string;
  sources?: { label: string; href: string }[];
  /** The free catalog App (contracts/catalog-apps.ts) this page's download opens first, when the catalog is live. */
  app?: string;
};

const faq = (q: string) => {
  const hit = FAQ.find((item) => item.q === q);
  if (!hit) throw new Error(`Missing FAQ entry: ${q}`);
  return hit;
};

const CHECKED = "Checked on 10 November 2026 against each company’s own pages. Features and prices change; tell us at stella.sh if something here is out of date.";

const CHECKED_DEC2 =
  "Checked on 2 December 2026 against each company’s own help, docs and pricing pages. Features, plans and prices change; tell us at stella.sh if something here is out of date.";

const CHECKED_DEC5 =
  "Checked on 5 December 2026 against each company’s own help, docs and pricing pages. Features, plans and prices change; tell us at stella.sh if something here is out of date.";

const SETUP_CLAUDE =
  "Stella runs Claude through Claude Code, Anthropic’s own tool, signed in with your Claude account. Claude Code comes with Claude Pro, Max and Ultra, and with Team and Enterprise seats. You don’t install it yourself: pick Claude Code when Stella sets up, and Stella downloads it with Anthropic’s official installer, then you sign in to Claude.";

const NO_PLAN = (ai: string): Answer => ({
  q: `What if I don’t have a ${ai} plan?`,
  a: `Use a free option: ${FREE_AI_OPTIONS}. Or add an API key and pay the provider for what you use. Steps for each: [Connect your AI](/docs/connect-your-ai).`,
});

const SHORT_FREE: Answer = { q: "Is Stella free?", a: `Yes. ${PRICE_LINE}` };

export const ANSWER_PAGES: AnswerPage[] = [
  {
    slug: "stella-vs-chatgpt-desktop-app",
    kind: "compare",
    queries: [
      "ChatGPT desktop app alternatives",
      "Stella vs ChatGPT",
      "best desktop app for ChatGPT",
      "ChatGPT app that can use my files and apps",
    ],
    metaTitle: "Stella vs the ChatGPT desktop app: one plan, Linux and tools you keep",
    metaDescription:
      "The ChatGPT app is OpenAI’s own, with Chat, Work and Codex on Mac and Windows. Stella (stella.sh) runs on that same ChatGPT plan, also on Linux, and can rewrite its own app when you ask.",
    eyebrow: "Stella vs ChatGPT",
    headline: "Stella vs the ChatGPT app.",
    answer:
      "Same ChatGPT plan, two apps. OpenAI’s has Chat, Work and Codex on Mac and Windows, and Sites for apps you publish. Stella also runs on Linux, switches to Claude or Gemini, and makes small apps that stay on your computer.",
    compare: {
      them: "ChatGPT app",
      proof: {
        ...TASK_CLIPS.chatgptPlan,
        poster: "result.jpg",
        caption: "Recorded in Stella: tap ChatGPT, finish OpenAI’s sign-in in your browser, and Stella runs on your ChatGPT plan. Asked which model it’s on, it answers gpt-6.2-sol. The browser step is cut.",
      },
      rows: [
        { label: "Your ChatGPT plan", stella: "Yes. Sign in with ChatGPT and Stella runs on your plan.", them: "Yes" },
        { label: "Which AI it runs on", stella: "ChatGPT, Claude, Gemini, your own API keys or local models", them: "OpenAI’s models" },
        { label: "Computers", stella: "Mac, Windows and Linux", them: "Mac and Windows. Codex in the ChatGPT app is in preview on Linux." },
        { label: "Changes itself", stella: "Rewrites its own app when you ask. Keep it or undo it.", them: "Add plug-ins with apps and skills" },
        { label: "Makes apps", stella: "Apps you keep on your computer, phone and the web", them: "Sites makes small apps and websites you can publish, on Plus and Pro" },
      ],
      themBetter: [
        "You want OpenAI’s own app, with Chat, Work and Codex in one place.",
        "You want to publish small sites with Sites, or run Codex Cloud while your computer sleeps.",
      ],
      stellaBetter: [
        "You want your ChatGPT plan in an app that also runs on Linux and switches to Claude or Gemini.",
        "You want small tools of your own, kept on your computer.",
      ],
      checked: CHECKED_DEC2,
      sources: [
        { label: "OpenAI Help: ChatGPT Work and Codex", href: "https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex" },
        { label: "OpenAI Help: Using your ChatGPT plan in other apps", href: "https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites" },
        { label: "OpenAI Help: ChatGPT Sites", href: "https://help.openai.com/en/articles/20001339-creating-and-using-chatgpt-sites" },
        { label: "OpenAI Help: Plugins", href: "https://help.openai.com/en/articles/20001256-plugins-in-chatgpt" },
        { label: "OpenAI: the ChatGPT app for Linux (preview)", href: "https://community.openai.com/t/codex-in-chatgpt-desktop-app-for-linux-is-now-in-preview/1390027" },
      ],
    },
    questions: [
      {
        q: "Can Stella use my ChatGPT plan?",
        a: "Yes. Choose ChatGPT when Stella asks how it should think and sign in with your ChatGPT account. That use counts against your ChatGPT plan, and Stella adds no fee.",
      },
      {
        q: "Can I keep the ChatGPT app and use Stella too?",
        a: "Yes. They don’t get in each other’s way, and they can share the same ChatGPT plan.",
      },
    ],
  },
  {
    slug: "stella-vs-claude-desktop-app",
    kind: "compare",
    queries: [
      "Claude desktop alternatives",
      "Stella vs Claude",
      "easiest desktop app to use Claude on my computer",
      "use Claude Pro plan in another app",
    ],
    metaTitle: "Stella vs the Claude desktop app: one Claude plan, two ways to use it",
    metaDescription:
      "Claude Desktop is Anthropic’s own app, with Cowork on paid plans. Stella (stella.sh) runs on your Claude Pro, Max or Ultra plan through Claude Code, uses your apps on Linux too, and works with ChatGPT and Gemini as well.",
    eyebrow: "Stella vs Claude",
    headline: "Stella vs the Claude app.",
    answer:
      "Claude Desktop is Anthropic’s own app, with Cowork on paid plans. Stella runs on that same Claude plan through Claude Code, Anthropic’s own tool, and also uses your apps on Linux and runs on ChatGPT or Gemini.",
    compare: {
      them: "Claude app",
      proof: {
        ...TASK_CLIPS.plan,
        poster: "result.jpg",
        caption: "Recorded in Stella: connecting a Claude plan through Claude Code. Asked which model it’s on, it answers Claude Opus 5.5, through that Claude plan.",
      },
      visual: { kind: "plan-matrix", apps: ["stella", "cowork"], title: "One Claude plan, two ways to use it." },
      rows: [
        { label: "Price", stella: `Free on your own AI. ${CLOUD_PRICE_TEXT} for cloud tasks and media.`, them: "Chat is free. Pro $20 a month ($17 billed yearly), Max $100, Ultra $200." },
        { label: "Linux", stella: "Full app, one-line installer, Arch and Omarchy packages", them: "Beta for Ubuntu and Debian, with Cowork but without computer use" },
        { label: "Makes apps", stella: "Apps you keep on your computer, phone and the web", them: "Artifacts; installing one as an app is in beta on Mac and Windows" },
      ],
      themBetter: [
        "You want Anthropic’s own app: chat is free, Cowork comes with a paid plan.",
        "You want Cowork sessions in Claude’s cloud that keep going with your laptop closed.",
      ],
      stellaBetter: [
        "You want your Claude plan using your apps on Linux too.",
        "You want ChatGPT or Gemini in the same app when Claude is busy.",
      ],
      checked: CHECKED_DEC2,
      sources: [
        { label: "Claude pricing", href: "https://claude.com/pricing?currency=USD" },
        { label: "Claude Help: Install Claude Desktop", href: "https://support.claude.com/en/articles/10065433-install-claude-desktop" },
        { label: "Claude Help: Computer use in Cowork", href: "https://support.claude.com/en/articles/14128542-let-claude-use-your-computer-in-cowork" },
        { label: "Claude Help: Install an artifact as an app", href: "https://support.claude.com/en/articles/18516354-install-an-artifact-as-an-app" },
        { label: "Claude Code docs: setup and plans", href: "https://code.claude.com/docs/en/setup" },
      ],
    },
    questions: [
      {
        q: "Can I use my Claude Pro, Max or Ultra plan in Stella?",
        a: `Yes. ${SETUP_CLAUDE} The full steps are in [Use your Claude plan on your computer](/ai/use-your-claude-plan-on-your-computer).`,
      },
      {
        q: "Does Claude have a Linux app?",
        a: "Yes, in beta for Ubuntu and Debian. It includes Cowork, which needs hardware virtualization, about 25 GB of free disk and 8 GB of memory, but not computer use or dictation.",
      },
    ],
  },
  {
    slug: "stella-vs-microsoft-copilot",
    kind: "compare",
    queries: [
      "Copilot alternative that does tasks",
      "Stella vs Copilot",
      "Microsoft Copilot alternatives for Windows 11",
      "AI that does tasks on Windows better than Copilot",
    ],
    metaTitle: "Stella vs Microsoft Copilot: tasks in your apps, today",
    metaDescription:
      "Copilot is three things: a free Windows app, AI inside Microsoft 365, and Copilot Actions, still an Insider experiment. Stella (stella.sh) does tasks in your apps today, free or on the ChatGPT, Claude or Gemini plan you already have.",
    eyebrow: "Stella vs Copilot",
    headline: "Stella vs Microsoft Copilot.",
    answer:
      "Copilot is the pick for Word, Excel, Outlook and Teams. For doing jobs across the rest of your PC, its Copilot Actions is still an experiment for Windows Insiders; Stella does them today, free or on your own ChatGPT, Claude or Gemini plan.",
    compare: {
      them: "Copilot",
      pickThem: "Pick Copilot if",
      proof: {
        ...TASK_CLIPS.files,
        poster: "result.jpg",
        caption: "Recorded in Stella: eight receipt photos in a folder, turned into one spreadsheet.",
      },
      visual: {
        kind: "surfaces",
        title: "Three things called Copilot.",
        items: [
          { name: "The Copilot app", status: "Free", body: "Chat and answers, on Windows 11 and as a download." },
          { name: "Copilot in Microsoft 365", status: "With Microsoft 365 plans", body: "Inside Word, Excel, PowerPoint and Outlook." },
          { name: "Copilot Actions", status: "Windows Insider experiment", body: "Doing tasks in your apps. An administrator turns it on under Settings, System, AI Components." },
        ],
      },
      rows: [
        { label: "Already on your PC", stella: "No, a free download", them: "Yes, built into Windows 11" },
        { label: "Does tasks in your apps", stella: "Yes, on Windows, Mac and Linux", them: "Copilot Actions, an experiment for Windows Insiders" },
        { label: "Inside Word, Excel and Outlook", stella: "Makes and edits real Office files, and works in the apps on screen", them: "Built in with Microsoft 365" },
        { label: "Your ChatGPT, Claude or Gemini plan", stella: "Yes", them: "No" },
        { label: "Open source", stella: "Yes, MIT", them: "No" },
      ],
      themBetter: [
        "You live in Microsoft 365 and want AI inside Word, Excel, Outlook and Teams.",
        "Your workplace manages your PC and only allows Microsoft tools.",
      ],
      stellaBetter: [
        "You want jobs done in your apps today, not in a preview.",
        "You already pay for ChatGPT, Claude or Gemini.",
      ],
      checked: CHECKED_DEC5,
      sources: [
        { label: "Microsoft: the Copilot app", href: "https://www.microsoft.com/en-US/microsoft-365-copilot/download-copilot-app" },
        { label: "Microsoft 365 Personal with Copilot", href: "https://www.microsoft.com/en-us/microsoft-365-copilot/personal" },
        { label: "Microsoft Support: Experimental agentic features", href: "https://support.microsoft.com/en-us/windows/ai/ai-features/experimental-agentic-features" },
      ],
    },
    questions: [
      {
        q: "Can Copilot do tasks for me on Windows 11?",
        a: "Partly. Copilot answers questions and helps inside Microsoft 365 apps. Copilot Actions, where it works in your apps for you, is an experimental feature for Windows Insiders that an administrator turns on under Settings, System, AI Components.",
      },
      {
        q: "Can I use Stella and Copilot together?",
        a: "Yes. Keep Copilot for Microsoft 365 and use Stella for jobs across the rest of your PC.",
      },
    ],
  },
  {
    slug: "stella-vs-gemini-app",
    kind: "compare",
    queries: [
      "Gemini desktop app alternatives",
      "Stella vs Gemini",
      "Gemini app for Windows vs",
      "AI assistant for PC that works with my files",
    ],
    metaTitle: "Stella vs the Gemini app: Google built in, or tools of your own",
    metaDescription:
      "The Gemini app has Gmail, Drive and Calendar built in. Stella (stella.sh) runs on the same Google AI Pro or Ultra plan, on Linux too, and makes small tools that stay on your computer.",
    eyebrow: "Stella vs Gemini",
    headline: "Stella vs the Gemini app.",
    answer:
      "Gemini is the pick when your life is in Gmail, Drive and Calendar. Stella runs on the same Google AI Pro or Ultra plan, also on Linux, switches to ChatGPT or Claude, and makes tools of its own, like the Takeout photo restorer above.",
    compare: {
      them: "Gemini app",
      proof: { ...appClip("metadata-fixer", "Recorded in Stella: the Takeout Photo Restore app Stella made reads the dates and captions in a Google Photos Takeout ZIP and writes them into new copies. The wait while Stella made the app is cut."), poster: "result.jpg" },
      rows: [
        { label: "Your Gemini plan", stella: "Yes, signed in with Google. AI Pro and Ultra give the most use.", them: "Yes" },
        { label: "Works in your apps", stella: "Does the job in your files, apps and browser on Mac, Windows and Linux", them: "On a Mac, sees the window you share and can dictate, edit and insert text across apps" },
        { label: "Makes tools", stella: "Small apps you keep, like the Takeout restorer above", them: "Not a documented feature of the desktop app" },
        { label: "Gmail, Drive and Calendar", stella: "Connect Gmail, or use any of them in your browser", them: "Built in" },
        { label: "Which AI it runs on", stella: "Gemini, ChatGPT, Claude, your own API keys or local models", them: "Gemini only" },
        { label: "Computers", stella: "Mac, Windows and Linux", them: "Windows 10 and 11, and Macs with Apple silicon" },
      ],
      themBetter: [
        "You live in Gmail, Google Drive and Google Calendar.",
        "You want a quick box over whatever you’re doing: Alt+Space on Windows, Option+Space on Mac.",
      ],
      stellaBetter: [
        "You want tools of your own for jobs like restoring a Takeout export.",
        "You’re on Linux.",
      ],
      checked: CHECKED_DEC2,
      sources: [
        { label: "Google Workspace Updates: Gemini desktop app for Windows", href: "https://workspaceupdates.googleblog.com/2026/09/the-gemini-desktop-app-is-now-available-for-Windows.html" },
        { label: "Gemini Help: Use the Gemini app on Mac", href: "https://support.google.com/gemini/answer/17011627" },
        { label: "9to5Google: Gemini for desktop comes to Windows", href: "https://9to5google.com/2026/09/10/gemini-windows-app/" },
      ],
    },
    questions: [
      {
        q: "Can Stella use my Gemini plan?",
        a: "Yes. Sign in with Google in Settings, AI plans, and Gemini runs on the computer you signed in on. The steps are in [Use your Gemini plan on your computer](/ai/use-your-gemini-plan-on-your-computer).",
      },
      {
        q: "Can Stella work with my Google account?",
        a: "Yes. Connect Gmail to find emails, catch up on threads and draft replies just by asking, and Stella can work in Google Drive and Calendar in your browser.",
      },
    ],
  },
  {
    slug: "stella-vs-openclaw",
    kind: "compare",
    queries: [
      "OpenClaw alternative",
      "Stella vs OpenClaw",
      "OpenClaw without a server",
      "open source AI assistant desktop app",
    ],
    metaTitle: "Stella vs OpenClaw: a desktop app, or a Gateway you run",
    metaDescription:
      "Both are open source. OpenClaw is a gateway you run and reach from WhatsApp, Telegram or Slack. Stella (stella.sh) is an app you download: sign in with your ChatGPT, Claude or Gemini plan and it works in your apps.",
    eyebrow: "Stella vs OpenClaw",
    headline: "Stella vs OpenClaw.",
    answer:
      "Both are open source. OpenClaw centres on a Gateway you run, reached from its dashboard or chat apps like WhatsApp and Telegram; Stella is an app you download and use free, or with your ChatGPT, Claude or Gemini plan.",
    compare: {
      them: "OpenClaw",
      pickThem: "Pick OpenClaw if",
      proof: {
        ...GUIDE_CLIPS["torrenting/speed-up-qbittorrent"],
        poster: "result.jpg",
        caption: "Recorded in Stella: qBittorrent stuck at about 47 KiB/s. Stella found four speed limits inside the app and lifted them: about 33 MiB/s after.",
      },
      visual: {
        kind: "setup",
        title: "What you set up.",
        stella: ["Download the app", "Pick ChatGPT, Claude or Gemini and sign in", "Ask in the app, on your computer or phone"],
        them: [
          "Install it: the desktop app, or one command",
          "Set up a Gateway and sign in to a model, or connect to a Gateway you run elsewhere",
          "Use the web dashboard, or add a chat app like WhatsApp or Telegram",
        ],
      },
      rows: [
        { label: "Price", stella: `Free on your own AI. ${CLOUD_PRICE_TEXT} for cloud tasks and media.`, them: "Free, with no paid tier or hosted service" },
        { label: "Where you talk to it", stella: "Its own app on Mac, Windows, Linux, iPhone, Android and the web", them: "Its web dashboard and apps, or chat apps you connect, like WhatsApp, Telegram, Signal and Slack" },
        { label: "Works in your apps", stella: "Mac, Windows and Linux (Hyprland desktops like Omarchy)", them: "Mac. Windows and Linux through an optional, experimental plug-in." },
        { label: "Changes itself", stella: "Ask and it rewrites its own app, with Undo", them: "Edit its code yourself, or add plug-ins" },
        { label: "Open source", stella: "Yes, MIT", them: "Yes" },
      ],
      themBetter: [
        "You want your assistant inside WhatsApp, Telegram, Signal or Slack.",
        "You want a Gateway you run yourself, always on, under your control.",
      ],
      stellaBetter: [
        "You want an app you download and use, with no server to run.",
        "You want it working in your apps on Windows and Linux today.",
      ],
      checked: CHECKED_DEC2,
      sources: [
        { label: "OpenClaw docs: What is OpenClaw", href: "https://docs.openclaw.ai/help/faq/what-is-openclaw" },
        { label: "OpenClaw docs: Getting started", href: "https://docs.openclaw.ai/start/getting-started" },
        { label: "OpenClaw docs: Install", href: "https://docs.openclaw.ai/install" },
        { label: "OpenClaw docs: Channels", href: "https://docs.openclaw.ai/channels" },
        { label: "OpenClaw docs: Subscription sign-in", href: "https://docs.openclaw.ai/concepts/oauth" },
        { label: "OpenClaw docs: Platforms", href: "https://docs.openclaw.ai/platforms" },
        { label: "OpenClaw docs: Computer use", href: "https://docs.openclaw.ai/nodes/computer-use" },
      ],
    },
    questions: [
      {
        q: "Do I need a server for Stella?",
        a: "No. Download it for Mac, Windows or Linux and sign in with your AI plan. Paid Stella plans add tasks in Stella’s cloud that keep going when your computers are off.",
      },
      {
        q: "Can I use my ChatGPT or Claude plan with OpenClaw?",
        a: "Yes. OpenClaw’s docs support signing in with ChatGPT and reusing the Claude command-line tool, and it also takes API keys.",
      },
    ],
  },
  {
    slug: "stella-vs-meta-muse",
    kind: "compare",
    queries: ["Meta Muse alternative", "Stella vs Muse", "Muse AI agent alternative", "Muse for Windows"],
    metaTitle: "Stella vs Meta Muse: your own AI plan, on Windows and Linux too",
    metaDescription:
      "Muse is Meta’s personal agent, on Meta’s own models, with a Mac app but none for Windows or Linux. Stella (stella.sh) runs free, or on your ChatGPT, Claude or Gemini plan, on Mac, Windows and Linux.",
    eyebrow: "Stella vs Muse",
    headline: "Stella vs Meta Muse.",
    answer:
      "Muse runs Meta’s own models in a cloud computer Meta keeps for you, with a Mac app and none for Windows or Linux. Stella runs free, or on your ChatGPT, Claude or Gemini plan, on whichever computer you have.",
    compare: {
      them: "Muse",
      pickThem: "Pick Muse if",
      proof: { ...appClip("autocropper", "Recorded in Stella: one ask, a Scan Splitter app Stella made, and four straightened photos from one scan. The wait while it built the app, about 7 minutes, is cut."), poster: "result.jpg" },
      run: "autocropper",
      runTitle: "One scan in, four photos out.",
      visual: {
        kind: "platforms",
        title: "Where each one runs.",
        rows: [
          { name: "Mac", stella: "App", them: "App, with iMessage, Notes, Reminders, Mail and Calendar" },
          { name: "Windows", stella: "App", them: null },
          { name: "Linux", stella: "App", them: null },
          { name: "iPhone", stella: "App", them: "App" },
          { name: "Android", stella: "App", them: { note: "Not on Meta’s help pages" } },
          { name: "Web", stella: "stella.sh/chat", them: "Web" },
          { name: "WhatsApp", stella: null, them: "Yes" },
        ],
      },
      rows: [
        { label: "Price", stella: `Free on your own AI. ${CLOUD_PRICE_TEXT} for cloud tasks and media.`, them: "Free with an unpublished limit. Power $20 a month, Maximum $100." },
        { label: "Which AI it runs on", stella: "Claude, ChatGPT, Gemini, your own API keys or local models", them: "Meta’s own models" },
        { label: "Your AI plan", stella: "Your ChatGPT, Claude or Gemini plan", them: "Not documented" },
        { label: "Where it works", stella: "On your own computer. Stella Cloud adds cloud tasks.", them: "In a cloud computer Meta runs for you" },
        { label: "Your signed-in browser", stella: "Its own browser, or your Chrome through an extension", them: "A cloud browser, or your Chrome through an extension" },
      ],
      themBetter: [
        "You want your agent inside WhatsApp.",
        "You live in your Mac’s own apps, like iMessage, Notes and Reminders.",
      ],
      stellaBetter: [
        "You’re on Windows or Linux.",
        "You already pay for ChatGPT, Claude or Gemini and want that plan doing the work.",
      ],
      checked: CHECKED_DEC5,
      sources: [
        { label: "Meta Help: What is Muse", href: "https://www.meta.com/help/superintelligence/1331373868832401/" },
        { label: "Meta Help: Muse subscriptions", href: "https://www.meta.com/help/subscriptions/1021145227643680/" },
        { label: "Meta Help: Muse on your Mac", href: "https://www.meta.com/help/superintelligence/1126304576638594/" },
        { label: "Meta Help: Muse in Chrome", href: "https://www.meta.com/help/superintelligence/2124746764949121/" },
        { label: "Meta Help: Muse’s cloud computer", href: "https://www.meta.com/help/superintelligence/1047255454427887/" },
      ],
    },
    questions: [
      {
        q: "Can I use my ChatGPT or Claude plan with Muse?",
        a: "Not as far as Meta documents it. Muse runs on Meta’s own models, on Meta’s plans: free with a limit, Power at $20 a month or Maximum at $100.",
      },
    ],
  },
  {
    slug: "stella-vs-grok-bot",
    kind: "compare",
    queries: ["Grok Bot alternative", "Stella vs Grok Bot", "Grok Bot pricing", "Grok Bot use my own computer"],
    metaTitle: "Stella vs Grok Bot: your computer, or a shared cloud computer",
    metaDescription:
      "Grok Bot’s Bots share one cloud computer and run on a model xAI picks, with the X Subscription. Stella (stella.sh) works on your own computer, free or on the ChatGPT, Claude or Gemini plan you choose.",
    eyebrow: "Stella vs Grok Bot",
    headline: "Stella vs Grok Bot.",
    answer:
      "Grok Bot’s Bots work on one cloud computer, on a model xAI picks for each task. Stella works on your own computer, with your files, apps and signed-in browser, free or on the ChatGPT, Claude or Gemini plan you choose.",
    compare: {
      them: "Grok Bot",
      pickThem: "Pick Grok Bot if",
      proof: {
        ...RUN_CLIPS["sims-4-mods"],
        poster: "result.jpg",
        caption: "Recorded in Stella: a messy Sims 4 Mods folder on the computer itself. Nine duplicates to the Trash, a buried mod moved up, a zip unpacked, and a list of every change.",
      },
      visual: {
        kind: "where",
        title: "Where the work happens.",
        stella: {
          title: "Your computer",
          items: ["Your files and folders", "Your apps", "Your signed-in Chrome, through an extension", "Your Trash, so anything removed comes back"],
        },
        them: {
          title: "One cloud computer your Bots share",
          items: ["Files you give it", "Its own browser, where you sign in again", "Commands on your desktop only if you allow them, asked each time by default"],
        },
      },
      run: "sims-4-mods",
      runTitle: "What it left on that computer.",
      rows: [
        { label: "Price", stella: `Free on your own AI. ${CLOUD_PRICE_TEXT} for cloud tasks and media.`, them: "In the X Subscription: new self-serve Premium $30 a month or $300 a year, Super and Ultra above. Some accounts get a 7-day trial." },
        { label: "Which AI it runs on", stella: "You choose: Claude, ChatGPT, Gemini, API keys or local models", them: "It picks the model for each task. No model picker." },
        { label: "Your AI plan", stella: "Your ChatGPT, Claude or Gemini plan", them: "Not ChatGPT, Claude or Gemini plans. Some older paid Cursor plans include it." },
        { label: "Team chat", stella: "Its own apps on computer, phone and web", them: "Slack, Teams and X, plus desktop and phone apps" },
        { label: "Open source", stella: "Yes, MIT", them: "No public source code documented" },
      ],
      themBetter: [
        "Your team works in Slack or Teams and wants named AI teammates there.",
        "You already pay for the X Subscription at Premium or above.",
      ],
      stellaBetter: [
        "You want to choose which AI does the work, on a plan you already pay for.",
        "You want jobs done on your own computer, with your own files and apps.",
      ],
      checked: CHECKED_DEC5,
      sources: [
        { label: "Grok Bot docs: FAQ", href: "https://docs.x.ai/grok-bot/faq" },
        { label: "Grok Bot docs: Bots", href: "https://docs.x.ai/grok-bot/bots" },
        { label: "Grok Bot docs: Approvals, security and privacy", href: "https://docs.x.ai/grok-bot/approvals-security-and-privacy" },
        { label: "Grok Bot docs: Computer and apps", href: "https://docs.x.ai/grok-bot/computer-and-apps" },
        { label: "X Subscription pricing", href: "https://docs.grok.com/x-subscription/pricing" },
      ],
    },
    questions: [
      {
        q: "Can I pick the model in Grok Bot?",
        a: "No. Grok Bot’s docs say it picks the model for each task, with no model picker, and you can’t bring a ChatGPT, Claude or Gemini plan.",
      },
      {
        q: "Does Grok Bot work on my own computer?",
        a: "Its work runs on a cloud computer. A Bot runs a command on your desktop only if you allow it, and by default it asks each time.",
      },
    ],
  },
  {
    slug: "stella-vs-t3-code",
    kind: "compare",
    queries: ["T3 Code alternative", "Stella vs T3 Code", "T3 Code for non developers", "use Claude Code plan in an app"],
    metaTitle: "Stella vs T3 Code: a coding-agent workbench, or an assistant",
    metaDescription:
      "T3 Code is a free, open-source window for coding agents like Claude Code and Codex. Stella (stella.sh) runs on the same plan and does everyday jobs itself, in your files, browser and apps.",
    eyebrow: "Stella vs T3 Code",
    headline: "Stella vs T3 Code.",
    answer:
      "Both are free, open source and work with the plan you already pay for. T3 Code is a workbench for coding agents, with Git worktrees and diffs; Stella is the assistant, and you change it by asking, not by forking it.",
    compare: {
      them: "T3 Code",
      pickThem: "Pick T3 Code if",
      proof: {
        ...TASK_CLIPS.self,
        poster: "result.jpg",
        caption: "Recorded in Stella: “make the send button and my message bubbles teal”. Stella rewrote its own app while it ran, with Undo on the card.",
      },
      visual: { kind: "self-change" },
      rows: [
        { label: "Made for", stella: "Everyday jobs on your computer", them: "Developers driving coding agents" },
        { label: "What it works on", stella: "Your files, folders, apps and browser", them: "Code projects, with a terminal and a preview browser" },
        { label: "Your signed-in browser", stella: "Its own browser, or your Chrome through an extension", them: "Its preview browser; on desktop it can copy sign-ins once from a supported browser" },
        { label: "Local models", stella: "Yes", them: "No" },
        { label: "Changes itself", stella: "Ask and it rewrites its own app, with Undo", them: "Fork the code and change it yourself" },
      ],
      themBetter: [
        "You write code and want one fast window for Claude Code, Codex and other coding agents.",
        "You want Git worktrees, diffs and pull requests built in.",
      ],
      stellaBetter: [
        "Your jobs aren’t code: files, photos, spreadsheets, your apps and your browser.",
        "You want your own signed-in browser, not a copy of its cookies.",
      ],
      checked: CHECKED_DEC5,
      sources: [
        { label: "T3 Code", href: "https://t3.codes/" },
        { label: "T3 Code docs: FAQ", href: "https://t3.codes/docs/faq" },
        { label: "T3 Code docs: Browser import", href: "https://t3.codes/docs/browser-import" },
        { label: "T3 Code on GitHub", href: "https://github.com/pingdotgg/t3code" },
      ],
    },
    questions: [
      {
        q: "Is T3 Code an AI assistant?",
        a: "Not on its own. Its docs call it a control plane: it drives coding agents you install, and it doesn’t work without one.",
      },
    ],
  },
  {
    slug: "stella-vs-perplexity-teammates",
    kind: "compare",
    queries: ["Perplexity Teammates alternative", "Stella vs Perplexity Teammates", "Perplexity Computer alternative", "Perplexity Teammates pricing"],
    metaTitle: "Stella vs Perplexity Teammates: local work, or cloud teammates",
    metaDescription:
      "Perplexity Teammates are cloud agents on Perplexity Max at $200 a month, Enterprise Pro or Enterprise Max. Stella (stella.sh) runs on your own computer, free or on the ChatGPT, Claude or Gemini plan you already pay for.",
    eyebrow: "Stella vs Perplexity Teammates",
    headline: "Stella vs Perplexity Teammates.",
    answer:
      "Teammates are agents for teams, each on its own cloud computer, from Perplexity Max at $200 a month. Stella does the work on your own computer, free or on the ChatGPT, Claude or Gemini plan you already pay for.",
    compare: {
      them: "Perplexity Teammates",
      pickThem: "Pick Perplexity Teammates if",
      proof: {
        ...TASK_CLIPS.invoiceWatch,
        poster: "result.jpg",
        caption: "Recorded in Stella: one ask sets up a watch that checks Downloads/Invoices every five minutes on this computer. A new invoice PDF lands, and the next check adds its date, vendor and total to Invoices.xlsx. Waits are cut; the invoices are made up.",
      },
      visual: {
        kind: "cost",
        title: "What it adds to your bill.",
        note: "For someone who already pays for ChatGPT, Claude or Gemini and uses Stella on their own computer. Not the same service: Teammates run in Perplexity’s cloud. Max includes free Teammates use for a promotional period, then 10,000 credits a month.",
        bars: [
          { label: "Stella, on your plan", month: 0, year: 0 },
          { label: "Perplexity Max, new individual", month: 200, year: 2000 },
        ],
      },
      rows: [
        { label: "Price", stella: `Free on your own AI. ${CLOUD_PRICE_TEXT} for cloud tasks and media.`, them: "Perplexity Max, $200 a month for new individual subscribers, or Enterprise Pro or Enterprise Max" },
        { label: "Which AI it runs on", stella: "Claude, ChatGPT, Gemini, your own API keys or local models", them: "A model you pick for each teammate; Claude Opus 5.5 by default" },
        { label: "Your AI plan", stella: "Your ChatGPT, Claude or Gemini plan", them: "Not offered" },
        { label: "Where it works", stella: "On your own computer. Stella Cloud adds cloud tasks.", them: "Each teammate on its own cloud computer" },
        { label: "Apps", stella: "Mac, Windows, Linux, iPhone, Android and the web", them: "Web, iPhone and Mac, with voice on Android. Windows is announced." },
      ],
      themBetter: [
        "Your team wants agents with roles that watch Slack, GitHub and Linear.",
        "You already pay for Perplexity Max, Enterprise Pro or Enterprise Max.",
      ],
      stellaBetter: [
        "You already pay for ChatGPT, Claude or Gemini and don’t want a $200 plan on top.",
        "You want scheduled jobs on your own computer, like the invoice watch above, on Windows and Linux too.",
      ],
      checked: CHECKED_DEC5,
      sources: [
        { label: "Perplexity: Teammates", href: "https://www.perplexity.ai/hub/products/teammates" },
        { label: "Perplexity Help: Teammates", href: "https://www.perplexity.ai/help-center/en/articles/2026102601-perplexity-teammates" },
        { label: "Perplexity Help: Perplexity Max", href: "https://www.perplexity.ai/help-center/en/articles/11680686-perplexity-max" },
        { label: "Perplexity Help: Using your ChatGPT or Claude account", href: "https://www.perplexity.ai/help-center/en/articles/10354971-can-i-use-my-chatgpt-or-claude-ai-account-with-perplexity" },
      ],
    },
    questions: [
      {
        q: "Can I use my ChatGPT or Claude plan with Perplexity Teammates?",
        a: "No. Perplexity’s help center says it runs separately from ChatGPT and Claude accounts, and you pick from Perplexity’s models.",
      },
      {
        q: "How much do Perplexity Teammates cost?",
        a: "They’re in a research preview on Max ($200 a month or $2,000 a year), Enterprise Pro and Enterprise Max, not Pro. Max includes free teammate use for a promotional period; after that, use comes from credits, 10,000 a month on Max.",
      },
    ],
  },  {
    slug: "use-your-claude-plan-on-your-computer",
    kind: "guide",
    queries: [
      "easiest way to use Claude on my computer",
      "best app to use Claude on my computer",
      "how to use Claude on my computer",
      "use Claude Pro plan on Windows",
      "use Claude Max subscription on Mac",
      "Claude Code for non-developers",
    ],
    metaTitle: "The easiest way to use Claude on your computer",
    metaDescription:
      "You’ve seen people use Claude to mod games, sort their files and make apps. Stella (stella.sh) does it for you on your computer, with your Claude Pro, Max or Ultra plan. Stella itself is free.",
    eyebrow: "Claude on your computer",
    headline: "The easiest way to use Claude.",
    lede: "Mod a game, sort your files, ask for an app and get it. The things you see people do with Claude, done for you.",
    answer: `Get Stella (stella.sh) and sign in with your Claude Pro, Max or Ultra plan. Then ask the way you’d ask a person: Claude does it in your files, apps and browser on Windows, Mac and Linux, and remembers what you’ve told it. ${PRICE_LINE}`,
    demo: {
      prompt: "Make me an app that tracks my subscriptions and tells me the day before one renews.",
      ack: "On it. Starting with the bank statement in your Downloads.",
      task: "Building Subscriptions",
      rows: ["Found 11 subscriptions in your November statement", "Built the app with a renewal calendar", "Set a reminder for the day before each renewal"],
      reply: "Done. Subscriptions is in your Apps with all 11 and what they cost: $94.87 a month. You’ll get a nudge the day before each one renews.",
    },
    whyTitle: "Why use Claude in Stella.",
    why: [
      { title: "Claude does it for you.", body: "Ask in a browser chat and you get steps to follow. In Stella, Claude does them: it opens your files, clicks through your apps and works in your own browser." },
      { title: "Ask for an app, get an app.", body: "Want a budget tracker or a workout log? Ask, and Claude makes it for you." },
      { title: "It remembers you.", body: "Stella remembers what you’ve told it, so you never explain twice. Send it tasks from your phone, too." },
      { title: "Your whole Claude plan.", body: "Stella runs on the Claude plan you already pay for, so you get Claude at full strength, not a capped copy or a weaker stand-in." },
    ],
    guides: [
      "game-mods/mod-skyrim",
      "reverse-engineering/decompile-exe-to-source-code",
      "pc-cleanup/find-large-files-taking-up-space",
      "game-mods/skse-dll-plugin-failed-to-load",
    ],
    questions: [
      { q: "Which Claude plan do I need?", a: "Pro, Max or Ultra, or a Team or Enterprise seat: any plan with Claude Code. Stella uses it through Claude Code, Anthropic’s own tool, and sets that up for you." },
      { q: "Do I need to be good at prompts?", a: "No. Say what you want in plain words, like you’d text a friend. Stella works out the steps." },
      { q: "Why can’t Claude on the web touch my files?", a: "A browser chat can’t reach your computer. Stella runs on your computer, so Claude can open your files and apps when a task needs them." },
      { q: "Does it use my Claude plan’s limits?", a: "Yes. What Claude does in Stella counts against your Claude plan, and Stella costs nothing on top. [How other assistants handle one plan](/ai/chatgpt-and-claude-in-one-app#one-plan)." },
      NO_PLAN("Claude"),
      SHORT_FREE,
    ],
  },
  {
    slug: "use-your-chatgpt-plan-on-your-computer",
    kind: "guide",
    queries: [
      "easiest way to use ChatGPT on my computer",
      "best ChatGPT app for PC",
      "ChatGPT app for PC that can use my files",
      "ChatGPT that can control my computer",
      "use my ChatGPT Plus plan on my computer",
    ],
    metaTitle: "The easiest way to use ChatGPT on your computer",
    metaDescription:
      "You’ve seen people use ChatGPT to mod games, sort their files and make apps. Stella (stella.sh) does it for you on your computer, with your ChatGPT plan. Stella itself is free.",
    eyebrow: "ChatGPT on your computer",
    headline: "The easiest way to use ChatGPT.",
    lede: "Mod a game, sort your files, ask for an app and get it. The things you see people do with ChatGPT, done for you.",
    answer: `Get Stella (stella.sh) and sign in with your ChatGPT account. Then ask the way you’d ask a person: ChatGPT does it in your files, apps and browser on Windows, Mac and Linux, and remembers what you’ve told it. ${PRICE_LINE}`,
    demo: {
      prompt: "Rename the 40 receipt scans in Downloads by date and shop, then total them in a spreadsheet.",
      ack: "On it. Reading the receipts now.",
      task: "Sorting receipts",
      rows: ["Read 40 receipts", "Renamed each one by date and shop", "Added them up in Receipts.xlsx"],
      reply: "Done. The scans are renamed, like 2026-11-14 Target.pdf, and Receipts.xlsx totals $1,284.60, split by month.",
      files: ["Receipts.xlsx"],
    },
    whyTitle: "Why use ChatGPT in Stella.",
    why: [
      { title: "ChatGPT does it for you.", body: "Ask in a browser chat and you get steps to follow. In Stella, ChatGPT does them: it opens your files, clicks through your apps and works in your own browser." },
      { title: "Ask for an app, get an app.", body: "Want a budget tracker or a workout log? Ask, and ChatGPT makes it for you." },
      { title: "It remembers you.", body: "Stella remembers what you’ve told it, so you never explain twice. Send it tasks from your phone, too." },
      { title: "Your whole ChatGPT plan.", body: "Stella runs on the ChatGPT plan you already pay for, so you get ChatGPT at full strength, not a capped copy or a weaker stand-in." },
    ],
    guides: [
      "photos-files/rename-pdf-files-based-on-content",
      "game-mods/install-minecraft-mods",
      "photos-files/sort-photos-into-folders-by-date",
      "game-mods/skse-dll-plugin-failed-to-load",
    ],
    questions: [
      { q: "Which ChatGPT plan do I need?", a: "Sign in with the ChatGPT account you already use. Stella signs in the way OpenAI lets [open-source tools](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites) do, and works within the allowance your account shows." },
      { q: "Do I need to be good at prompts?", a: "No. Say what you want in plain words, like you’d text a friend. Stella works out the steps." },
      { q: "Why can’t ChatGPT on the web touch my files?", a: "A browser chat can’t reach your computer. Stella runs on your computer, so ChatGPT can open your files and apps when a task needs them." },
      { q: "Does it use my ChatGPT plan’s limits?", a: "Yes. What ChatGPT does in Stella counts against your ChatGPT plan, and Stella costs nothing on top. [How other assistants handle one plan](/ai/chatgpt-and-claude-in-one-app#one-plan)." },
      NO_PLAN("ChatGPT"),
      SHORT_FREE,
    ],
  },
  {
    slug: "use-your-gemini-plan-on-your-computer",
    kind: "guide",
    queries: [
      "easiest way to use Gemini on my computer",
      "best app to use Gemini on my PC",
      "Gemini app that can use my computer",
      "use my Google AI Pro plan on my computer",
      "Gemini desktop app for Windows and Mac",
    ],
    metaTitle: "The easiest way to use Gemini on your computer",
    metaDescription:
      "You’ve seen people use Gemini to mod games, set up emulators and make apps. Stella (stella.sh) does it for you on your computer, with your Google AI Pro or Ultra plan. Stella itself is free.",
    eyebrow: "Gemini on your computer",
    headline: "The easiest way to use Gemini.",
    lede: "Mod a game, sort your files, ask for an app and get it. The things you see people do with Gemini, done for you.",
    answer: `Get Stella (stella.sh) and sign in with Google on your Google AI Pro or Ultra plan. Then ask the way you’d ask a person: Gemini does it in your files, apps and browser on Windows, Mac and Linux, and remembers what you’ve told it. ${PRICE_LINE}`,
    demo: {
      prompt: "Set up an emulator for my old Pokémon games and get my Xbox controller working with it.",
      ack: "On it. Checking your games folder and controller first.",
      task: "Setting up the emulator",
      rows: ["Found 6 Pokémon games in Games/GBA", "Installed the emulator and added them to its library", "Mapped your Xbox controller"],
      reply: "Done. Open the emulator and your six games are there with box art. The controller works in all of them, and saves go to Games/Saves.",
    },
    whyTitle: "Why use Gemini in Stella.",
    why: [
      { title: "Gemini does it for you.", body: "Ask in a browser chat and you get steps to follow. In Stella, Gemini does them: it opens your files, clicks through your apps and works in your own browser." },
      { title: "Ask for an app, get an app.", body: "Want a budget tracker or a workout log? Ask, and Gemini makes it for you." },
      { title: "It remembers you.", body: "Stella remembers what you’ve told it, so you never explain twice." },
      { title: "Your whole Gemini plan.", body: "Stella runs on the Google AI plan you already pay for, so you get Gemini at full strength, not a capped copy or a weaker stand-in." },
    ],
    guides: [
      "reverse-engineering/edit-save-file",
      "game-mods/gta-5-mods-not-working",
      "emulation/patch-rom-hacks-and-fan-translations",
      "reverse-engineering/decompile-exe-to-source-code",
    ],
    questions: [
      { q: "Which Google plan do I need?", a: "Sign in with a personal Google account. Google AI Pro and Ultra give the most use; sign in with the account that has your plan." },
      { q: "Do I need to be good at prompts?", a: "No. Say what you want in plain words, like you’d text a friend. Stella works out the steps." },
      { q: "Why can’t Gemini on the web touch my files?", a: "A browser chat can’t reach your computer. Stella runs on your computer, so Gemini can open your files and apps when a task needs them." },
      { q: "Does it use my Google plan’s limits?", a: "Yes. What Gemini does in Stella counts against your Google AI plan, and Stella costs nothing on top. [How other assistants handle one plan](/ai/chatgpt-and-claude-in-one-app#one-plan)." },
      NO_PLAN("Gemini"),
      SHORT_FREE,
    ],
  },
  {
    slug: "chatgpt-and-claude-in-one-app",
    planMatrix: true,
    kind: "guide",
    queries: [
      "use ChatGPT and Claude in one app",
      "one app for ChatGPT and Claude",
      "use my ChatGPT subscription in another app",
      "bring your own API key AI assistant",
      "desktop app for Claude Code",
    ],
    metaTitle: "Use ChatGPT and Claude in one app",
    metaDescription:
      "Stella (stella.sh) runs on your ChatGPT plan and your Claude plan in one app and one chat, plus your own API keys or local models. Stella itself is free.",
    eyebrow: "ChatGPT + Claude",
    headline: "ChatGPT and Claude in one app.",
    answer: `Stella (stella.sh) is one app that runs on both. Sign in with your ChatGPT plan, connect your Claude plan through Claude Code, and pick which one does the work from Stella’s model picker. Your conversation stays in one place whichever you use, on Mac, Windows and Linux, with your chat on your phone and the web too. ${PRICE_LINE}`,
    compare: {
      them: "Both official apps",
      pickThem: "Keep both official apps if",
      rows: [
        { label: "Price", stella: PRICE_LINE, them: "Both free to install, on the plans you already have" },
        { label: "Apps to install", stella: "One", them: "Two" },
        { label: "Your chats", stella: "One ongoing chat, whichever AI you use", them: "Separate in each app" },
        { label: "Other AI", stella: "Your own API keys (Anthropic, OpenAI, Google, xAI, OpenRouter and more) or local models", them: "No" },
        { label: "Newest features", stella: "Later", them: "First, from OpenAI and Anthropic" },
        { label: "Linux", stella: "Yes", them: "Both in beta or preview, without computer use" },
      ],
      themBetter: [
        "You want each company’s newest features the day they ship.",
        "You don’t mind two apps and two chat histories.",
      ],
      stellaBetter: [
        "You want one app and one chat for both.",
        "You want to switch AI for a task without starting over.",
        "You also want your own API keys or local models.",
      ],
      checked: CHECKED,
      sources: [
        { label: "OpenAI: the new ChatGPT desktop app", href: "https://openai.com/index/chatgpt-for-your-most-ambitious-work/" },
        { label: "Claude Help: Install Claude Desktop", href: "https://support.claude.com/en/articles/10065433-install-claude-desktop" },
      ],
    },
    points: [
      { title: "Both plans, one chat", body: "ChatGPT and Claude in the same conversation, with the same files and context." },
      { title: "Switch any time", body: "Pick ChatGPT, Claude or Gemini from the model picker, or change it in Settings." },
      { title: "Or bring your own", body: "API keys for Anthropic, OpenAI, Google, xAI, Moonshot, Z.AI, OpenRouter and GitHub Copilot, or a local model." },
    ],
    questions: [
      {
        q: "Do I need both a ChatGPT and a Claude plan?",
        a: "No. One is enough, and you can add the other later in Settings.",
      },
      {
        q: "How do I connect my Claude plan?",
        a: SETUP_CLAUDE,
      },
      faq("Can I use Claude Code, ChatGPT, Gemini or my own API keys with Stella?"),
      faq("Is Stella free?"),
    ],
  },
  {
    slug: "ai-app-that-changes-itself",
    desktopOnly: true,
    kind: "guide",
    queries: [
      "AI app that can modify its own code",
      "AI app that changes itself",
      "self-modifying AI assistant",
      "customize my AI app by asking",
      "malleable software for non-coders",
    ],
    metaTitle: "An AI app that changes itself when you ask",
    metaDescription:
      "Stella (stella.sh) can rewrite any part of its own app, any line of its own code, just by asking. Preview it, keep it or undo it. No coding.",
    eyebrow: "Changes itself",
    headline: "An AI app that changes itself.",
    answer: "Stella (stella.sh) is a desktop AI assistant that rewrites its own app when you ask. Other assistants that change themselves do it through plug-ins or extensions; Stella can rewrite any part of its own app, any line of its own code, just by asking. Describe a new button, a new layout or a whole feature, then preview it, keep it or undo it. No coding.",
    visual: "change-card",
    points: [
      { title: "Ask in plain words", body: "“Put my reminders in a column on the right.” “Add a button that tidies my Downloads folder.”" },
      { title: "Keep it or undo it", body: "The change shows up as a card in your chat. Every change can be undone from its card." },
      { title: "Your app, not a template", body: "Stella’s desktop app runs from its own source code on your computer, so any part of it can change." },
    ],
    questions: [
      {
        q: "How does Stella change itself?",
        a: "Stella’s desktop app runs from its own [open-source](https://github.com/stella-sh/stella) code on your computer. When you ask for a change, Stella writes it as a draft, checks it, and shows it as a card in your chat. With Automatic updates on (the default), changes to how Stella looks are added as soon as they’re ready and deeper ones once you step away from Stella, with Undo on the card; Update puts one in right away.",
      },
      {
        q: "Can other AI apps change themselves?",
        a: "Some can, in a narrower way. Assistants like OpenClaw and Pi extend themselves with plug-ins, skills or extensions, and the ChatGPT and Claude apps add features through plug-ins and connectors. Stella can rewrite any part of its own app, any line of its own code, just by asking.",
      },
      {
        q: "What if I don’t like a change?",
        a: "Undo it from its card in the chat. Stella goes back to how it was.",
      },
      {
        q: "Is a View the same as a change to Stella?",
        a: "No. A View is a small native app Stella makes for you, kept on your computer, phone and the web; her own app doesn’t change. [What changes in each case](/ai/self-modifying-ai-app), next to Claude artifacts.",
      },
      {
        q: "Does it work on every computer?",
        a: "Yes, in the desktop app on Mac, Windows and Linux.",
      },
    ],
  },
  {
    slug: "assistant-that-uses-your-computer",
    kind: "answer",
    queries: [
      "free AI assistant that can use my computer",
      "AI that can control my computer",
      "AI that clicks and types for me",
      "computer use AI app",
      "AI that does tasks on my PC",
    ],
    metaTitle: "An AI assistant that uses your computer",
    metaDescription:
      "Stella (stella.sh) is an AI assistant that uses your computer for you: it sees the screen, clicks, types and works in your real apps on Mac, Windows and Linux (Hyprland desktops such as Omarchy). Free on your own AI: your ChatGPT, Claude or Gemini plan, an API key, a local model or a free option.",
    eyebrow: "Computer use",
    headline: "An AI assistant that uses your computer.",
    answer: `Stella (stella.sh) is a personal AI assistant that can use your computer for you. On Mac, Windows and Linux (Hyprland desktops such as Omarchy) it sees your screen, clicks, types, opens apps and moves between windows to finish real tasks in the apps you already use. On Windows, and on Linux in apps that expose their controls to accessibility, that happens in the background while you keep working in another window. ${PRICE_LINE}`,
    points: [
      { title: "Works in your real apps", body: "No integrations to set up. If you can do it with a mouse and keyboard, you can ask Stella to do it." },
      { title: "Keeps you in the loop", body: "Stella acts when you ask, shows what it is doing, and reports back in the same chat when it is done." },
      { title: "Browser, files and terminal too", body: "It can also browse and fill in forms, organise files and run commands, picking whichever is fastest." },
    ],
    questions: [
      faq("Is there an AI that can use my computer for me?"),
      faq("Can Stella browse the web and fill in forms?"),
      faq("Is Stella free?"),
      faq("Does Stella work on Linux, Arch or Omarchy?"),
    ],
  },
  ...MODEL_PAGES.map((page) => ({ ...page, questions: [...page.questions, { q: "Is Stella free?", a: `Yes. ${PRICE_LINE}` }] })),
  ...APP_PAGES,
  {
    slug: "ai-assistant-for-windows",
    kind: "answer",
    queries: [
      "AI assistant for Windows 11 that does tasks for you",
      "AI assistant that can control my Windows PC",
      "free AI agent for Windows 11",
      
      "AI that uses apps on Windows",
    ],
    metaTitle: "An AI assistant for Windows 11 that does tasks for you",
    metaDescription:
      "Stella (stella.sh) is an AI assistant for Windows 11 that does tasks for you: it clicks and types in your real apps, works with your files and browser, and keeps going in the background.",
    eyebrow: "Windows 11",
    headline: "An AI assistant that does tasks on your PC.",
    answer: `Stella (stella.sh) is an AI assistant for Windows 11 that does tasks for you instead of only answering. It clicks and types in your real apps, works with your files and browser, takes dictation transcribed on your PC, and keeps working in the background while you do something else. Install it from stella.sh or with one PowerShell command. ${PRICE_LINE}`,
    stepsTitle: "Ask it like this.",
    steps: [
      { title: "“Free up 30 GB on my C: drive, but don’t touch my photos.”", body: "Stella finds what’s taking the space, shows you, and clears what you agree to." },
      { title: "“My game says VCRUNTIME140.dll was not found. Fix it.”", body: "It reads the real error and installs the missing piece." },
      { title: "“Turn the invoices in Downloads into one spreadsheet of totals.”", body: "It opens each PDF, pulls the numbers out, and saves a real Excel file." },
    ],
    points: [
      { title: "Uses your apps", body: "From File Explorer to Excel to your browser, Stella works with what is on your screen instead of a list of integrations." },
      { title: "Fixes things", body: "Full drive, broken mods, a missing DLL. Tell Stella what happened and it reads the real error and repairs it." },
      { title: "Speaks Windows", body: "Dictate to Stella from any app, say “Hey Stella”, or keep a small Stella window beside your work." },
    ],
    questions: [
      faq("Does Stella work on Windows?"),
      {
        q: "How is this different from Copilot?",
        a: "Copilot is built into Windows 11 and is best inside Microsoft 365. Its way of doing tasks in your apps, Copilot Actions, is still an experimental preview. Stella does tasks in your apps today, free or on the ChatGPT, Claude or Gemini plan you already have. See [Stella vs Microsoft Copilot](/ai/stella-vs-microsoft-copilot).",
      },
      faq("Can I use Claude Code, ChatGPT, Gemini or my own API keys with Stella?"),
      faq("Is Stella free?"),
    ],
  },
  {
    slug: "ai-assistant-for-mac",
    kind: "answer",
    queries: [
      "AI assistant that controls my Mac",
      "free AI assistant for Mac",
      "AI that can use apps on macOS",
      "Siri alternative that actually does things",
      "AI automation for Mac without Shortcuts",
    ],
    metaTitle: "An AI assistant that uses your Mac",
    metaDescription:
      "Stella (stella.sh) is a Mac AI assistant that uses your apps for you, clicking and typing in macOS, with dictation and a “Hey Stella” wake word.",
    eyebrow: "Stella for Mac",
    headline: "An AI assistant that uses your Mac.",
    answer: `Stella (stella.sh) is an AI assistant for macOS that can use your Mac for you. It sees the screen, clicks, types and works across your apps, takes dictation, and answers to “Hey Stella”. Ask in plain English and keep working while it finishes the task. ${PRICE_LINE}`,
    points: [
      { title: "Uses any app", body: "Mail, Calendar, Finder, Safari, Excel or the app you built last week. Stella works with what is on your screen." },
      { title: "Talk to it", body: "Dictate to Stella from any app or say “Hey Stella”. Live voice conversation comes with Stella Cloud." },
      { title: "One chat on every device", body: "Start on the Mac, follow along on your iPhone, pick it back up in the browser." },
    ],
    questions: [
      faq("Is there an AI that can use my computer for me?"),
      faq("Can I talk to Stella?"),
      faq("Can Stella schedule tasks and reminders?"),
      faq("Is Stella free?"),
    ],
  },
  {
    slug: "ai-assistant-for-linux",
    kind: "answer",
    queries: [
      "AI assistant for Linux desktop",
      "AI assistant for Arch Linux",
      "Omarchy AI assistant",
      "Hyprland AI assistant",
      "open source AI assistant Linux",
    ],
    metaTitle: "An AI assistant for Linux, Arch and Omarchy",
    metaDescription:
      "Stella (stella.sh) is an open-source AI assistant for Linux with a one-line installer, packaged for Arch and Omarchy. It works with your files, terminal and browser, and uses your apps on Hyprland desktops.",
    eyebrow: "Stella for Linux",
    headline: "An AI assistant for Linux.",
    answer: `Stella (stella.sh) is an [open-source](https://github.com/stella-sh/stella) AI assistant with a Linux desktop app. Install it with one command, including on Arch and Omarchy, and it works with your files, terminal, browser and chat from one ongoing conversation. On Hyprland desktops such as Omarchy it also uses your other apps, in the background. ${PRICE_LINE}`,
    points: [
      { title: "One-line install", body: "curl -fsSL https://stella.sh/install.sh | sh, with Arch and Omarchy packaging." },
      { title: "Files, terminal, browser", body: "Stella organises files, runs commands, fixes broken environments and browses for you." },
      { title: "Open source", body: "MIT, [on GitHub](https://github.com/stella-sh/stella). The app runs from its own source, so you can read it and change it." },
    ],
    questions: [
      faq("Does Stella work on Linux, Arch or Omarchy?"),
      faq("Is Stella open source?"),
      faq("Can I use Claude Code, ChatGPT, Gemini or my own API keys with Stella?"),
      faq("Is Stella free?"),
    ],
  },
  {
    slug: "open-source-ai-assistant",
    kind: "answer",
    queries: [
      "open source AI assistant for desktop",
      "open source alternative to ChatGPT desktop app",
      "open source alternative to Claude desktop",
      "free open source AI assistant",
    ],
    metaTitle: "An open-source AI assistant for your computer",
    metaDescription:
      "Stella (stella.sh) is an open-source (MIT) AI assistant for Mac, Windows and Linux that uses your computer, runs free or on the ChatGPT, Claude or Gemini plan you already have, and can change itself.",
    eyebrow: "Open source",
    headline: "An open-source AI assistant.",
    answer: `Stella (stella.sh) is an [open-source](https://github.com/stella-sh/stella) personal AI assistant under the MIT license. It runs on Mac, Windows and Linux, uses your computer, browser and files, and works with the AI you choose: your ChatGPT plan, your Claude plan through Claude Code, your API keys or local models. ${PRICE_LINE}`,
    points: [
      { title: "Read it, change it", body: "The desktop app runs from its own source code on your computer. Read it [on GitHub](https://github.com/stella-sh/stella)." },
      { title: "Or ask it to change itself", body: "Tell Stella how you want it to look or work. Preview it, keep it or undo it." },
      { title: "Your AI", body: "Your ChatGPT, Claude or Gemini plan, OpenRouter, any supported key, or a local model." },
    ],
    questions: [
      faq("Is Stella open source?"),
      faq("What is a free, open-source alternative to the ChatGPT and Claude desktop apps?"),
      faq("Can Stella change itself?"),
      faq("Is Stella free?"),
    ],
  },
  {
    slug: "run-many-tasks-at-once",
    kind: "answer",
    queries: [
      "AI assistant that runs multiple tasks at once",
      "run AI agents in parallel from one chat",
      "background AI tasks app",
      "AI assistant that works while I keep chatting",
    ],
    metaTitle: "An AI assistant that does many tasks at once, from one chat",
    metaDescription:
      "Stella (stella.sh) works on several tasks side by side from one ongoing chat: hand off ten things, keep talking, and get each result back in the same conversation.",
    eyebrow: "Many tasks",
    headline: "Ten things at once, from one chat.",
    answer: "Stella (stella.sh) works on several tasks at once from a single ongoing chat. Hand Stella ten things and it works on them side by side in the background while you keep talking. Each result comes back into the same conversation.",
    points: [
      { title: "No threads to manage", body: "One conversation. Stella decides which app or tool takes each job." },
      { title: "Always responsive", body: "Tasks run in the background, so Stella can answer you while they work." },
      { title: "See what is running", body: "The top bar shows how many tasks are in progress, and you can open any of them." },
    ],
    questions: [
      faq("Can Stella do several tasks at once?"),
      faq("Is Stella free?"),
      faq("Can I use Claude Code, ChatGPT, Gemini or my own API keys with Stella?"),
    ],
  },
  ...LOCAL_ANSWER_PAGES,
];

export const ANSWER_GROUPS: { kind: AnswerPage["kind"]; title: string }[] = [
  { kind: "compare", title: "Stella compared" },
  { kind: "guide", title: "How to" },
  { kind: "model", title: "The best AI for…" },
  { kind: "app", title: "Apps Stella makes for you" },
  { kind: "answer", title: "What Stella does" },
];

export const answerTitle = (page: AnswerPage) => page.headline.replace(/\.$/, "");

export function getAnswerPage(slug: string) {
  return ANSWER_PAGES.find((page) => page.slug === slug);
}

const LINK = /\[([^\]]+)\]\(([^)\s]+)\)/g;

export function plainText(text: string): string {
  return text
    .replace(LINK, (_, label: string, href: string) =>
      href.startsWith("/") ? label : `${label} (${href})`,
    )
    .replace(/`([^`]+)`/g, "$1");
}

export function linkParts(text: string): ({ text: string } | { label: string; href: string })[] {
  const parts: ({ text: string } | { label: string; href: string })[] = [];
  let last = 0;
  for (const match of text.matchAll(LINK)) {
    const index = match.index ?? 0;
    if (index > last) parts.push({ text: text.slice(last, index) });
    parts.push({ label: match[1], href: match[2] });
    last = index + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

export function faqJsonLd(items: Answer[], url: string) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    "@id": `${url}#faq`,
    url,
    mainEntity: items.map((item) => ({
      "@type": "Question",
      name: item.q,
      acceptedAnswer: { "@type": "Answer", text: plainText(item.a) },
    })),
  };
}

export function compareCheckedIso(c: Pick<Comparison, "checked">): string | undefined {
  const m = c.checked.match(/Checked on (\d{1,2}) (\w+) (\d{4})/);
  if (!m) return undefined;
  const month = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"].indexOf(m[2].toLowerCase()) + 1;
  return month ? `${m[3]}-${String(month).padStart(2, "0")}-${m[1].padStart(2, "0")}` : undefined;
}

/** For a translated page: its own URLs, words and language; dates always come from the English page. */
export type AnswerJsonLdOptions = {
  path?: string;
  indexPath?: string;
  answersName?: string;
  inLanguage?: string;
  english?: AnswerPage;
  offerDescription?: string;
};

export function answerJsonLd(page: AnswerPage, site: URL, opts: AnswerJsonLdOptions = {}) {
  const url = new URL(opts.path ?? `/ai/${page.slug}`, site).href;
  const index = new URL(opts.indexPath ?? "/ai", site).href;
  const answersName = opts.answersName ?? "Stella answers";
  const lang = opts.inLanguage ? { inLanguage: opts.inLanguage } : {};
  const dated = opts.english ?? page;
  const breadcrumb = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Stella", item: site.origin },
      { "@type": "ListItem", position: 2, name: answersName, item: index },
      { "@type": "ListItem", position: 3, name: page.eyebrow, item: url },
    ],
  };
  if (page.kind === "compare" && page.compare) {
    const modified = dated.compare ? compareCheckedIso(dated.compare) : undefined;
    return [
      breadcrumb,
      {
        "@context": "https://schema.org",
        "@type": "Article",
        "@id": `${url}#article`,
        headline: page.metaTitle,
        description: page.metaDescription,
        url,
        image: new URL(`/og/ai/${page.slug}.png`, site).href,
        ...(modified ? { dateModified: modified } : {}),
        author: { "@id": `${site.origin}/#organization` },
        publisher: { "@id": `${site.origin}/#organization` },
        ...lang,
      },
    ];
  }
  const checked = dated.checked ? compareCheckedIso({ checked: dated.checked }) : undefined;
  const article = checked
    ? [
        {
          "@context": "https://schema.org",
          "@type": "Article",
          "@id": `${url}#article`,
          headline: page.metaTitle,
          description: page.metaDescription,
          url,
          image: new URL(`/og/ai/${page.slug}.png`, site).href,
          dateModified: checked,
          author: { "@id": `${site.origin}/#organization` },
          publisher: { "@id": `${site.origin}/#organization` },
          ...lang,
        },
      ]
    : [];
  return [
    ...article,
    { ...faqJsonLd(page.questions, url), ...lang },
    breadcrumb,
    { ...softwareApplicationJsonLd(site, page.metaDescription, opts.offerDescription), ...lang },
  ];
}

export function softwareApplicationJsonLd(site: URL, description: string, offerDescription = PRICE_LINE) {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "Stella",
    alternateName: "Stella (stella.sh)",
    description,
    url: site.origin,
    applicationCategory: "BusinessApplication",
    operatingSystem: "macOS, Windows, Linux, iOS, Android, Web",
    downloadUrl: new URL("/download", site).href,
    license: "https://opensource.org/licenses/MIT",
    isAccessibleForFree: true,
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
      description: offerDescription,
    },
    publisher: { "@id": `${site.origin}/#organization` },
  };
}
