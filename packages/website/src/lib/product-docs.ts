import { MEDIA_MODELS } from "@stella/contracts/media-models";
import { BUDGET_COVERS, INCLUDED_IN_EVERY_PLAN, PLAN_CATALOG, SOLD_PLAN_ORDER, planPriceLabel, type BillingPlan } from "@/lib/plans";
import { LEGACY_BILLING_PLANS, formatStorageSize } from "@stella/contracts/billing-plans";
import { getSiteUrl } from "@/lib/site-url";

export type ProductDoc = {
  slug: string;
  title: string;
  covers: string;
  body: () => string;
};

const abs = (path: string): string => new URL(path, getSiteUrl()).href;

const docUrl = (slug: string): string => abs(`/docs/${slug}.md`);

const planNames = (): string => {
  const labels = SOLD_PLAN_ORDER.map((id) => PLAN_CATALOG[id].label);
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
};

const driveOf = (id: BillingPlan): string => formatStorageSize(PLAN_CATALOG[id].limits.driveBytes);

const driveSizes = (): string =>
  `${SOLD_PLAN_ORDER.map((id) => `${PLAN_CATALOG[id].label} ${driveOf(id)}`).join(", ")} (Plus, Pro and Max subscribers keep ${LEGACY_BILLING_PLANS.map(driveOf).join(", ")})`;

const MODELS = (): string => `Stella is the app; the thinking comes from an AI you connect. Any one of these is enough, and they mix freely. Stella doesn't include a model of its own in Free or Stella Cloud. Every way to connect, step by step, with what each costs: ${docUrl("connect-your-ai")}.

## Use an AI plan you already pay for
Stella adds no charge and no limit of its own on these; use counts against that plan. Sign in under Settings › AI plans.
- **ChatGPT** (Plus, Pro and other ChatGPT plans): Sign in with ChatGPT, then turn on "Enable ChatGPT plan use" for the account. Works on your computers and in the cloud.
- **Claude** (Pro, Max, Ultra, or a Team or Enterprise seat): through Claude Code, Anthropic's own tool. Stella installs it in one click if it's missing, keeps it updated and repairs a broken install. Sign in on each computer or in the cloud; connect several Claude accounts and choose which one each computer uses.
- **Gemini** (a personal Google account, on the desktop app): Sign in with Google in the same tab. Without a paid Google plan this is Google's free plan (Gemini 4 Hydrogen, with a weekly limit Google sets); Google AI Pro and Ultra give more use and stronger models. Gemini runs as Google ships it, with Google's own instructions and built-in tools, on the computer you signed in on, and shows in the model picker on that computer and on your phone.

When a plan hits its own usage limit, a card in the chat shows what paused, with a Resume button.

## Your own API keys
Add a key from the model picker: Anthropic, OpenAI, Google, xAI, OpenRouter, Vercel AI Gateway, Cerebras, Hugging Face, Kimi (Moonshot), MiniMax, Z.AI, OpenCode, and GitHub Copilot by sign-in. A key added while signed in is saved to your Stella account, so it also works on your phone and in the cloud; signed out, it stays on that computer. Stella never bills use on your own key. New models from your providers appear in the picker as soon as they are released, and any unlisted model id can be typed in.
- A free Google AI Studio key goes in the Google field: Gemini 4 Hydrogen on Google's free tier, with Google's rate limits. Google may use what you send on the free tier to improve its products.
- An OpenRouter key with no credit reaches OpenRouter's free models, about 50 requests a day.

## Local models
Stella doesn't run models itself; it uses a local OpenAI-compatible server. Models on Ollama (127.0.0.1:11434), LM Studio (:1234), Jan (:1337), llama.cpp's server (:8080) and vLLM (:8000) appear in the model picker by themselves; for any other server, enter its address and the model name. Local models cost nothing but your own hardware. Setup, what stays on your computer signed out vs signed in, and how Stella compares with LM Studio, Jan and Msty Studio: ${abs("/ai/local-ai-app.md")}.

## Stella's own models (Plus, Pro and Max)
Stella's hosted models (GPT-6.1 Terra in the main chat, DeepSeek V4.1 Flash in tasks) stay with Plus, Pro and Max subscribers, unchanged and from their plan's budget, for as long as they stay subscribed, and with prepaid credit bought before they were retired, until it is spent. They are no longer sold; Free and Stella Cloud don't include them. See ${docUrl("plans-privacy-and-self-hosting")}.

## Choosing a model
- The model picker (Models in the top bar, or in the composer) sets the model and reasoning effort for a chat. Each chat remembers its choice, and the picker shows only models the place the chat runs can use.
- Type @ in the composer to send a message to another engine for that turn, for example to try Gemini when another model declines.
- Tell Stella which model to use for which kind of work ("use Claude for coding, ChatGPT for browsing") and she keeps it as a standing rule; the tasks she starts follow it.
- Realtime voice (Stella voices, OpenAI or Grok), read-aloud (Speechify or OpenAI) and image generation each have their own provider, set in the model picker's Voice and Image tabs.
`;

const CONNECT_YOUR_AI = (): string => `Stella runs on your own AI. Free and Stella Cloud don't include a model: you connect one, and you can connect several. With none connected, Stella still opens, and Messages, shared Views and Apps, Drive and Settings all work; anything that needs an AI shows a card with these ways to connect.

## Already on this computer
If this computer already has a Claude Code, ChatGPT or Gemini sign-in, or a local model server running, the desktop app finds it and offers it as one click, with no browser.

## A plan you already pay for
Use counts against that plan; Stella adds no charge and no limit of its own. Settings › AI plans.
- **ChatGPT**: Sign in with ChatGPT, then turn on "Enable ChatGPT plan use". Desktop, phone, web and the cloud.
- **Claude** (Pro, Max, Ultra, Team or Enterprise): Stella installs Claude Code, Anthropic's own tool, and you sign in to Claude. Each computer and the cloud.
- **Gemini** (Google AI Pro or Ultra): Sign in with Google on the desktop app. The computer you signed in on.

## Free options
These cost nothing. Each has limits set by whoever runs it, and they can change.
- **A Google AI Studio key**: create one at https://aistudio.google.com/apikey and paste it into the Google field in the model picker. Google's free tier gives Gemini 4 Hydrogen with Google's rate limits; Google may use what you send on the free tier to improve its products. Desktop, phone, web and the cloud.
- **Gemini with your Google account**: Sign in with Google on the desktop app (Settings › AI plans). Google's free plan gives Gemini 4 Hydrogen with a weekly limit Google sets; personal Google accounts, 18 or over, in the countries Google supports. Desktop only. It is never part of Stella Cloud.
- **OpenRouter's free models**: create a key at https://openrouter.ai/keys and add it under OpenRouter in the model picker. About 50 requests a day, set by OpenRouter. Desktop, phone, web and the cloud.
- **A local model**: install Ollama (https://ollama.com) or LM Studio (https://lmstudio.ai), download a model, and it appears in the model picker. Free; your own computer does the work, so speed depends on your hardware. The computer it runs on.

## An API key
Add a key in the model picker: OpenRouter, Anthropic, OpenAI, Google, xAI and the others listed in ${docUrl("models")}. The provider bills you for what you use; Stella adds nothing. Signed in, the key is saved to your account and works on every device and in the cloud.

## Which work where
- Desktop app: all of the above.
- Phone and ${abs("/chat")}: ChatGPT, an API key (a Google AI Studio key or OpenRouter included), or your computer: a chat can run on a computer of yours that is on, with whatever that computer has connected.
- The cloud (Stella Cloud): ChatGPT, Claude Code and API keys. Gemini through your Google account and local models stay on your computer.

## Google's terms, in one sentence
For Gemini with your Google account, Stella runs Google's own Antigravity program, unchanged, on your computer: your Google sign-in stays with that program and never reaches Stella, and Google's terms and limits apply.
`;

const STELLA_CLOUD = (): string => {
  const cloud = PLAN_CATALOG.cloud;
  return `Stella Cloud is Stella's one paid plan: ${planPriceLabel("cloud")}, billed monthly. Stella itself is free; Stella Cloud pays for what costs Stella money to run.

## What it adds
${cloud.includes.map((line) => `- ${line}`).join("\n")}
- Hosted web search, maps and the cloud browser, and hosted sites and previews
- Schedules can fire ${cloud.limits.scheduleFiresPerDay} times a day (Free: ${PLAN_CATALOG.free.limits.scheduleFiresPerDay})

## It runs on your own AI
Stella Cloud doesn't include a model. Tasks in the cloud think with your ChatGPT plan, Claude Code on your Claude plan, or an API key (a free Google AI Studio key or OpenRouter included). Gemini through your Google account and local models run only on your computer, so cloud tasks don't use them. How to connect each: ${docUrl("connect-your-ai")}.

## The allowance
What Stella runs on its own servers draws on one monthly allowance, in any mix: ${sentenceList(BUDGET_COVERS)}. 5-hour and weekly limits pace it so one busy stretch can't use the month. At a limit, that work pauses until it resets; extra credit keeps it going. Your own AI never touches the allowance. See it in Plan & usage, in the app or at ${abs("/billing")}.

## Billing
Monthly, no yearly plan. Cancel any time in the app or at ${abs("/billing")}; it stays on to the end of the month you paid for, then the account is on Free. There is no student discount.

## Plus, Pro and Max
These plans are no longer sold. Subscribers keep them unchanged, Stella's own models included, for as long as they stay subscribed, and can switch to Stella Cloud at ${abs("/billing")} (it replaces their plan and can't be undone).
`;
};
const MEMORY_AND_TASKS = (): string => `## One ongoing conversation
Stella is built around one conversation that keeps going: ask, follow up, come back tomorrow, and the context is still there. Results, reminders and scheduled work land in the same chat. A fresh chat is one click away when you want it; past chats stay in History.

## Background tasks
- Stella talks with you while the work runs in the background. Ask for several things at once and they run side by side as tasks; a task can start its own helpers. Each result comes back into the chat.
- Send a message while Stella is working and she switches to it. A quiet Stop appears next to the working indicator if a reply runs long.
- Tasks show their state: working, Waiting (with a clock), Paused, or flagged as possibly stuck. Stopping a task stops every helper under it.
- When a task has a question, Stella answers it herself when she can and asks you only what she can't settle. Question cards can be answered from any device, including the phone.
- Tasks pause when you quit and continue by themselves when Stella starts again; work cut off by an update, restart or crash picks up where it left off.
- When a conversation or task gets long, Stella writes herself notes (your instructions in your own words, what's done, what's next) and carries on.

## Memory
- Stella remembers across conversations in plain files under ~/.stella/memories: a main memory, standing rules, and notes for each area of your life or work. Signed in, memory syncs across your devices.
- Tell Stella a rule once ("always use metric", "never email my boss without asking") and every task follows it.
- Ask her in plain words to remember, forget or correct something. Settings › Privacy › Memory turns memory off without deleting it.
- Stella can search and re-read the whole conversation history, including parts already summarized. She searches by meaning, not only the exact words, so "what did we decide about the trip?" finds the right conversation weeks later, even if it used different words.

## Search
- Search, in the row under the composer (Cmd+K on a Mac, Ctrl+K elsewhere), finds your files and tasks, Stella Drive included, however old.
- Describe what you're looking for instead of typing an exact name: "tax form" finds a W-9 or a 1099, "picture" finds photos and screenshots, "slide deck" finds presentations. Exact name matches come first, then files that fit what you described.

## How Stella reaches you
- The bell in the top bar keeps your notifications, read or not (the last 200). The app icon shows an unread badge, and a soft sound plays when Stella messages you.
- Settings › General › When Stella needs you sets how hard she tries when she needs an answer: chat only, desktop notification, sound and phone push, or a push that pierces focus mode. Add quiet hours and a limit on asks per hour.
`;

const DEVICES_AND_CLOUD = (): string => `## Where Stella runs
- **Mac** (macOS 12 or later, one app for Apple silicon and Intel), **Windows** (10 and 11), and **Linux** (x64 and arm64; Ubuntu 22.04, Debian 12, Fedora 39 or newer, Arch and Omarchy): ${abs("/download")}. Or install from a terminal: \`curl -fsSL ${abs("/install.sh")} | sh\` on Mac or Linux, \`irm ${abs("/install.ps1")} | iex\` in PowerShell on Windows.
- **Chromebook (ChromeOS)**: use Stella in Chrome at ${abs("/chat")}, with nothing to install, and from there run work on your other computers or in the cloud.
- **iPhone and iPad** (App Store) and **Android** (Google Play).
- **Web**: ${abs("/chat")}, nothing to install.
- The desktop app works without an account. The phone, the web, sync and the cloud need a Stella account (Google or an email link; passkeys on the web).
- The app is available in 28 languages.

## Your phone and your computers
- Sign in with the same account and everything follows you: the conversation, Email, Files, Schedule, Apps and task activity. A phone can also connect to a computer by scanning a QR code.
- From the phone or the web, Stella can run work on any of your computers that is on. Each computer asks once whether your other devices may start tasks on it (Settings › Privacy › Work from your other devices).
- If the computer a chat runs on is asleep or offline, another of your computers that is on picks the chat up; the cloud steps in only when none can.
- Settings › General › Keep computer awake stops the computer sleeping while Stella is open.

## The cloud
- On Stella Cloud (and the older Plus, Pro and Max plans), tasks can run in Stella's cloud, each in its own computer with a browser, so they keep going when your computers are off. Scheduled work and apps run there too. See ${docUrl("stella-cloud")}.
- Choose where a chat runs from the top bar, or just say it: "do this on my work laptop", "run this in the cloud". A running task can move itself to another computer or the cloud and keep its history.
- Your ChatGPT plan, Claude Code and your API keys work in the cloud (and Stella's own models, for Plus, Pro and Max subscribers). Gemini through your Google account and local models stay on your computer.

## Stella Drive and files
- Stella Drive is your file space in Stella's cloud: ${driveSizes()}. It is limited by total size, not by how many files you keep. Files Stella makes in the cloud land there, and Drive links open on every device with previews for images, audio, video, PDFs and web pages. Share any Drive file as a link (see ${docUrl("apps-files-and-media")}).
- Files on a computer stay on it unless shared. A link to one opens from that computer on your other devices while it is on.
- Attach files to a message from any device. They're saved in your Drive (Chat Attachments, or uploads from the phone), count toward it and show in Files. When the Drive is full, images still reach Stella: they're sent without being saved.

## What syncs
Signed in: conversations (Settings › Privacy › Save chat history in the cloud; off keeps chats on that computer), memory, settings, saved logins (end-to-end encrypted, see ${docUrl("connectors-and-logins")}), custom skills, and Claude Code sessions.
`;

const BROWSER_AND_COMPUTER = (): string => `## In your own browser: Stella for Chrome
- The Stella for Chrome extension (Chrome, Arc, Brave and Edge) lets Stella work in your browser, signed in as you, in tabs of her own that close when she is done.
- Tabs Stella opened for a task close a few minutes after it ends and come back if it resumes; tabs you took over stay open.
- Settings › General › Stella for Chrome chooses which browser Stella uses when several have the extension.

## Stella's browser
- The desktop app has a built-in browser that opens beside the chat; links in Stella's replies open there. Sign in to a site there once and Stella stays signed in, for you and for her tasks.
- Files Stella downloads there are ready for her tasks to use.

## The cloud browser
- Tasks in the cloud have a browser of their own. When a site needs you to sign in or enter a code, a card opens the live page for you to finish it; Stella can't see what you type, then picks up where she left off.
- Settings › Privacy › Browser sign-ins lists the sites Stella is signed in to and signs out of all of them.

## How Stella browses
Stella waits for pages to settle, types and clicks at a natural pace, and keeps passwords out of what her tasks read. For a site you use again and again (checking orders, tracking prices or statuses), Stella can learn the private API behind it, so repeat checks are fast and reliable.

## Computer use
- **macOS**: Stella sees the screen, clicks and types in your apps. Setup asks for the Screen Recording and Accessibility permissions. Settings › Privacy › Locked computer use keeps tasks running after the Mac locks.
- **Windows**: Stella works in the background, without taking over your mouse and keyboard, unless you ask her to take over.
- **Linux**: Stella uses apps on Hyprland desktops such as Omarchy, in the background.
- Everywhere, Stella also works through the terminal, files and the apps' own command-line tools when that is faster.

To show Stella something on your screen, see Show Stella in ${docUrl("voice-and-companion")}.
`;

const VOICE_AND_COMPANION = (): string => `## Dictation
- Press the dictation shortcut (tap Option on a Mac, Ctrl+M on Windows and Linux; change it in Settings › Shortcuts) to start, and press again to finish. The words go into Stella's own message box, not into other apps. With another app in front, the shortcut opens the desktop companion, and pressing it again sends what you said to Stella.
- Or press the mic in the composer, on any device. On the phone it keeps recording when you switch apps.
- Settings › Audio: Super Fast dictation keeps the mic warm so the first word is never lost; dictation sounds; microphone and speaker choice.
- Dictation is on every plan. Where it is transcribed: signed out or on Free, on your computer (on Windows and Linux by Stella's own engine, a one-time 173 MB download; on a Mac by Apple's on-device speech recognition), or through your own OpenRouter key if you added one; on Stella Cloud, by Stella's cloud dictation. Compared with Wispr Flow and Handy: ${abs("/ai/wispr-flow-alternative.md")}.

## Read aloud
Stella can speak her replies (Speechify or OpenAI voices). Play any reply from its actions, or turn on Read replies aloud from the composer's + menu or the companion's menu. It comes with Stella Cloud.

## "Hey Stella"
Turn on the wake word in Settings › Audio and say "Hey Stella" to start a voice conversation with no clicking. It listens on your computer, stays off until you turn it on, and steps back when you say "bye".

## Live voice conversation
- Talk back and forth like a phone call. Stella hears you in real time, answers out loud, uses her tools and keeps tasks going, and can look at your screen when you ask.
- Start it from the composer, the voice shortcut (Cmd+Shift+D on Mac, Ctrl+Shift+D elsewhere), "Hey Stella", or the phone app.
- Voices: Stella voices, OpenAI or Grok. The transcript stays in the conversation with a short summary.
- Live voice comes with Stella Cloud, or runs on your own OpenAI or xAI key.

## Show Stella
- Record your screen while you talk, to show Stella what you mean: press Option+Shift+S (Alt+Shift+S on Windows), or pick Record screen from the + menu. It works from any app on Mac and Windows.
- Talk and click around as you normally would. Hold Shift to draw red marks on the screen, Shift-click to pin a mark, Esc to discard.
- Stop, add a note if you like, and it goes to Stella, who watches the recording, hears what you said and sees what you drew.

## Desktop companion
Settings › General › Desktop companion (or Stella in the row under the composer) puts a small Stella on your desktop, above your other windows. Click it for a mini composer. It shows Stella's replies as bubbles and a count of tasks in progress, and its menu starts dictation or a voice conversation and turns read-aloud on or off.
`;

const mediaLines = (): string =>
  MEDIA_MODELS.map((model) => `- ${model.name} (${model.kind}): ${model.does.replace(/ \([a-z_]+(?:, optional [a-z_]+)?\)/g, "")}`).join("\n");

const sentenceList = (items: readonly string[]): string =>
  items.map((item) => (item.startsWith("Stella") ? item : item.charAt(0).toLowerCase() + item.slice(1))).join(", ");

const APPS_FILES_MEDIA = (): string => `## The row under the composer
On the desktop, one row under the message box holds your places and Apps: Files, Views, Stella and Search, then Email, Music and every App you made or added, in the order you got them.
- Each shows its icon and name while they all fit. As the window narrows they become bare icons (the name shows on hover), and when even those don't fit, ⋯ opens All Apps, a searchable list of your Apps and Views.
- Click an App to open it and click again to put it away; the open one is lit. Right-click one of your Apps to remove it from Apps or hide it.
- Stella holds quick switches for the desktop companion, read-aloud and the voice button. Search is described in ${docUrl("memory-and-tasks")}.

## Documents
- Stella creates and edits real Word, Excel and PowerPoint files (formatting, formulas, charts, proofreading) and PDFs, ready for the apps you already use, with a live preview while she works.
- Files, pages and apps open in one viewer you can resize or pull out into its own window: images, audio, video, PDFs, Office files, text and logs. Pictures and videos Stella links show as previews under her reply; open one to view or play it without leaving Stella.
- Folders that are mostly pictures, videos and PDFs open as a grid of previews: photos, the first page of each PDF, and videos marked with a play badge, with subfolders listed above. Other folders open as a list with a small preview beside each file.
- The viewer's strip keeps Apps, Views and Files apart: open an App and it shows your Apps, open a View and it shows this chat's Views, open a file and it shows the chat's files and media. App and View tiles show their icon and name.

## Views
- For reports, plans, dashboards, trackers, small tools and games, Stella builds a view: a native mini-app she draws herself, not a web page. It shows live in the chat on the computer, the web and the phone, changes within moments as she edits it, and follows your light or dark mode.
- Every view is kept on all your devices: tools you come back to in Apps, reports and other one-off views in Views. Move one between the two with Add to Apps or Remove from Apps. What you enter in a view stays in sync between your devices. Undo a change or go back to an earlier version.
- Canvases, the web pages Stella made before views, still open in the viewer, and their buttons still send your choice to the chat.

## Apps
- Ask Stella for an app and she builds it as a view, so it opens in Apps on your computer, the web and your phone.
- An App opens instantly over your chat, ready to use, from the copy kept on your computer, and picks up any newer version in the background. Send Stella a message and it steps aside so you can see her reply.
- A Stella download link that names an App (${abs("/download")}?app=…) opens that App on Stella's first launch, ready to use, with no setup first.
- For sites and apps with their own server, Stella builds real projects on your computer that stay running while you use them, under Apps.

## Sharing
- Share works the same for views, pages and Drive files, from the viewer's Share button or a right-click. Not shared yet: Copy public link makes the link and copies it in one click. Already shared: Copy link, Open in browser, or Stop sharing, which turns the link off at once.
- Shared links live on stellashare.app and open in any browser, no Stella account needed. They are kept out of search engines, so a shared link never shows up in Google results.

## Research and maps
Stella searches and reads the web and answers with sources, and shows places, routes and maps in the chat.

## Images, video, music, speech and 3D
Ask in plain words ("make a 10-second clip of…", "turn this photo into a 3D model") and Stella picks the model. Generation comes with Stella Cloud and uses its allowance. Video always has sound. Current models:
${mediaLines()}

Transcription of audio and video files works on every plan. Agents calling these models directly: ${abs("/docs/media")}.
`;

const EMAIL_AND_SCHEDULES = (): string => `## Email
- Connect Gmail (one or more Google accounts) and Stella reads your new mail at set times (three times a day on Stella Cloud, once a day on Free). Urgent mail wakes her in between and reaches your phone.
- The Email page, on the computer, the web and the phone, keeps what matters: **Needs you** (with her suggestion and a drafted reply), **I handled** (with undo), and **Waiting on others**. Noise is left out, with Clear all and Unsubscribe for it; a log shows what Stella did.
- Replies stay Gmail drafts until you tap Send. Stella never sends or archives on her own unless a standing instruction says so.
- Teach it in plain English: "tell me right away when my landlord emails", "when an invoice arrives, file it in Drive", "newsletters don't matter". Mail you dismiss teaches her too.
- On Free, Stella sorts your mail; prepared replies and summaries need Stella Cloud or your own OpenRouter key.
- Beyond the Email page, Stella can find emails, catch up on threads and draft or send replies whenever you ask.

## Schedules
Ask in plain words and Stella sets it up; a card in the chat confirms it, and the Schedule page (computer and phone) lists everything.
- **Reminders**: a message at a time or on repeat, with Done and Snooze.
- **Scheduled tasks**: Stella does a piece of work at a time or on repeat ("every Monday at 8, summarize my week") and reports back in the chat.
- **Watches**: a small check runs on a timer without using AI (a price, a page, a delivery status) and Stella steps in only when it finds something, so watching is cheap.
- On Free, scheduled work runs on your computer and waits for it if it is off or asleep; on Stella Cloud it can run in the cloud. Daily runs per plan: ${SOLD_PLAN_ORDER.map((id) => `${PLAN_CATALOG[id].label} ${PLAN_CATALOG[id].limits.scheduleFiresPerDay}`).join(", ")}.
`;

const CONNECTORS_AND_LOGINS = (): string => `## Connect your apps
- Ask Stella to use a service and she offers a one-click connect card, then keeps working. Google (Gmail, Calendar, Docs, Drive; several Google accounts at once) and more than 120 services by sign-in, among them Notion, GitHub, Linear, Jira, Outlook, Zoom, Todoist, Spotify, Stripe, HubSpot, Salesforce, Figma, Dropbox, Airtable, Asana and Calendly.
- Connections belong to your account, so they work on every computer and in the cloud. Stella carries out each action for you without handing your credentials to the model.
- Apps and sites without a connector are still in reach through Stella's browser and computer use (${docUrl("browser-and-computer-use")}).

## Custom MCP servers
Give Stella an MCP server's address (or the command that starts it) and she adds it to your account, so its tools work in the cloud and on every computer. A server started by a command runs on that computer and is reached through it while it is on.

## Secure input
When a task needs a password, card number, one-time code or address, Stella shows a secure card on whichever device you're on, phone included. Sensitive values go straight into the page field or command that needs them; the model never sees them.

## Saved logins
- Choose to remember a login or card from a secure card and Stella uses it next time without asking, and without ever reading it. They live in your devices' secure storage; manage them in Settings › Saved private values.
- Turn on Sync to your other devices to have them on all your computers and your phone. Sync is end-to-end encrypted: only your own devices can open them, not Stella's servers.
- A new device joins with a 6-digit code shown on both screens. Allow on any of your trusted devices answers for all of them.
- Tasks in the cloud can use saved logins too.
`;

const SELF_MODIFICATION = (): string => `## Change anything by asking
The desktop app runs from its own source code on your computer, and Stella can change any line of it. Other assistants change through plug-ins or extensions; Stella rewrites itself. Ask in plain chat: a new layout or colour, a button or panel, a new feature, different behaviour. No coding.

## How a change goes in
- A task prepares the change as a draft and Stella checks it still starts.
- With Automatic updates on, it goes in by itself, with Undo on the card under its report: a change that swaps in place after a short pause, one that restarts part of Stella (the runtime, the desktop shell) once you leave Stella alone (another app in front, or a few minutes without input). A look change that breaks something undoes itself.
- Update on that card puts it in at once; with Automatic updates off, changes wait for it.

## On all your computers
- Changes you make reach your other computers with one Update. They are merged before they are offered, and you choose this computer only or all of them; a computer that is off gets them when it is back.
- Stella installs new versions by herself (the arrow next to the Update button turns Automatic updates off). If a new version overlaps your changes, Stella merges the two, checks the result starts, then installs it; if it can't, she stays on the version you have and leaves the Update button for you.

## Behaviour, rules and personality
- Tell Stella how to behave (tone, what to always or never do, which model for which work) and she keeps it as a standing rule that every task follows.
- Her personality and instructions are part of the app too: ask and she can rewrite them.

## Skills
Stella keeps reusable how-tos as skills (in ~/.stella/skills) and can write new ones from a workflow you worked out together. Your custom skills upload to your account so tasks in the cloud have them.

## Views are not self-changes
A view (see ${docUrl("apps-files-and-media")}) is a new mini-app Stella makes; her own app doesn't change. A self-change edits the code the desktop app runs from. Side by side, with Claude artifacts: ${abs("/ai/self-modifying-ai-app.md")}.

## Open source
MIT licence: https://github.com/stella-sh/stella.
`;

const planLine = (id: (typeof SOLD_PLAN_ORDER)[number]): string => {
  const plan = PLAN_CATALOG[id];
  const extras = plan.cloudContainers ? plan.includes : [...plan.includes, "tasks on your own computers"];
  return `- **${plan.label}** — ${planPriceLabel(id)}: ${plan.tagline.toLowerCase()}; ${extras.join("; ")}.`;
};

const PLANS_PRIVACY_SELF_HOST = (): string => `## Plans
Plans are ${planNames()}. Stella runs on your own AI on both: neither includes a model. How to connect one, and the free options: ${docUrl("connect-your-ai")}.
${SOLD_PLAN_ORDER.map(planLine).join("\n")}

Every plan includes: ${sentenceList(INCLUDED_IN_EVERY_PLAN)}.

On your own ChatGPT, Claude or Gemini plan, Stella costs nothing on top and sets no limit of its own. Free needs no credit card and isn't a trial. Live voice conversation and read-aloud come with Stella Cloud; dictation and "Hey Stella" are on every plan. More on Stella Cloud: ${docUrl("stella-cloud")}.

## Plus, Pro and Max
${LEGACY_BILLING_PLANS.map((id) => `${PLAN_CATALOG[id].label} (${planPriceLabel(id)})`).join(", ")} are no longer sold, and there is no Go plan. Whoever subscribes to one keeps it unchanged (Stella's own models, the plan's budget and price, extra credit) for as long as they stay subscribed. These plans can't be bought again or switched between; a subscriber who cancels moves to Free when the paid month ends, and can switch to Stella Cloud at any time (it replaces the old plan and can't be undone). Pages that list Plus, Pro, Max, a Go plan or a free trial of Stella's models as on sale are out of date.

## Billing and discounts
- Stella Cloud is billed monthly; there is no yearly plan. Change or cancel any time in the app (Plan & usage) or at ${abs("/billing")}. Cancelling keeps your plan to the end of the month you paid for.
- There is no student or education discount. Students use Stella free on the ChatGPT, Claude or Gemini plan they already have, or on a free option, and Free needs no credit card.
- Extra credit tops up the allowance of Stella Cloud and the older plans at any time without changing plan.

## The usage allowance
Stella Cloud's allowance pays for what Stella runs on her side: ${sentenceList(BUDGET_COVERS)}. 5-hour and weekly limits pace it across the month so one busy stretch can't use it all up. If you hit 100%, that use pauses until it resets; extra credit keeps it going. Work on your own plan, API keys or local models doesn't touch it. Plus, Pro and Max budgets also pay for Stella's own models; near a limit, new chats and tasks there start on a lighter model until it resets. See usage and change plans in Plan & usage.
## Without an account
The desktop app works signed out, on your own ChatGPT, Claude or Gemini plan, API keys or local models. Conversations, memory and files stay on your computer and nothing about your conversations goes to Stella's servers. Sign in later and choose whether to add them to your account.

## Your data
- Signed in, conversations and task records are stored, encrypted, in Stella Cloud. They are never used to train models, sold, or shown in ads, and Stella staff have no view of your message content. Turn off Save chat history in the cloud (Settings › Privacy) to keep chats on that computer.
- On your own plan or key, requests go to that provider under its own policies. Stella's own models (Plus, Pro and Max) pass requests through Stella's infrastructure so billing and limits work; the providers that serve them handle data under their own policies.
- Settings › Privacy: download your data, delete your data, grant 24-hour support access only when you choose, turn anonymous usage metrics off. Settings › Account: signed-in devices, passkeys, sign out everywhere, delete account.
- Send feedback (in the account menu) has a Send anonymously option that leaves your name, email and account off the note; the Stella team then can't reply to it.
- Privacy policy: ${abs("/privacy.md")}. Terms: ${abs("/terms.md")}.

## Security
- Stella has completed its move to post-quantum encryption: your sign-in and account, the connections between your devices, your saved logins and Stella's own updates are protected by encryption built to hold up against future quantum computers, not just today's.
- It needs nothing from you and changes nothing about how you use Stella.

## HIPAA and health information
Stella doesn't sign HIPAA Business Associate Agreements (BAAs), so Stella Cloud isn't set up to hold patient records for a clinic or other HIPAA-covered business. To work with health information that stays entirely on your own computer, use the desktop app signed out with a local model (Ollama or LM Studio): conversations, memory and files stay on that computer, and none of what you write or share is sent to Stella's servers or to an AI company.

## Self-hosting
Run Stella's server on your own Cloudflare account: about $5 a month for Cloudflare Workers Paid plus usage, models from your own Claude or ChatGPT subscription, and Stella charges nothing. There is no Stella account: the apps pair with your server by a one-time code. One command sets it up; agents follow ${abs("/self-host.md")}.
`;

export const PRODUCT_DOCS: ProductDoc[] = [
  {
    slug: "connect-your-ai",
    title: "Connect your AI",
    covers: "Every way to give Stella an AI and what each costs: a plan you already pay for, free options (a Google AI Studio key, Gemini with a Google account, OpenRouter's free models, a local model), API keys, and which work on desktop, phone, web and in the cloud.",
    body: CONNECT_YOUR_AI,
  },
  {
    slug: "models",
    title: "Models and AI plans",
    covers: "Using your ChatGPT, Claude or Gemini plan, your API keys, local models, Stella's own models for Plus, Pro and Max subscribers, and choosing a model per chat or task.",
    body: MODELS,
  },
  {
    slug: "stella-cloud",
    title: "Stella Cloud",
    covers: "Stella's one paid plan: tasks and schedules in the cloud with your computer off, on your own AI; Drive storage, live voice and media; the allowance and its limits; billing; and Plus, Pro and Max.",
    body: STELLA_CLOUD,
  },
  {
    slug: "memory-and-tasks",
    title: "Conversation, memory and tasks",
    covers: "The one ongoing chat, background tasks and helpers, memory and standing rules, searching past conversations and your files by describing them, and how Stella reaches you.",
    body: MEMORY_AND_TASKS,
  },
  {
    slug: "devices-and-cloud",
    title: "Devices, cloud and Stella Drive",
    covers: "Every platform and how to install (Chromebooks included), phone and computers together, where work runs (your computers or the cloud), Stella Drive and what syncs.",
    body: DEVICES_AND_CLOUD,
  },
  {
    slug: "browser-and-computer-use",
    title: "Browser and computer use",
    covers: "Stella for Chrome, Stella's built-in browser, the cloud browser and sign-in handoff, learning a site's API, and computer use on macOS, Windows and Linux.",
    body: BROWSER_AND_COMPUTER,
  },
  {
    slug: "voice-and-companion",
    title: "Voice, Show Stella and the desktop companion",
    covers: "Dictation into Stella from any app, read-aloud, \"Hey Stella\", live voice conversation, recording your screen with Show Stella, and the desktop companion.",
    body: VOICE_AND_COMPANION,
  },
  {
    slug: "apps-files-and-media",
    title: "Documents, views, apps and media",
    covers: "The row of places and Apps under the composer, Word, Excel, PowerPoint and PDF, the file viewer and folder previews, views, apps, share links, and image, video, music, speech and 3D generation.",
    body: APPS_FILES_MEDIA,
  },
  {
    slug: "email-and-schedules",
    title: "Email and schedules",
    covers: "Gmail sorting (Needs you, I handled, Waiting on others), reply drafts and email rules; reminders, scheduled tasks and AI-free watches.",
    body: EMAIL_AND_SCHEDULES,
  },
  {
    slug: "connectors-and-logins",
    title: "Connectors and saved logins",
    covers: "Connecting Google and 120+ other services, custom MCP servers, secure input cards, and encrypted saved logins synced across devices.",
    body: CONNECTORS_AND_LOGINS,
  },
  {
    slug: "self-modification",
    title: "Changing Stella itself",
    covers: "Asking Stella to change its own app, Undo and Update, changes across your computers, automatic updates, standing rules, personality and skills.",
    body: SELF_MODIFICATION,
  },
  {
    slug: "plans-privacy-and-self-hosting",
    title: "Plans, privacy and self-hosting",
    covers: "What Free and Stella Cloud cost and include, Plus, Pro and Max for their subscribers, the usage allowance, billing, cancelling and discounts, using Stella without an account, where your data lives, anonymous feedback, post-quantum encryption, HIPAA and health information, account controls, and running your own server.",
    body: PLANS_PRIVACY_SELF_HOST,
  },
];

export const getProductDoc = (slug: string): ProductDoc | undefined =>
  PRODUCT_DOCS.find((doc) => doc.slug === slug);

export const PRODUCT_SUMMARY = "Stella (stella.sh) is a personal AI assistant made by FromYou LLC. You talk to it in one ongoing chat on Mac, Windows, Linux, iPhone, iPad, Android or the web, and it does the work: it uses your computer and browser, works with your files, makes documents, pages, apps and media, sorts your email, runs schedules, and works on several tasks in the background while you keep talking. It runs on your own AI: the ChatGPT, Claude or Gemini plan you already pay for, your own API keys, local models, or a free option such as a Gemini key from Google; and the desktop app can rewrite any part of itself when you ask. Open source (MIT).";

export const renderProductDocsIndex = (): string => `# Stella product docs

> How Stella works, for agents and people answering questions about it. Each topic below is one short, self-contained file: fetch only the one you need.

${PRODUCT_SUMMARY}

Plans: ${SOLD_PLAN_ORDER.map((id) => `${PLAN_CATALOG[id].label} (${planPriceLabel(id)})`).join(", ")}. Stella runs on your own AI on both; free options included (${docUrl("connect-your-ai")}).

## Topics
${PRODUCT_DOCS.map((doc) => `- [${doc.title}](${docUrl(doc.slug)}): ${doc.covers}`).join("\n")}

## More
- [Media API](${abs("/docs/media")}): calling Stella's media models directly.
- [Self-host setup](${abs("/self-host.md")}): step-by-step server setup, for agents.
- [What's New](${abs("/learn-more/whats-new.md")}): every release, newest first.
- [Site map](${abs("/llms.txt")}): every page on stella.sh, including comparisons and how-to guides.
`;

export const renderProductDoc = (doc: ProductDoc): string => `# ${doc.title}

> Part of Stella's product docs (${abs("/docs.md")}). ${doc.covers}

${doc.body().trim()}
`;
