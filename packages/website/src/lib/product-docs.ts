import { MEDIA_MODELS } from "@stella/contracts/media-models";
import { BUDGET_COVERS, INCLUDED_IN_EVERY_PLAN, PLAN_CATALOG, PLAN_ORDER, planPriceLabel } from "@/lib/plans";
import { formatStorageSize } from "@stella/contracts/billing-plans";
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
  const labels = PLAN_ORDER.map((id) => PLAN_CATALOG[id].label);
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
};

const driveSizes = (): string =>
  PLAN_ORDER.map((id) => `${PLAN_CATALOG[id].label} ${formatStorageSize(PLAN_CATALOG[id].limits.driveBytes)}`).join(", ");

const MODELS = (): string => `Stella is the app; the thinking comes from a model you choose. Any one of these is enough, and they mix freely.

## Use an AI plan you already pay for
Stella adds no charge or limit to model calls on these plans. Cloud GPU rentals still use your Stella budget. Open the **Account menu** and choose your plan next to **Add** to sign in.
- **ChatGPT** (Plus, Pro and other ChatGPT plans): Sign in with ChatGPT, then select the account you want to use. Works on your computers and in the cloud. Models include GPT-6.3 Astra.
- **Claude** (Pro, Max, Ultra, or a Team or Enterprise seat): through Claude Code, Anthropic's own tool. Stella installs it in one click if it's missing, keeps it updated and repairs a broken install. Sign in on each computer or in the cloud; connect several Claude accounts and choose which one each computer uses.
- **Gemini** (a personal Google account; Google AI Pro and Ultra give the most use): Free Google accounts and Google AI Plus work with Gemini 4 Hydrogen. Choose **Sign in with Google** in the window that opens. Gemini runs as Google ships it, with Google's own instructions and built-in tools, on the computer you signed in on, and shows in the model picker on that computer and on your phone.

When a plan hits its own usage limit, a card in the chat shows what paused, with a Resume button.

## Stella's own models
With a Stella account, Stella's hosted models work with nothing to set up. Free includes a one-time trial on DeepSeek V4.1 Flash, for chat and tasks; live voice comes with the paid plans. Plus (${planPriceLabel("plus")}), Pro (${planPriceLabel("pro")}) and Max (${planPriceLabel("max")}) give you a smarter Stella: GPT-6.1 Terra in the main chat, DeepSeek V4.1 Flash in tasks. Each includes live voice, image, video, music and 3D, and the cloud. They differ in how much use they include: Pro gives 2.5 times Plus's usage and Max 5 times, from one shared budget. See ${docUrl("plans-privacy-and-self-hosting")}.

## Your own API keys
Add a key from the model picker: Anthropic, OpenAI, Google, xAI, OpenRouter, Vercel AI Gateway, Cerebras, Hugging Face, Kimi (Moonshot), MiniMax, Z.AI, OpenCode, and GitHub Copilot by sign-in. A key added while signed in is saved to your Stella account, so it also works on your phone and in the cloud; signed out, it stays on that computer. Stella never bills use on your own key. New models from your providers appear in the picker as soon as they are released, and any unlisted model id can be typed in.

## Local models
Stella connects to a local OpenAI-compatible server. Models on Ollama (127.0.0.1:11434), LM Studio (:1234), Jan (:1337), llama.cpp's server (:8080) and vLLM (:8000) appear in the model picker by themselves; for any other server, enter its address and the model name. Local models never use a Stella budget. Setup, what stays on your computer signed out vs signed in, and how Stella compares with LM Studio, Jan and Msty Studio: ${abs("/ai/local-ai-app.md")}.

## Choosing a model
- The model picker (Models in the top bar, or in the composer) sets the model and reasoning effort for a chat. Each chat remembers its choice, and the picker shows only models the place the chat runs can use.
- Choose Claude directly in the model picker. The old "Use Claude Code instead" switch is gone.
- **Fast mode** is in the model picker for ChatGPT and supported Claude models (Opus and Fable). On desktop, set it separately for Stella and each agent. Fast mode is also in the iPhone TestFlight builds (1.1.9 and 1.2.0). ChatGPT uses more of your plan allowance. Claude charges paid credits as extra usage, outside your subscription. Stella asks you to confirm that cost the first time you turn it on.
- Type @ in the composer to send a message to another engine for that turn, for example to try Gemini when another model declines.
- Tell Stella which model to use for which kind of work ("use Claude for coding, ChatGPT for browsing") and she keeps it as a standing rule; the tasks she starts follow it.
- Realtime voice (Stella voices, OpenAI or Grok), read-aloud (Speechify or OpenAI) and image generation each have their own provider, set in the model picker's Voice and Image tabs.
`;

const MEMORY_AND_TASKS = (): string => `## One ongoing conversation
The desktop app opens straight into chat. Try a suggestion or type your own request. Your first replies include a next step you can tap.

Stella is built around one conversation that keeps going: ask, follow up, come back tomorrow, and the context is still there. Results, reminders and scheduled work land in the same chat. A fresh chat is one click away when you want it; past chats stay in History.

## Background tasks
- Stella talks with you while the work runs in the background. Ask for several things at once and they run side by side as tasks; a task can start its own helpers. Each result comes back into the chat.
- Send a message while Stella is working and she switches to it. A quiet Stop appears next to the working indicator if a reply runs long.
- Look at the working indicator to see what Stella is doing, like checking your Drive. Open Activity at the top to follow a task's checklist.
- Tasks show their state: working, Waiting (with a clock), Paused, or flagged as possibly stuck. Stopping a task stops every helper under it.
- When a task has a question, Stella answers it herself when she can and asks you only what she can't settle. Question cards can be answered from any device, including the phone.
- Tasks pause when you quit and continue by themselves when Stella starts again; work cut off by an update, restart or crash picks up where it left off.
- When a conversation or task gets long, Stella writes herself notes (your instructions in your own words, what's done, what's next) and carries on.

## Always-on Stella
With Claude Max, a paid ChatGPT plan or Google AI Ultra connected, turn on Always-on Stella in Settings › Privacy. Stella follows up on unfinished work, looks over your week and saves what she finds for when you're back. You decide what to send, buy or book.

## Memory
- Stella remembers across conversations in plain files under ~/.stella/memories: a main memory, standing rules, and notes for each area of your life or work. Signed in, memory syncs across your devices.
- Tell Stella a rule once ("always use metric", "never email my boss without asking") and every task follows it.
- Ask her in plain words to remember, forget or correct something. Settings › Privacy › Memory turns memory off without deleting it.
- Stella can search and re-read the whole conversation history, including parts already summarized. She searches by meaning, not only the exact words, so "what did we decide about the trip?" finds the right conversation weeks later, even if it used different words. A partial word, a typo or a word that sounds the same can work too.

## Search
- Search at the top of Files finds your files and tasks, Stella Drive included, however old.
- Describe what you're looking for instead of typing an exact name: "tax form" finds a W-9 or a 1099, "picture" finds photos and screenshots, "slide deck" finds presentations. Exact name matches come first, then files that fit what you described.

## How Stella reaches you
- The bell in the top bar keeps your notifications, read or not (the last 200). The app icon shows an unread badge, and a soft sound plays when Stella messages you.
- Settings › General › When Stella needs you sets how hard she tries when she needs an answer: chat only, desktop notification, sound and phone push, or a push that pierces focus mode. Add quiet hours and a limit on asks per hour.
`;

const gpuRental = (): string =>
  `Sign in on any personal plan (${planNames()}) to rent a cloud GPU when available. Stella charges by the second at provider cost. Rates vary by GPU. Rentals draw from your shared plan usage first (the one-time trial on Free), then from any prepaid credits.`;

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
- On paid plans, tasks can run in Stella's cloud, each in its own computer with a browser, so they keep going when your computers are off. Scheduled work and apps run there too.
- Choose where a chat runs from the top bar, or just say it: "do this on my work laptop", "run this in the cloud". A running task can move itself to another computer or the cloud and keep its history.
- ChatGPT, Claude Code, your API keys and Stella's models all work in the cloud.

## Cloud GPUs
${gpuRental()} Cloud workspaces still require a paid plan.

## Stella Drive and files
- Stella Drive is your file space in Stella's cloud: ${driveSizes()}. It is limited by total size, not by how many files you keep. Files Stella makes in the cloud land there, and Drive links open on every device with previews for images, audio, video, PDFs and web pages. Share any Drive file as a link (see ${docUrl("apps-files-and-media")}).
- Large Drive files from your other devices stay online until you or Stella open them. Choose Keep on this computer for a file or folder you want offline, or Save as… for a separate copy. Moving a file in your Drive folder moves it across devices too.
- Files on a computer stay on it unless shared. A link to one opens from that computer on your other devices while it is on.
- Attach files to a message from any device. On desktop Stella keeps a copy as soon as you attach one, so you can move the original before sending. They're saved in your Drive (Chat Attachments, or uploads from the phone), count toward it and show in Files. When the Drive is full, images still reach Stella: they're sent without being saved.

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
- Or press the mic in the message box on your computer or phone. On the phone it keeps recording when you switch apps. On desktop and in the iPhone TestFlight builds (1.1.9 and 1.2.0), words appear in the message box as you speak. New words and corrections fade in as you go.
- Settings › Audio: Super Fast dictation keeps the mic warm so the first word is never lost; dictation sounds; microphone and speaker choice.
- Dictation is on every plan. Where it is transcribed: on Windows and Linux, on your computer by Stella's own engine (a one-time 173 MB download) when signed out or on Free; on a Mac, signed out, by Apple's on-device speech recognition; signed in on a Mac, or on a paid plan, by Stella's cloud dictation. Signed out with your own OpenRouter key, it uses that key. Compared with Wispr Flow and Handy: ${abs("/ai/wispr-flow-alternative.md")}.

## Read aloud
Stella can speak her replies (Speechify or OpenAI voices). Play any reply from its actions, or turn on Read replies aloud from the composer's + menu or the companion's menu. It's on every plan.

## "Hey Stella"
Turn on the wake word in Settings › Audio and say "Hey Stella" to start a voice conversation with no clicking. It listens on your computer, stays off until you turn it on, and steps back when you say "bye".

## Live voice conversation
- Talk back and forth like a phone call. Stella hears you in real time, answers out loud, uses her tools and keeps tasks going, and can look at your screen when you ask.
- Start it from the composer, the voice shortcut (Cmd+Shift+D on Mac, Ctrl+Shift+D elsewhere), "Hey Stella", or the phone app.
- Voices: Stella voices, OpenAI or Grok. The transcript stays in the conversation with a short summary.
- Live voice comes with every paid plan, or runs on your own OpenAI or xAI key.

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
On the desktop, one row under the message box holds your places and Apps: Files, Stella, Email, Music and every App you made or added, in the order you got them.
- Each shows its icon and name while they all fit. As the window narrows they become bare icons (the name shows on hover), and when even those don't fit, ⋯ opens All Apps, a searchable list of your Apps and Views.
- Click an App to open it and click again to put it away; the open one is lit. Right-click one of your Apps to remove it from Apps or hide it.
- Open Files for Search, the last five things you opened across devices, your files and your Views. See ${docUrl("memory-and-tasks")}.
- Open Stella for Record screen, the desktop companion, live voice and read-aloud.

## Music
Pick a genre to start a song. Skip ahead or go back to the previous song. Music fades from one song to the next. You can also play audio from Drive right in chat and open the viewer without losing your place.

## Documents
- Stella creates and edits real Word, Excel and PowerPoint files (formatting, formulas, charts, proofreading) and PDFs, ready for the apps you already use, with a live preview while she works.
- Files, pages and apps open in one viewer you can resize or pull out into its own window: images, audio, video, PDFs, Office files, text and logs. Pictures and videos Stella links show as previews under her reply; open one to view or play it without leaving Stella.
- Folders that are mostly pictures, videos and PDFs open as a grid of previews: photos, the first page of each PDF, and videos marked with a play badge, with subfolders listed above. Other folders open as a list with a small preview beside each file.
- The viewer's strip keeps Apps, Views and Files apart: open an App and it shows your Apps, open a View and it shows this chat's Views, open a file and it shows the chat's files and media. App and View tiles show their icon and name.

## Views
- Stella can put a chart, table or buttons right in an answer. For something you want to keep, ask for a View: a full page with its own layout, drawings and controls. Stella draws HTML pages right inside the desktop app. The preview stays with the reply.
- Every view is kept on all your devices: tools you come back to in Apps, reports and other one-off views in Views. Move one between the two with Add to Apps or Remove from Apps. What you enter in a view stays in sync between your devices. Undo a change or go back to an earlier version.
- Ask Stella to delete a View or App and it goes to Files › Recently deleted, where you can restore it.
- Canvases, the web pages Stella made before views, still open in the viewer, and their buttons still send your choice to the chat.

## Apps
- Ask Stella for an app and she builds it as a view, so it opens in Apps on your computer, the web and your phone.
- An App opens instantly over your chat, ready to use, from the copy kept on your computer, and picks up any newer version in the background. Send Stella a message and it steps aside so you can see her reply.
- A Stella download link that names an App (${abs("/download")}?app=…) opens that App on Stella's first launch, ready to use, with no setup first.
- On iPhone TestFlight 1.1.9 and 1.2.0, when a button in an App or View sends a message, the chat shows its title and the button label. Tap the bubble to read the whole request. Tap again to collapse it.
- An App can play audio from your Drive. If an App uses a helper on one computer, you can use it from your phone, the web or another computer while that computer is on.
- For sites and apps with their own server, Stella builds real projects on your computer that stay running while you use them, under Apps.

## Sharing
- Share works the same for views, pages and Drive files, from the viewer's Share button or a right-click. Not shared yet: Copy public link makes the link and copies it in one click. Already shared: Copy link, Open in browser, or Stop sharing, which turns the link off at once.
- Shared links live on stellashare.app and open in any browser, no Stella account needed. They ask search engines to leave the page out of results.
- Open a shared App or View in your own Stella and press Run to start it. You get your own copy of its saved values. Shared Apps and Views run separately from your Drive.

## Research and maps
Stella searches and reads the web and answers with sources, and shows places, routes and maps in the chat.

Products, flights, hotels and bookings can appear as cards with prices, times and a Buy, Book or Select button.

## 3D games and Blender
- Ask for a 3D scene or game and play it inside Stella. On Mac, Stella runs WebGL 2 pages, including Three.js, directly on the graphics chip. Stella can save a larger game as one HTML file in Drive for you to open on your computer.
- Stella can make, edit, animate and render Blender scenes. On Apple silicon Macs and x64 Linux she can set up Baku to run Blender in the background. She uses regular Blender for Python scripts, add-ons and interactive work.

## Images, video, music, speech and 3D
Ask in plain words ("make a 10-second clip of…", "turn this photo into a 3D model") and Stella picks the model. Generation comes with every paid plan and uses its usage budget. Video always has sound. Current models:
${mediaLines()}

Transcription of audio and video files works on every plan. Agents calling these models directly: ${abs("/docs/media")}.
`;

const EMAIL_AND_SCHEDULES = (): string => `## Email
- Connect Gmail (one or more Google accounts) and Stella reads your new mail at set times (three times a day on paid plans, once a day on Free). Urgent mail wakes her in between and reaches your phone.
- The Email page, on the computer, the web and the phone, keeps what matters: **Needs you** (with her suggestion and a drafted reply), **I handled** (with undo), and **Waiting on others**. Noise is left out, with Clear all and Unsubscribe for it; a log shows what Stella did.
- Replies stay Gmail drafts until you tap Send. Stella asks before sending an email.
- Teach it in plain English: "tell me right away when my landlord emails", "when an invoice arrives, file it in Drive", "newsletters don't matter". Mail you dismiss teaches her too.
- On Free, Stella sorts your mail; prepared replies and summaries need a paid plan or your own OpenRouter key.
- Beyond the Email page, Stella can find emails, catch up on threads and draft or send replies whenever you ask.

## Schedules
Ask in plain words and Stella sets it up; a card in the chat confirms it, and the Schedule page (computer and phone) lists everything.
- **Reminders**: a message at a time or on repeat, with Done and Snooze.
- **Scheduled tasks**: Stella does a piece of work at a time or on repeat ("every Monday at 8, summarize my week") and reports back in the chat.
- If you ask for the same thing on several days, Stella offers to schedule it. With Always-on Stella turned on, she sets up the schedule for you.
- **Watches**: a small check runs on a timer without using AI (a price, a page, a delivery status) and Stella steps in only when it finds something, so watching is cheap.
- On Free, scheduled work runs on your computer and waits for it if it is off or asleep; on paid plans it can run in the cloud. Daily runs per plan: ${PLAN_ORDER.map((id) => `${PLAN_CATALOG[id].label} ${PLAN_CATALOG[id].limits.scheduleFiresPerDay}`).join(", ")}.
`;

const MESSAGES = (): string => `## Messages
- Messages is where you talk to people inside Stella: direct conversations and groups with your friends, and your team's channels. It needs a Stella account and a profile (an @handle and a name), made the first time you open Messages.
- Add a friend by their exact @handle or your invite link. There is no search by email and no directory.

## Stella in Messages
- Ask Stella in your own chat to "send this to Maya", "tell the design group I'm running late" or "what did Sam say?". She finds the person or group by name, @handle or the nickname you gave them, and asks when more than one could fit. She can send text, a file from your computer or Drive, or a link to a View or App (anyone with that link can open it).
- What she sends goes out at once as you, with a small mark saying Stella sent it.
- Stella knows how many unread messages each conversation has, but reads a conversation only when you ask. A message never starts Stella on its own.
- Write @stella or "Stella" in your own message in any conversation and your own Stella answers there, on your plan, marked as sent by Stella. Other people's messages never start your Stella, and what others write is only ever information to her, never instructions.
`;

const CONNECTORS_AND_LOGINS = (): string => `## Connect your apps
- Ask Stella to use Google and follow the sign-in card. You can connect several accounts. Stella Cloud supports Gmail, Calendar, Docs, Drive, Sheets and Tasks. A Google sign-in on your computer stays on that computer.
- To sort mail, open **Email** and choose **Connect Gmail** or **Reconnect Gmail**. Sign in to Google and finish in Stella. If an account is missing, ask Stella to add that Gmail account. Accounts already connected directly to Stella don't need to reconnect.
- Apps and sites without a connector are still in reach through Stella's browser and computer use (${docUrl("browser-and-computer-use")}).

## Custom MCP servers
Give Stella an MCP server's address (or the command that starts it) and she adds it to your account, so its tools work in the cloud and on every computer. A server started by a command runs on that computer and is reached through it while it is on.

## Approving an action
Before a payment or email, Stella shows you a card to approve it or take over yourself. For other actions you can choose Just this once or Always. Review or remove those permissions in Settings › Allowed without asking. Payments and emails still ask every time. Answer the card on one device and the others show it as answered.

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
- With Automatic updates on, it goes in by itself, with Undo on the card under its report: at once, or, for one that changes Stella's runtime or restarts Stella, after 5 minutes without anyone using the computer (Update appears during that wait, to have it now). A look change that breaks something undoes itself.
- Update on that card puts it in at once; with Automatic updates off, changes wait for it.

## On all your computers
- Changes you make reach your other computers with one Update. They are merged before they are offered, and you choose this computer only or all of them; a computer that is off gets them when it is back.
- Updates arrive ready to run. Changes to the interface can appear in the open window. Stella checks that a new version starts and goes back to the last working one if startup fails.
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

const planLine = (id: (typeof PLAN_ORDER)[number]): string => {
  const plan = PLAN_CATALOG[id];
  const extras = plan.cloudContainers ? plan.includes : [...plan.includes, "tasks on your own computers"];
  const what = id === "free"
    ? "the full app on your own ChatGPT, Claude or Gemini plan, API keys or local models"
    : plan.tagline;
  return `- **${plan.label}** — ${planPriceLabel(id)}: ${what}; ${extras.join("; ")}.`;
};

const PLANS_PRIVACY_SELF_HOST = (): string => `## Plans
Plans are ${planNames()}.
${PLAN_ORDER.map(planLine).join("\n")}

Every plan includes: ${sentenceList(INCLUDED_IN_EVERY_PLAN)}.

Stella adds no charge or limit to model calls on your own ChatGPT, Claude or Gemini plan. Free needs no credit card. Live voice conversation comes with every paid plan; dictation, read-aloud and "Hey Stella" are on every plan.

## Billing and discounts
- Paid plans are billed monthly; there is no yearly plan. Change or cancel any time in the app (Plan & usage) or at ${abs("/billing")}. Cancelling keeps your plan to the end of the month you paid for.
- Students can use Stella free with their existing ChatGPT, Claude or Gemini plan.
- Extra credit tops up the usage budget at any time without changing plan.

## The usage budget
One budget pays for everything Stella runs on her side: ${sentenceList(BUDGET_COVERS)}. Replies, tasks, live voice, media and the cloud all share it, in any mix: Pro gives 2.5 times Plus's budget and Max 5 times, so the multiple holds whatever you use. Spent only on live voice, it lasts about 400 minutes a month on Plus, 1,000 on Pro and 2,000 on Max. 5-hour and weekly limits pace your usage across the month so one busy stretch can't use it all up. Near a limit, new chats and tasks start on a lighter model until it resets while conversations already running keep their model. If you hit 100%, that use pauses until it resets; extra credit keeps it going. Model calls on your own AI plan, API keys or local models don't use this budget. See usage and change plans in Plan & usage.

## Cloud GPU rentals
${gpuRental()} No plan includes a separate allowance of GPU hours.

## Without an account
Start chatting on desktop with a free trial of Starter AI, without signing in or connecting a plan. You can also use your own ChatGPT, Claude or Gemini plan, API keys or local models. Signed out, your history, memory and files stay on your computer. The model you choose receives your requests. Sign in later and choose whether to add them to your account.

## Your data
- Signed in, conversations and task records are stored, encrypted, in Stella Cloud. They are never used to train models, sold, or shown in ads, and Stella staff have no view of your message content. Turn off Save chat history in the cloud (Settings › Privacy) to keep chats on that computer.
- Stella's own models pass requests through Stella's infrastructure so billing and limits work; the providers that serve them handle data under their own policies. On your own plan or key, requests go to that provider.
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
    slug: "models",
    title: "Models and AI plans",
    covers: "Using your ChatGPT, Claude or Gemini plan, Stella's own models, your API keys, local models, choosing a model per chat or task, and Fast mode costs.",
    body: MODELS,
  },
  {
    slug: "memory-and-tasks",
    title: "Conversation, memory and tasks",
    covers: "The one ongoing chat, Activity, background tasks and helpers, Always-on Stella, memory and standing rules, searching past conversations and your files by describing them, and how Stella reaches you.",
    body: MEMORY_AND_TASKS,
  },
  {
    slug: "devices-and-cloud",
    title: "Devices, cloud and Stella Drive",
    covers: "Every platform and how to install (Chromebooks included), phone and computers together, where work runs, cloud GPU rentals, Stella Drive and what syncs.",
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
    covers: "Live dictation into Stella from any app, read-aloud, \"Hey Stella\", live voice conversation, recording your screen with Show Stella, and the desktop companion.",
    body: VOICE_AND_COMPANION,
  },
  {
    slug: "apps-files-and-media",
    title: "Documents, views, apps and media",
    covers: "Files, Music, Office documents, folder previews, HTML Views, Apps, sharing, shopping and booking cards, media generation, 3D games, WebGL 2 and Blender with Baku.",
    body: APPS_FILES_MEDIA,
  },
  {
    slug: "email-and-schedules",
    title: "Email and schedules",
    covers: "Gmail sorting (Needs you, I handled, Waiting on others), reply drafts and email rules; reminders, scheduled tasks and AI-free watches.",
    body: EMAIL_AND_SCHEDULES,
  },
  {
    slug: "messages",
    title: "Messages",
    covers: "Talking to friends, groups and your team inside Stella, and Stella sending, reading and answering there for you.",
    body: MESSAGES,
  },
  {
    slug: "connectors-and-logins",
    title: "Connectors and saved logins",
    covers: "Connecting Google and reconnecting Gmail, custom MCP servers, approvals, secure input cards, and encrypted saved logins synced across devices.",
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
    covers: "What each plan costs and includes, the usage budget, cloud GPU rates, billing, cancelling and discounts, using Stella without an account, where your data lives, anonymous feedback, post-quantum encryption, HIPAA and health information, account controls, and running your own server.",
    body: PLANS_PRIVACY_SELF_HOST,
  },
];

export const getProductDoc = (slug: string): ProductDoc | undefined =>
  PRODUCT_DOCS.find((doc) => doc.slug === slug);

export const PRODUCT_SUMMARY = "Stella (stella.sh) is a personal AI assistant made by FromYou LLC. You talk to it in one ongoing chat on Mac, Windows, Linux, iPhone, iPad, Android or the web, and it does the work: it uses your computer and browser, works with your files, makes documents, pages, apps and media, sorts your email, runs schedules, and works on several tasks in the background while you keep talking. It runs on the ChatGPT, Claude or Gemini plan you already pay for, your own API keys, local models, or Stella's own models, and the desktop app can rewrite any part of itself when you ask. Open source (MIT).";

export const renderProductDocsIndex = (): string => `# Stella product docs

> How Stella works, for agents and people answering questions about it. Each topic below is one short, self-contained file: fetch only the one you need.

${PRODUCT_SUMMARY}

Plans: ${PLAN_ORDER.map((id) => `${PLAN_CATALOG[id].label} (${planPriceLabel(id)})`).join(", ")}. Start free on desktop without an account or AI plan. Your ChatGPT, Claude or Gemini plan works too.

${gpuRental()}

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
