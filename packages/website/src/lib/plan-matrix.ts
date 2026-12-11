/**
 * One paid AI plan (ChatGPT, Claude or Gemini) in four assistants: what each needs to sign in, what
 * it can operate, where it runs and whose usage it spends. Every cell comes from the products' own
 * docs, linked in `sources`; re-check them and move `checked` whenever a cell changes.
 * Rendered on the comparison pages that set `planMatrix` (answers.ts) and in their markdown.
 */
export type MatrixApp = "stella" | "cowork" | "openclaw" | "hermes";

export const MATRIX_APPS: { id: MatrixApp; name: string }[] = [
  { id: "stella", name: "Stella" },
  { id: "cowork", name: "Claude Cowork" },
  { id: "openclaw", name: "OpenClaw" },
  { id: "hermes", name: "Hermes Agent" },
];

export type MatrixRow = { label: string; cells: Record<MatrixApp, string> };

export const PLAN_MATRIX_CHECKED = "3 December 2026";
export const PLAN_MATRIX_CHECKED_ISO = "2026-12-03";

export const PLAN_MATRIX: MatrixRow[] = [
  {
    label: "A ChatGPT plan",
    cells: {
      stella: "Yes. Sign in with ChatGPT; the allowance your ChatGPT account shows is what Stella uses.",
      cowork: "No. Claude only.",
      openclaw: "Yes, with ChatGPT (Codex) sign-in.",
      hermes: "Yes, with ChatGPT (Codex) sign-in.",
    },
  },
  {
    label: "A Claude plan",
    cells: {
      stella: "Any plan that includes Claude Code (Pro, Max, Ultra, or a Team or Enterprise seat). Stella installs Claude Code, Anthropic’s own tool, and you sign in to Claude.",
      cowork: "Any paid plan. Computer use in Cowork needs Pro, Max or Ultra; Team and Enterprise have a beta outside Cowork tasks once an owner turns it on.",
      openclaw: "Reuses the Claude Code sign-in on the Gateway’s computer, or a setup token. OpenClaw recommends an API key for production.",
      hermes: "Max only, and only with extra usage bought. Pro can’t sign in.",
    },
  },
  {
    label: "A Gemini plan",
    cells: {
      stella: "Yes. Sign in with a personal Google account; Google AI Pro and Ultra give the most use.",
      cowork: "No. Claude only.",
      openclaw: "No. A Gemini API key or Vertex AI.",
      hermes: "No. A Gemini API key or Vertex AI.",
    },
  },
  {
    label: "Uses your apps",
    cells: {
      stella: "Yes, natively on macOS, Windows and Linux (Hyprland desktops such as Omarchy). Plus its own browser or your Chrome.",
      cowork: "Yes on macOS and Windows, through the desktop app. The Linux app is in beta without computer use.",
      openclaw: "On a Mac. On Windows and Linux through an optional, experimental plug-in.",
      hermes: "Yes, clicks and types in desktop apps on macOS, Windows and Linux (Linux needs accessibility on; Wayland through XWayland). Plus terminal and browser tools.",
    },
  },
  {
    label: "Where it runs",
    cells: {
      stella: "On your computer. Paid Stella plans can also run tasks in Stella’s cloud.",
      cowork: "On Pro, Max and Ultra, new tasks run in Anthropic’s cloud (since 6 October 2026). Local folders, browser use and computer use go through the desktop app.",
      openclaw: "Your own Gateway: a Mac, a Windows PC, a Linux machine or a server you run.",
      hermes: "Self-hosted on your machine, a VPS or a serverless host, or in Hermes Cloud, Nous’s hosted service (one agent included on paid plans from $20 a month).",
    },
  },
  {
    label: "What must stay on",
    cells: {
      stella: "The computer doing the task. Gemini runs on the computer you signed in on; ChatGPT and Claude also work in Stella’s cloud.",
      cowork: "Nothing for cloud tasks. The desktop app must be open for local files, browser use and computer use.",
      openclaw: "The Gateway’s machine, all the time.",
      hermes: "Self-hosted: the machine you installed it on. Hermes Cloud: nothing of yours.",
    },
  },
  {
    label: "Whose usage it spends",
    cells: {
      stella: "Your plan’s own limits. Stella adds no charge and no limit on top.",
      cowork: "Your Claude plan.",
      openclaw: "Your plan through sign-in; API billing with a key.",
      hermes: "Self-hosted: ChatGPT not documented, Claude Max extra-usage credits, Gemini your API key. Hermes Cloud: your Nous plan and credits.",
    },
  },
];

export const PLAN_MATRIX_SOURCES: { label: string; href: string }[] = [
  { label: "OpenAI: Using your ChatGPT plan in other apps", href: "https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites" },
  { label: "Claude: Computer use in Cowork", href: "https://support.claude.com/en/articles/14128542-let-claude-use-your-computer-in-cowork" },
  { label: "Claude: Cowork on web, desktop and mobile", href: "https://support.claude.com/en/articles/15520349-use-claude-cowork-on-web-desktop-and-mobile" },
  { label: "OpenClaw: Subscription sign-in", href: "https://docs.openclaw.ai/concepts/oauth" },
  { label: "OpenClaw: Google", href: "https://docs.openclaw.ai/providers/google" },
  { label: "OpenClaw: Computer use", href: "https://docs.openclaw.ai/nodes/computer-use" },
  { label: "Claude Code: Setup", href: "https://code.claude.com/docs/en/setup" },
  { label: "OpenClaw: Windows", href: "https://docs.openclaw.ai/platforms/windows" },
  { label: "Hermes Agent docs", href: "https://hermes-agent.nousresearch.com/docs/" },
  { label: "Hermes Agent: Computer use", href: "https://hermes-agent.nousresearch.com/docs/user-guide/features/computer-use" },
  { label: "Hermes Cloud", href: "https://hermes-agent.nousresearch.com/ai-agent-hosting" },
  { label: "Hermes Agent: Providers", href: "https://hermes-agent.nousresearch.com/docs/integrations/providers" },
  { label: "Stella: Models", href: "https://stella.sh/docs/models" },
  { label: "Stella: Devices and cloud", href: "https://stella.sh/docs/devices-and-cloud" },
  { label: "Stella: Browser and computer use", href: "https://stella.sh/docs/browser-and-computer-use" },
];

/** The matrix as markdown, for /ai/<slug>.md and llms text. */
export function planMatrixMarkdown(): string {
  const head = `| | ${MATRIX_APPS.map((a) => a.name).join(" | ")} |`;
  const rule = `|---|${MATRIX_APPS.map(() => "---").join("|")}|`;
  const rows = PLAN_MATRIX.map((row) => `| ${row.label} | ${MATRIX_APPS.map((a) => row.cells[a.id]).join(" | ")} |`);
  const sources = PLAN_MATRIX_SOURCES.map((s) => `[${s.label}](${s.href})`).join(", ");
  return [
    "## One paid AI plan, four assistants",
    "",
    head,
    rule,
    ...rows,
    "",
    `Checked on ${PLAN_MATRIX_CHECKED} against each product’s own docs. Sources: ${sources}.`,
  ].join("\n");
}
