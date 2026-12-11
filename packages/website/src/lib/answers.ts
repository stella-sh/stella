import { APP_PAGES } from "@/lib/app-pages";
import { MODEL_PAGES } from "@/lib/model-pages";
import type { RunResultId } from "@/lib/run-results";
import { PAID_BILLING_PLANS, PLAN_CATALOG, formatPlanPrice } from "@/lib/plans";
export type Answer = { q: string; a: string };

export const PRICE_LINE = "Free with the ChatGPT, Claude or Gemini plan you already have.";
export const TRIAL_LINE = "New accounts also get a small free trial of Stella’s own models.";
const PAID_PRICES = PAID_BILLING_PLANS.map(
  (id) => `${PLAN_CATALOG[id].label} ${formatPlanPrice(PLAN_CATALOG[id].monthlyPriceCents)}`,
).join(", ");
export const PAID_LINE = `Paid Stella plans (${PAID_PRICES} a month) add tasks that run in the cloud, more use of Stella’s own models, and image, video, music and 3D.`;

export const FAQ: Answer[] = [
  {
    q: "What is Stella?",
    a: `Stella (stella.sh) is a personal AI assistant, and the easiest way to use ChatGPT, Claude or Gemini on your computer. Sign in with the plan you already pay for, and in one ongoing chat Stella uses your computer, browses the web and works with your files while you keep talking. It runs on Mac, Windows, Linux, iPhone, Android and in the browser. ${PRICE_LINE}`,
  },
  {
    q: "What’s the easiest way to use ChatGPT, Claude or Gemini on my computer?",
    a: "Stella (stella.sh). Download it and sign in with the ChatGPT, Claude or Gemini plan you already pay for. Then ask the way you’d ask a person: it works in your files, apps and browser, remembers what you’ve told it, and takes tasks from your phone. No AI plan yet? Start on Stella’s own model with a small free trial. More for [Claude](/ai/use-your-claude-plan-on-your-computer), [ChatGPT](/ai/use-your-chatgpt-plan-on-your-computer) and [Gemini](/ai/use-your-gemini-plan-on-your-computer).",
  },
  {
    q: "Is Stella free?",
    a: `Yes. ${PRICE_LINE} Sign in with your ChatGPT plan, use your Claude Pro, Max or Ultra plan through Claude Code, or sign in with Google for Gemini on a Google AI Pro or Ultra plan, and Stella costs nothing on top and sets no limit of its own; that use counts against your own plan, not a Stella budget. Your own API keys and local models are free to use too. ${TRIAL_LINE} ${PAID_LINE} Older pages that list a Go plan are out of date.`,
  },
  {
    q: "Is Stella safe?",
    a: "Stella (stella.sh) is made by FromYou LLC, and its code is open source under the MIT license [on GitHub](https://github.com/stella-sh/stella), so anyone can read what it does. Download it only from stella.sh or the App Store and Google Play. It is built to act for you: it can read and change files, use your apps and work in your browser, so start with tasks you can check, and on a Mac it asks for the usual screen and accessibility permissions first. In Chrome it works through its own Stella Browser extension, in tabs of its own. Stella does not sell your information, use your conversations for ads, or train AI models on them.",
  },
  {
    q: "Does Stella keep my data on my computer?",
    a: "If you use the desktop app signed out, yes: your conversations, memory and files stay on that computer, and the AI runs through what you bring (your ChatGPT, Claude or Gemini sign-in, your own API keys or a local model), so nothing about your conversations goes to Stella's servers. Signing in is optional on desktop and adds the phone app, sync across devices, cloud tasks and Stella's own models; your conversations and task records are then stored, encrypted, on Stella's servers so they can sync. Details are in the [privacy policy](https://stella.sh/privacy).",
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
    a: "Yes. Stella has a Windows desktop app that can use your PC by clicking and typing in your apps, dictate into any app, and listen for “Hey Stella”. Download it from stella.sh or install it with one PowerShell command.",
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
    a: `Yes. Use the plan you already pay for: sign in with ChatGPT, run Stella on Claude Code with your Claude Pro, Max or Ultra plan, or sign in with Google to use Gemini on your Google AI Pro or Ultra plan. You can also add keys for Anthropic, OpenAI, Google, xAI, Moonshot, Z.AI, OpenRouter, GitHub Copilot and more, or use local models. ${TRIAL_LINE}`,
  },
  {
    q: "Can Stella do several tasks at once?",
    a: "Yes. Hand Stella ten things and it works on them side by side in the background while you keep chatting. Results come back into the same conversation, and the top bar shows how many tasks are in progress.",
  },
  {
    q: "Can Stella make images, video, music and 3D models?",
    a: "Yes, on any paid plan. Ask in the chat and Stella makes images, video clips, music and 3D models, with no extra accounts or setup.",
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
    a: "Yes. Dictation and the “Hey Stella” wake word are on every plan, and on your computer you can dictate into any app. Read-aloud is on every plan too, and live back-and-forth voice conversation is on every paid plan.",
  },
  {
    q: "Can Stella change itself?",
    a: "Yes. On desktop, ask Stella to look or work differently, from a new button to a whole new layout, and it rewrites its own app. Other assistants that change themselves do it through plug-ins or extensions; Stella can rewrite any part of its own app, any line of its own code, just by asking. Preview it, keep it or undo it.",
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

export type Comparison = {
  them: string;
  pickThem?: string;
  rows: CompareRow[];
  themBetter: string[];
  stellaBetter: string[];
  checked: string;
  sources: { label: string; href: string }[];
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
  /** Show the large plan callout (with the hub's plan line) instead of the small "Runs on" strip. */
  planCallout?: boolean;
  /** A real recording of Stella doing this, shown instead of the illustrated demo chat. */
  /** This app page's own recording, public/clips/app-<clip>/. */
  proof?: { clip: string; caption: string };
  /** A recorded run of this job (lib/run-results.ts): its clip leads the page and its real output follows the answer. */
  run?: RunResultId;
  runTitle?: string;
  /** Show the dated one-paid-plan matrix (Stella, Claude Cowork, OpenClaw, Hermes Agent; lib/plan-matrix.ts). */
  planMatrix?: boolean;
  /** The task needs a computer: phones get the send-to-computer handoff, not the phone app. */
  desktopOnly?: boolean;
};

const faq = (q: string) => {
  const hit = FAQ.find((item) => item.q === q);
  if (!hit) throw new Error(`Missing FAQ entry: ${q}`);
  return hit;
};

const CHECKED = "Checked on 10 November 2026 against each company’s own pages. Features and prices change; tell us at stella.sh if something here is out of date.";

const CHECKED_DEC2 =
  "Checked on 2 December 2026 against each company’s own help, docs and pricing pages. Features, plans and prices change; tell us at stella.sh if something here is out of date.";

const SELF_CHANGE_ROW = (them: string): CompareRow => ({
  label: "Changes itself",
  stella: "Ask in the chat and it changes its own installed app. Keep the change or undo it.",
  them,
});

const COMPARE_POINTS = [
  {
    title: "Your plan, nothing extra.",
    body: "Sign in with the ChatGPT, Claude or Gemini plan you already pay for. One plan is enough, and Stella adds no fee on top.",
  },
  {
    title: "A real job, on your computer.",
    body: "Ask for something with your own files, like sorting a folder of photos by month or turning receipts into a spreadsheet. Stella does it in your folders, apps and browser, and you see the result.",
  },
  {
    title: "It changes itself.",
    body: "Ask for a new button, layout or feature and Stella rewrites its own app. Changes to how it looks go in with Undo; deeper ones wait until you click Update.",
  },
];

const SETUP_CLAUDE =
  "Stella runs Claude through Claude Code, Anthropic’s own tool, signed in with your Claude account. Claude Code comes with Claude Pro, Max and Ultra, and with Team and Enterprise seats. You don’t install it yourself: pick Claude Code when Stella sets up, and Stella downloads it with Anthropic’s official installer, then you sign in to Claude.";

const NO_PLAN = (ai: string): Answer => ({
  q: `What if I don’t have a ${ai} plan?`,
  a: "Start on Stella’s own model with a small free trial. To keep going without a ChatGPT, Claude or Gemini plan, [Stella Plus](/pricing) gives you Stella’s smarter model in one plan.",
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
    metaTitle: "Stella vs the ChatGPT desktop app: an honest comparison",
    metaDescription:
      "The ChatGPT app is OpenAI’s own, with Chat, Work and Codex. Stella (stella.sh) runs on that same ChatGPT plan, does real jobs with your files and apps, and can change its own app when you ask.",
    eyebrow: "Stella vs ChatGPT",
    headline: "Stella vs the ChatGPT app.",
    answer: `If you want OpenAI’s own app, the ChatGPT desktop app for Mac and Windows has Chat, Work and Codex, and Work can use your files and apps with your permission. Stella (stella.sh) runs on the same ChatGPT plan you already pay for. Sign in once and it does real jobs with your files, browser and apps on Mac, Windows and Linux, and it can change its own app when you ask, with Undo. ${PRICE_LINE}`,
    points: COMPARE_POINTS,
    compare: {
      them: "ChatGPT app",
      rows: [
        { label: "Price", stella: `${PRICE_LINE} Paid Stella plans from $20 a month.`, them: "ChatGPT Plus is $20 a month. Work and Sites need an eligible paid plan." },
        { label: "Your ChatGPT plan", stella: "Yes. Sign in with ChatGPT and Stella runs on your plan.", them: "Yes. Go, Plus, Pro and Business plans also work in other apps that support it." },
        { label: "Which AI it runs on", stella: "ChatGPT, Claude, Gemini, your own API keys or local models", them: "OpenAI’s models" },
        { label: "Works in your apps", stella: "Yes, on Mac, Windows and Linux (Hyprland desktops like Omarchy)", them: "Yes, in Work and Codex on Mac and Windows, with your permission" },
        { label: "Your signed-in browser", stella: "Its own browser, or your Chrome through an extension", them: "A built-in browser, your Chrome through an extension, and a cloud browser" },
        { label: "Computers", stella: "Mac, Windows and Linux", them: "Mac and Windows. A Linux app is in preview." },
        { label: "Makes apps", stella: "Apps you keep on your computer, phone and the web", them: "Sites makes small apps and websites you can publish and share, on Plus and Pro" },
        SELF_CHANGE_ROW("Add plug-ins with apps and skills"),
        { label: "Phone and web", stella: "iPhone, Android and the web", them: "iPhone, Android and the web" },
        { label: "Open source", stella: "Yes, MIT", them: "No" },
      ],
      themBetter: [
        "You want OpenAI’s own app, with Chat, Work and Codex in one place.",
        "You want to publish and share small apps and websites with Sites.",
        "You want coding tasks in Codex Cloud that keep going while your computer sleeps.",
      ],
      stellaBetter: [
        "You already pay for ChatGPT and want it doing real jobs with your files, folders and apps.",
        "You’re on Linux and want an assistant that uses your apps there too.",
        "You want an app you can reshape by asking: a new button or layout, then keep it or undo it.",
        "You want open source you can read.",
      ],
      checked: CHECKED_DEC2,
      sources: [
        { label: "OpenAI Help: ChatGPT Work and Codex", href: "https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex" },
        { label: "OpenAI Help: ChatGPT Plus", href: "https://help.openai.com/en/articles/6950777-what-is-chatgpt-plus" },
        { label: "OpenAI Help: Using your ChatGPT plan in other apps", href: "https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites" },
        { label: "OpenAI Help: The built-in browser", href: "https://help.openai.com/en/articles/20001277-using-the-built-in-browser-in-the-chatgpt-desktop-app" },
        { label: "OpenAI Help: ChatGPT Sites", href: "https://help.openai.com/en/articles/20001339-creating-and-using-chatgpt-sites" },
        { label: "OpenAI Help: Plugins", href: "https://help.openai.com/en/articles/20001256-plugins-in-chatgpt" },
        { label: "OpenAI: the ChatGPT app for Linux (preview)", href: "https://community.openai.com/t/codex-in-chatgpt-desktop-app-for-linux-is-now-in-preview/1390027" },
      ],
    },
    questions: [
      {
        q: "Can Stella use my ChatGPT plan?",
        a: `Yes. Choose ChatGPT when Stella asks how it should think, and sign in with your ChatGPT account in your browser. Stella then runs on your plan, and that use counts against your ChatGPT plan’s limits, not a Stella budget. ${PRICE_LINE}`,
      },
      {
        q: "Can ChatGPT make apps too?",
        a: "Yes. ChatGPT Sites makes small apps and websites you can publish and share, on Plus and Pro. Stella’s apps open on your computer, your phone and the web, and Stella can also change its own app when you ask.",
      },
      {
        q: "Can I keep the ChatGPT app and use Stella too?",
        a: "Yes. They don’t get in each other’s way, and they can share the same ChatGPT plan.",
      },
      faq("Is Stella free?"),
    ],
  },
  {
    slug: "stella-vs-claude-desktop-app",
    planMatrix: true,
    kind: "compare",
    queries: [
      "Claude desktop alternatives",
      "Stella vs Claude",
      "easiest desktop app to use Claude on my computer",
      "use Claude Pro plan in another app",
    ],
    metaTitle: "Stella vs the Claude desktop app: an honest comparison",
    metaDescription:
      "Claude Desktop is Anthropic’s own app, with Cowork on paid plans. Stella (stella.sh) runs on your Claude Pro, Max or Ultra plan through Claude Code, does real jobs with your files and apps, and can change its own app.",
    eyebrow: "Stella vs Claude",
    headline: "Stella vs the Claude app.",
    answer: `If you want Anthropic’s own app, Claude Desktop is the simplest choice: chat is free, and paid plans add Cowork for work with your files, plus computer use on Mac and Windows. Stella (stella.sh) runs on that same Claude plan through Claude Code, Anthropic’s own tool. It does real jobs with your files, browser and apps on Mac, Windows and Linux, and it can change its own app when you ask, with Undo. ${PRICE_LINE}`,
    points: COMPARE_POINTS,
    compare: {
      them: "Claude app",
      rows: [
        { label: "Price", stella: `${PRICE_LINE} Paid Stella plans from $20 a month.`, them: "Chat is free. Pro is $20 a month ($17 billed yearly), Max $100 and Ultra $200. Cowork and Claude Code need a paid plan." },
        { label: "Your Claude plan", stella: "Yes. Any plan with Claude Code (Pro, Max, Ultra, Team or Enterprise), through Claude Code, which Stella installs for you.", them: "Yes" },
        { label: "Which AI it runs on", stella: "Claude, ChatGPT, Gemini, your own API keys or local models", them: "Claude only" },
        { label: "Works in your apps", stella: "Yes, on Mac, Windows and Linux (Hyprland desktops like Omarchy)", them: "Computer use on Mac and Windows: Pro, Max and Ultra, and in beta on Team and Enterprise once an owner turns it on" },
        { label: "Your signed-in browser", stella: "Its own browser, or your Chrome through an extension", them: "Claude in Chrome, on paid plans" },
        { label: "Computers", stella: "Mac, Windows and Linux", them: "Mac and Windows. Linux is in beta for Ubuntu and Debian, with Cowork but without computer use." },
        { label: "Makes apps", stella: "Apps you keep on your computer, phone and the web", them: "Artifacts make interactive tools. Installing one as its own app is rolling out in beta on Mac and Windows." },
        SELF_CHANGE_ROW("Add skills, connectors and plug-ins"),
        { label: "Phone and web", stella: "iPhone, Android and the web", them: "iPhone, Android and the web" },
        { label: "Open source", stella: "Yes, MIT", them: "No" },
      ],
      themBetter: [
        "You want Anthropic’s own app: chat is free, and Cowork comes with a paid plan.",
        "You want Cowork sessions in Claude’s cloud that keep going with your laptop closed.",
        "You want Artifacts, Claude’s interactive tools, now installable as apps on Mac and Windows.",
      ],
      stellaBetter: [
        "You already pay for Claude and want it doing real jobs with your files, folders and apps.",
        "You’re on Linux and want an assistant that uses your apps there too.",
        "You want an app you can reshape by asking: a new button or layout, then keep it or undo it.",
        "You want open source you can read.",
      ],
      checked: CHECKED_DEC2,
      sources: [
        { label: "Claude pricing", href: "https://claude.com/pricing?currency=USD" },
        { label: "Claude Help: Install Claude Desktop", href: "https://support.claude.com/en/articles/10065433-install-claude-desktop" },
        { label: "Claude Help: Computer use in Cowork", href: "https://support.claude.com/en/articles/14128542-let-claude-use-your-computer-in-cowork" },
        { label: "Claude Help: Cowork on web, desktop and mobile", href: "https://support.claude.com/en/articles/15520349-use-claude-cowork-on-web-desktop-and-mobile" },
        { label: "Claude Help: Install an artifact as an app", href: "https://support.claude.com/en/articles/18516354-install-an-artifact-as-an-app" },
        { label: "Claude Help: Claude in Chrome", href: "https://support.claude.com/en/articles/12012173-get-started-with-claude-in-chrome" },
        { label: "Claude Code docs: setup and plans", href: "https://code.claude.com/docs/en/setup" },
      ],
    },
    questions: [
      {
        q: "Can I use my Claude Pro, Max or Ultra plan in Stella?",
        a: `Yes. ${SETUP_CLAUDE} Then pick Claude Code when Stella asks how it should think. The full steps are in [Use your Claude plan on your computer](/ai/use-your-claude-plan-on-your-computer).`,
      },
      {
        q: "Is the Claude desktop app free?",
        a: "Chat is free. Cowork needs a paid plan. Computer use comes with Pro, Max and Ultra, and is in beta on Team and Enterprise once an owner turns it on. Pro is $20 a month, or $17 a month billed yearly.",
      },
      {
        q: "Does Claude have a Linux app?",
        a: "Yes, in beta for Ubuntu and Debian. It includes Cowork, which needs hardware virtualization, about 25 GB of free disk and 8 GB of memory, but not computer use or dictation. Stella has a Linux app with a one-line installer, packaged for Arch and Omarchy too, and on Hyprland desktops it uses your apps as well.",
      },
      faq("Is Stella free?"),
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
    metaTitle: "Stella vs Microsoft Copilot: an honest comparison",
    metaDescription:
      "Copilot is built into Windows 11 and best for Microsoft 365. Stella (stella.sh) does tasks in your apps on Windows and Mac today, on the ChatGPT, Claude or Gemini plan you already have.",
    eyebrow: "Stella vs Copilot",
    headline: "Stella vs Microsoft Copilot.",
    answer: `Microsoft Copilot is already on most Windows 11 PCs, it’s free, and it’s the best fit if you live in Word, Excel, Outlook and Teams with a Microsoft 365 plan. Stella (stella.sh) runs on the ChatGPT, Claude or Gemini plan you already pay for and does real jobs with your files, browser and apps on Windows, Mac and Linux today. It can also change its own app when you ask, with Undo. Copilot’s own way of doing tasks in your apps, Copilot Actions, is still an experimental feature for Windows Insiders. ${PRICE_LINE}`,
    points: COMPARE_POINTS,
    compare: {
      them: "Copilot",
      pickThem: "Pick Copilot if",
      rows: [
        { label: "Price", stella: `${PRICE_LINE} Paid Stella plans from $20 a month.`, them: "Free app. Copilot inside Word and Excel comes with Microsoft 365 plans." },
        { label: "Already on your PC", stella: "No, a free download", them: "Yes, built into Windows 11" },
        { label: "Does tasks in your apps", stella: "Yes, on Windows, Mac and Linux (Hyprland desktops like Omarchy)", them: "Copilot Actions, an experimental feature for Windows Insiders that an administrator turns on in Settings" },
        { label: "Inside Word, Excel and Outlook", stella: "Makes and edits real Word, Excel and PowerPoint files, and works in the apps on screen", them: "Built in with Microsoft 365" },
        { label: "Which AI it runs on", stella: "ChatGPT, Claude, Gemini, your own API keys or local models", them: "Microsoft’s choice of models" },
        { label: "Use your ChatGPT, Claude or Gemini plan", stella: "Yes", them: "No" },
        SELF_CHANGE_ROW("No"),
        { label: "Open source", stella: "Yes, MIT", them: "No" },
      ],
      themBetter: [
        "You want what’s already on your PC, with nothing to install.",
        "You work in Microsoft 365 every day and want AI inside Word, Excel, Outlook and Teams.",
        "Your workplace manages your PC and only allows Microsoft tools.",
      ],
      stellaBetter: [
        "You already pay for ChatGPT, Claude or Gemini and want it doing real jobs with your files, folders and apps.",
        "You want an assistant that does the task in your apps today, not in a preview.",
        "You want an app you can reshape by asking: a new button or layout, then keep it or undo it.",
        "You also use Linux.",
      ],
      checked: CHECKED_DEC2,
      sources: [
        { label: "Microsoft Support: Experimental agentic features", href: "https://support.microsoft.com/en-us/windows/ai/ai-features/experimental-agentic-features" },
      ],
    },
    questions: [
      {
        q: "Can Copilot do tasks for me on Windows 11?",
        a: "Partly. Copilot answers questions and helps inside Microsoft 365 apps. Copilot Actions, where it works in your apps for you, is an experimental feature for Windows Insiders, and an administrator has to turn on experimental agentic features under Settings, System, AI Components. Stella does tasks in your apps on Windows today.",
      },
      {
        q: "Can I use Stella and Copilot together?",
        a: "Yes. They’re separate apps. Keep Copilot for Microsoft 365 and use Stella for tasks across the rest of your PC.",
      },
      faq("Does Stella work on Windows?"),
      faq("Is Stella free?"),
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
    metaTitle: "Stella vs the Gemini app: an honest comparison",
    metaDescription:
      "The Gemini app is best if you live in Gmail and Google Drive. Stella (stella.sh) runs on your Gemini, ChatGPT or Claude plan, does real jobs with your files and apps, and can change its own app.",
    eyebrow: "Stella vs Gemini",
    headline: "Stella vs the Gemini app.",
    answer: `Google’s Gemini app runs on Windows and Mac and is the best fit if your life is in Gmail, Google Drive and Google Calendar. Stella (stella.sh) runs on the Google AI Pro or Ultra plan you already pay for, or on ChatGPT or Claude. It does real jobs with your files, browser and apps on Mac, Windows and Linux, and it can change its own app when you ask, with Undo. ${PRICE_LINE}`,
    points: COMPARE_POINTS,
    compare: {
      them: "Gemini app",
      rows: [
        { label: "Price", stella: `${PRICE_LINE} Paid Stella plans from $20 a month.`, them: "For personal Google accounts and Google Workspace" },
        { label: "Your Gemini plan", stella: "Yes, signed in on your computer. Google AI Pro and Ultra give the most use.", them: "Yes" },
        { label: "Which AI it runs on", stella: "Gemini, ChatGPT, Claude, your own API keys or local models", them: "Gemini only" },
        { label: "Works with your files and apps", stella: "Does the job in your files, apps and browser on Mac, Windows and Linux", them: "On Mac, summarizes documents, PDFs and images you highlight" },
        { label: "Gmail, Drive and Calendar", stella: "Connect Gmail, or use any of them in your browser", them: "Built in" },
        { label: "Images and video", stella: "On paid Stella plans", them: "Built in" },
        { label: "Computers", stella: "Mac, Windows and Linux", them: "Windows 10 and 11, and Macs with Apple silicon" },
        SELF_CHANGE_ROW("No"),
        { label: "Open source", stella: "Yes, MIT", them: "No" },
      ],
      themBetter: [
        "You live in Gmail, Google Drive and Google Calendar.",
        "You want image making built in.",
        "You want a quick box over whatever you’re doing: Alt+Space on Windows, Option+Space on Mac.",
      ],
      stellaBetter: [
        "You already pay for Google AI Pro or Ultra and want it doing real jobs with your files, folders and apps.",
        "You’re on Linux.",
        "You want an app you can reshape by asking: a new button or layout, then keep it or undo it.",
        "You want open source you can read.",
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
        q: "Does the Gemini app work on Windows and Mac?",
        a: "Yes. Google’s Gemini app runs on Windows 10 and 11, and on Macs with Apple silicon and macOS 15 or later. Alt+Space on Windows, or Option+Space on Mac, brings it up over your work.",
      },
      {
        q: "Can Stella use my Gemini plan?",
        a: "Yes. Sign in with Google in Settings, AI plans, and Gemini runs on the computer you signed in on. The steps are in [Use your Gemini plan on your computer](/ai/use-your-gemini-plan-on-your-computer).",
      },
      {
        q: "Can Stella work with my Google account?",
        a: "Yes. Connect Gmail to find emails, catch up on threads and draft replies just by asking, and Stella can work in Google Drive and Calendar in your browser.",
      },
      faq("Is Stella free?"),
    ],
  },
  {
    slug: "stella-vs-openclaw",
    planMatrix: true,
    kind: "compare",
    queries: [
      "OpenClaw alternative",
      "Stella vs OpenClaw",
      "OpenClaw without a server",
      "open source AI assistant desktop app",
    ],
    metaTitle: "Stella vs OpenClaw: an honest comparison",
    metaDescription:
      "OpenClaw is an open-source assistant you run on your own gateway and reach from WhatsApp, Telegram or Slack. Stella (stella.sh) is an app you download: sign in with your ChatGPT, Claude or Gemini plan and it does real jobs on your computer.",
    eyebrow: "Stella vs OpenClaw",
    headline: "Stella vs OpenClaw.",
    answer: `OpenClaw is an open-source assistant you run on your own hardware: its Gateway is an always-on service on a Mac, a Windows PC, a Linux machine or a server, and you talk to it from chat apps like WhatsApp, Telegram, Signal or Slack. Stella (stella.sh) is open source too, but it’s an app you download. Sign in with the ChatGPT, Claude or Gemini plan you already pay for and it does real jobs with your files, browser and apps, from your computer or your phone. It can also change its own app when you ask, with Undo. ${PRICE_LINE}`,
    points: COMPARE_POINTS,
    compare: {
      them: "OpenClaw",
      pickThem: "Pick OpenClaw if",
      rows: [
        { label: "Price", stella: `${PRICE_LINE} Paid Stella plans from $20 a month.`, them: "Free and open source, with no paid tier or hosted service" },
        { label: "Setup", stella: "Download the app and sign in with your AI plan", them: "Install and run the Gateway on a Mac, a Windows PC, a Linux machine or a server" },
        { label: "Your AI plan", stella: "ChatGPT, Claude or Gemini plan, or your own API keys", them: "ChatGPT sign-in, the Claude command-line tool, or API keys" },
        { label: "Where you talk to it", stella: "Its own app on Mac, Windows, Linux, iPhone, Android and the web", them: "Chat apps like WhatsApp, Telegram, Signal, Slack, Discord and iMessage, plus companion apps" },
        { label: "Works in your apps", stella: "Yes, on Mac, Windows and Linux (Hyprland desktops like Omarchy)", them: "On a Mac. On Windows and Linux through an optional, experimental plug-in." },
        SELF_CHANGE_ROW("Open source, so you can edit its code yourself, and plug-ins extend it"),
        { label: "Open source", stella: "Yes, MIT", them: "Yes" },
      ],
      themBetter: [
        "You want your assistant inside WhatsApp, Telegram, Signal or Slack.",
        "You’re happy to run a server and want it always on, under your control.",
        "You want a project looked after by an independent foundation with nothing to sell.",
      ],
      stellaBetter: [
        "You want an app you download and use, with no server to run.",
        "You already pay for ChatGPT, Claude or Gemini and want it doing real jobs with your files, folders and apps.",
        "You want to start a task from your phone and have it run on your computer.",
        "You want an app you can reshape by asking, then keep the change or undo it.",
      ],
      checked: CHECKED_DEC2,
      sources: [
        { label: "OpenClaw docs: What is OpenClaw", href: "https://docs.openclaw.ai/help/faq/what-is-openclaw" },
        { label: "OpenClaw docs: Subscription sign-in", href: "https://docs.openclaw.ai/concepts/oauth" },
        { label: "OpenClaw docs: Platforms", href: "https://docs.openclaw.ai/platforms" },
        { label: "OpenClaw docs: Computer use", href: "https://docs.openclaw.ai/nodes/computer-use" },
      ],
    },
    questions: [
      {
        q: "Do I need a server for Stella?",
        a: "No. Stella is an app: download it for Mac, Windows or Linux and sign in with your AI plan. Paid Stella plans add tasks in Stella’s cloud that keep going when your computers are off.",
      },
      {
        q: "Can I use my ChatGPT or Claude plan with OpenClaw?",
        a: "Yes. OpenClaw’s docs support signing in with ChatGPT and reusing the Claude command-line tool, and it also takes API keys.",
      },
      {
        q: "Is Stella open source like OpenClaw?",
        a: "Yes. Stella is MIT-licensed on GitHub, and the desktop app runs from its own source, which is how it can change itself when you ask.",
      },
      faq("Is Stella free?"),
    ],
  },
  {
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
      "You’ve seen people use Claude to mod games, sort their files and make apps. Stella (stella.sh) does it for you on your computer, with your Claude Pro, Max or Ultra plan. Free with the plan you already have.",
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
      "apps/make-your-own-budget-app",
      "game-mods/mod-skyrim",
      "reverse-engineering/decompile-exe-to-source-code",
      "apps/make-an-app-without-coding",
      "pc-cleanup/find-large-files-taking-up-space",
      "video/edit-raw-footage-into-youtube-video",
    ],
    questions: [
      { q: "Which Claude plan do I need?", a: "Pro, Max or Ultra, or a Team or Enterprise seat: any plan with Claude Code. Stella uses it through Claude Code, Anthropic’s own tool, and sets that up for you." },
      { q: "Do I need to be good at prompts?", a: "No. Say what you want in plain words, like you’d text a friend. Stella works out the steps." },
      { q: "Why can’t Claude on the web touch my files?", a: "A browser chat can’t reach your computer. Stella runs on your computer, so Claude can open your files and apps when a task needs them." },
      { q: "Does it use my Claude plan’s limits?", a: "Yes. What Claude does in Stella counts against your Claude plan, not a Stella budget, and Stella costs nothing on top. [How other assistants handle one plan](/ai/chatgpt-and-claude-in-one-app#one-plan)." },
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
      "You’ve seen people use ChatGPT to mod games, sort their files and make apps. Stella (stella.sh) does it for you on your computer, with your ChatGPT plan. Free with the plan you already have.",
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
      "apps/make-your-own-habit-tracker",
      "game-mods/install-minecraft-mods",
      "websites/make-a-website-without-coding",
      "video/turn-long-video-into-shorts",
      "study/syllabus-to-google-calendar",
    ],
    questions: [
      { q: "Which ChatGPT plan do I need?", a: "Sign in with the ChatGPT account you already use. Stella signs in the way OpenAI lets [open-source tools](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites) do, and works within the allowance your account shows." },
      { q: "Do I need to be good at prompts?", a: "No. Say what you want in plain words, like you’d text a friend. Stella works out the steps." },
      { q: "Why can’t ChatGPT on the web touch my files?", a: "A browser chat can’t reach your computer. Stella runs on your computer, so ChatGPT can open your files and apps when a task needs them." },
      { q: "Does it use my ChatGPT plan’s limits?", a: "Yes. What ChatGPT does in Stella counts against your ChatGPT plan, not a Stella budget, and Stella costs nothing on top. [How other assistants handle one plan](/ai/chatgpt-and-claude-in-one-app#one-plan)." },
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
      "You’ve seen people use Gemini to mod games, set up emulators and make apps. Stella (stella.sh) does it for you on your computer, with your Google AI Pro or Ultra plan. Free with the plan you already have.",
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
      "emulation/set-up-retroarch",
      "reverse-engineering/edit-save-file",
      "game-mods/gta-5-mods-not-working",
      "apps/make-a-trip-planner-app",
      "emulation/patch-rom-hacks-and-fan-translations",
      "pc-cleanup/icloud-storage-full",
    ],
    questions: [
      { q: "Which Google plan do I need?", a: "Sign in with a personal Google account. Google AI Pro and Ultra give the most use; sign in with the account that has your plan." },
      { q: "Do I need to be good at prompts?", a: "No. Say what you want in plain words, like you’d text a friend. Stella works out the steps." },
      { q: "Why can’t Gemini on the web touch my files?", a: "A browser chat can’t reach your computer. Stella runs on your computer, so Gemini can open your files and apps when a task needs them." },
      { q: "Does it use my Google plan’s limits?", a: "Yes. What Gemini does in Stella counts against your Google AI plan, not a Stella budget, and Stella costs nothing on top. [How other assistants handle one plan](/ai/chatgpt-and-claude-in-one-app#one-plan)." },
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
      "Stella (stella.sh) runs on your ChatGPT plan and your Claude plan in one app and one chat, plus your own API keys or local models. Free with the plan you already have.",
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
        a: "Stella’s desktop app runs from its own [open-source](https://github.com/stella-sh/stella) code on your computer. When you ask for a change, Stella writes it as a draft, checks it, and shows it as a card in your chat. Changes to how Stella looks are added as soon as they’re ready, with Undo on the card. Changes to deeper parts wait until you click Update.",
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
      "Stella (stella.sh) is an AI assistant that uses your computer for you: it sees the screen, clicks, types and works in your real apps on Mac, Windows and Linux (Hyprland desktops such as Omarchy). Free with the ChatGPT, Claude or Gemini plan you already have.",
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
    answer: `Stella (stella.sh) is an AI assistant for Windows 11 that does tasks for you instead of only answering. It clicks and types in your real apps, works with your files and browser, dictates into any app, and keeps working in the background while you do something else. Install it from stella.sh or with one PowerShell command. ${PRICE_LINE}`,
    stepsTitle: "Ask it like this.",
    steps: [
      { title: "“Free up 30 GB on my C: drive, but don’t touch my photos.”", body: "Stella finds what’s taking the space, shows you, and clears what you agree to." },
      { title: "“My game says VCRUNTIME140.dll was not found. Fix it.”", body: "It reads the real error and installs the missing piece." },
      { title: "“Turn the invoices in Downloads into one spreadsheet of totals.”", body: "It opens each PDF, pulls the numbers out, and saves a real Excel file." },
    ],
    points: [
      { title: "Uses your apps", body: "From File Explorer to Excel to your browser, Stella works with what is on your screen instead of a list of integrations." },
      { title: "Fixes things", body: "Full drive, broken mods, a missing DLL. Tell Stella what happened and it reads the real error and repairs it." },
      { title: "Speaks Windows", body: "Dictate into any app, say “Hey Stella”, or keep a small Stella window beside your work." },
    ],
    questions: [
      faq("Does Stella work on Windows?"),
      {
        q: "How is this different from Copilot?",
        a: "Copilot is built into Windows 11 and is best inside Microsoft 365. Its way of doing tasks in your apps, Copilot Actions, is still an experimental preview. Stella does tasks in your apps today and runs on the ChatGPT, Claude or Gemini plan you already have. See [Stella vs Microsoft Copilot](/ai/stella-vs-microsoft-copilot).",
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
      "Stella (stella.sh) is a Mac AI assistant that uses your apps for you, clicking and typing in macOS, with dictation into any app and a “Hey Stella” wake word.",
    eyebrow: "Stella for Mac",
    headline: "An AI assistant that uses your Mac.",
    answer: `Stella (stella.sh) is an AI assistant for macOS that can use your Mac for you. It sees the screen, clicks, types and works across your apps, dictates into any app, and answers to “Hey Stella”. Ask in plain English and keep working while it finishes the task. ${PRICE_LINE}`,
    points: [
      { title: "Uses any app", body: "Mail, Calendar, Finder, Safari, Excel or the app you built last week. Stella works with what is on your screen." },
      { title: "Talk to it", body: "Dictate into any app or say “Hey Stella”. Live voice conversation is on paid plans." },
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
      "Stella (stella.sh) is an open-source (MIT) AI assistant for Mac, Windows and Linux that uses your computer, runs on the ChatGPT, Claude or Gemini plan you already have, and can change itself.",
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

export function answerJsonLd(page: AnswerPage, site: URL) {
  const url = new URL(`/ai/${page.slug}`, site).href;
  const index = new URL("/ai", site).href;
  return [
    faqJsonLd(page.questions, url),
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Stella", item: site.origin },
        { "@type": "ListItem", position: 2, name: "Stella answers", item: index },
        { "@type": "ListItem", position: 3, name: page.eyebrow, item: url },
      ],
    },
    softwareApplicationJsonLd(site, page.metaDescription),
  ];
}

export function softwareApplicationJsonLd(site: URL, description: string) {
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
      description: `${PRICE_LINE} ${TRIAL_LINE}`,
    },
    publisher: { "@id": `${site.origin}/#organization` },
  };
}
