import { useEffect, useState, type ReactNode } from "react";
import { ThemeBackdrop, ThemeScope, fontSize, look, radius, radiusUnset, useTokens } from "../theme";
import {
  ConfirmDialog,
  Avatar,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogCloseButton,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  EmptyState,
  Icon,
  IconButton,
  Icons,
  Keybind,
  ManualCopyField,
  Markdown,
  MenuCheckboxItem,
  MenuItem,
  MenuLabel,
  MenuRadioItem,
  MenuSeparator,
  Notice,
  Popover,
  PopoverHeader,
  Segmented,
  Select,
  TimeInput,
  StellaMark,
  Switch,
  TextField,
  ToastRegion,
  WorkingDots,
  showToast,
  type ButtonSize,
  type ButtonVariant,
  type IconButtonSize,
  type IconButtonVariant,
  type IconData,
} from "../kit";
import { I18nProvider } from "../i18n";
import { GALLERY_MARKDOWN, GALLERY_MOTIFS, GALLERY_PAGES, GALLERY_THEMES, TYPE_FAMILIES, TYPE_SAMPLE, type GalleryPage } from "./spec";

const NOOP = () => {};
const BUTTON_VARIANTS: ButtonVariant[] = ["primary", "secondary", "ghost", "danger", "destructive"];
const BUTTON_SIZES: ButtonSize[] = ["sm", "md", "lg"];
const ICON_VARIANTS: IconButtonVariant[] = ["ghost", "subtle", "glass", "primary"];
const ICON_SIZES: IconButtonSize[] = ["sm", "md", "lg", "xl"];

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  const t = useTokens();
  return (
    <col gap={12} w="full">
      <row gap={8} align="end">
        <text {...look(fontSize.base, 600)} color={t.c.textStrong}>
          {title}
        </text>
        {note ? (
          <text {...look(fontSize.sm, 400)} color={t.c.textWeaker}>
            {note}
          </text>
        ) : null}
      </row>
      {children}
    </col>
  );
}

function Row({ children, gap = 12, label }: { children: ReactNode; gap?: number; label?: string }) {
  const t = useTokens();
  return (
    <row gap={gap} align="center" wrap>
      {label ? (
        <text {...look(fontSize.sm, 500)} color={t.c.textWeak} w={96} shrink={false}>
          {label}
        </text>
      ) : null}
      {children}
    </row>
  );
}

function ButtonsPage() {
  const [busy, setBusy] = useState(false);
  return (
    <col gap={28} w="full">
      {BUTTON_VARIANTS.map((v) => (
        <Section key={v} title={`Button · ${v}`} note={v === "danger" ? "secondary at rest, red on hover" : v === "destructive" ? "only the confirm button of a confirmation dialog; disabled is grey in light mode" : v === "primary" ? "at most one per surface; disabled is grey in light mode" : undefined}>
          <Row>
            {BUTTON_SIZES.map((s) => (
              <Button key={s} id={`b-${v}-${s}`} variant={v} size={s}>
                {s === "sm" ? "Small" : s === "md" ? "Medium" : "Large"}
              </Button>
            ))}
            <Button id={`b-${v}-i`} variant={v} icon={Icons.stella.Plus}>
              With icon
            </Button>
            <Button id={`b-${v}-ir`} variant={v} iconRight={Icons.stella.ChevronDown}>
              Trailing icon
            </Button>
            <Button id={`b-${v}-d`} variant={v} disabled>
              Disabled
            </Button>
            <Button id={`b-${v}-b`} variant={v} busy icon={Icons.stella.Download}>
              Busy
            </Button>
            <Button id={`b-${v}-mark`} variant={v} leading={<StellaMark size={16} />}>
              Stella
            </Button>
          </Row>
        </Section>
      ))}
      <Section title="Sizes" note="sm 28 / 13, md 32 / 13, lg 36 / 14; a Stella mark on a filled pill draws in its ink">
        <Row>
          <Button id="b-size-sm" size="sm" icon={Icons.stella.Plus}>Small</Button>
          <Button id="b-size-md" icon={Icons.stella.Plus}>Medium</Button>
          <Button id="b-size-lg" size="lg" icon={Icons.stella.Plus}>Large</Button>
          <Button id="b-mark-primary" variant="primary" leading={<StellaMark size={16} />}>Stella</Button>
          <Button id="b-mark-secondary" leading={<StellaMark size={16} />}>Stella</Button>
        </Row>
      </Section>
      <Section title="Busy holds the width" note="press to toggle">
        <Row>
          <Button id="b-busy-toggle" variant="primary" busy={busy} onPress={() => setBusy(true)}>
            Save changes
          </Button>
          <Button id="b-busy-reset" variant="ghost" size="sm" onPress={() => setBusy(false)}>
            Reset
          </Button>
        </Row>
      </Section>
      <Section title="Row actions" note="secondary sm on the right; destructive quiet until hover or in the ⋯ menu">
        <RowActions />
      </Section>
    </col>
  );
}

function SettingsRow({ title, body, children }: { title: string; body?: string; children: ReactNode }) {
  const t = useTokens();
  return (
    <row w="full" gap={16} align="center" py={12}>
      <col grow={1} shrink minW={0} gap={2}>
        <text {...look(fontSize.lg, 600)} color={t.c.textStrong}>
          {title}
        </text>
        {body ? (
          <text {...look(fontSize.base, 400)} color={t.c.textWeak}>
            {body}
          </text>
        ) : null}
      </col>
      <row gap={6} align="center" shrink={false}>
        {children}
      </row>
    </row>
  );
}

function RowActions() {
  const [menu, setMenu] = useState(false);
  const t = useTokens();
  return (
    <col w="full" maxW={640} gap={0}>
      <SettingsRow title="AI plans" body="Claude, ChatGPT and Gemini">
        <Button id="ra-manage" size="sm">Manage</Button>
      </SettingsRow>
      <box h={1} fill={t.c.borderWeak} />
      <SettingsRow title="Delete data">
        <Button id="ra-delete" size="sm" variant="danger">Delete</Button>
      </SettingsRow>
      <box h={1} fill={t.c.borderWeak} />
      <SettingsRow title="claude@test.stella.local" body="On this computer">
        <Button id="ra-use" size="sm">Use</Button>
        <DropdownMenu
          id="ra-menu"
          open={menu}
          onOpenChange={setMenu}
          align="end"
          trigger={(tr) => <IconButton id={tr.id} icon={Icons.stella.MoreHorizontal} label="More" size="sm" active={tr.open} onPress={tr.toggle} />}
        >
          <MenuItem icon={Icons.stella.RefreshCw}>Sign in again</MenuItem>
          <MenuSeparator />
          <MenuItem icon={Icons.stella.LogOut} destructive>Sign out</MenuItem>
        </DropdownMenu>
      </SettingsRow>
    </col>
  );
}

function IconButtonsPage() {
  const t = useTokens();
  const [on, setOn] = useState(false);
  return (
    <col gap={28} w="full">
      {ICON_VARIANTS.map((v) => (
        <Section key={v} title={`IconButton · ${v}`} note={v === "glass" ? "chrome over content" : v === "primary" ? "send and play only; disabled is grey in light mode" : v === "subtle" ? "a resting faint fill" : "bare until hover (default); sm and md 28, lg 32, xl 44"}>
          <box radius={radius.xl} pad={v === "glass" ? 16 : 0} gradient={v === "glass" ? { angle: 120, stops: [[0, t.c.chart1], [0.5, t.c.chart4], [1, t.c.chart2]] } : undefined}>
            <Row gap={10}>
              {ICON_SIZES.map((s) => (
                <IconButton key={s} id={`ib-${v}-${s}`} variant={v} size={s} icon={v === "primary" ? (s === "xl" ? Icons.stella.Play : Icons.stella.ArrowUp) : Icons.stella.Settings} label={`${v} ${s}`} />
              ))}
              <IconButton id={`ib-${v}-active`} variant={v} icon={Icons.stella.Bell} label="Active" active />
              <IconButton id={`ib-${v}-disabled`} variant={v} icon={Icons.stella.Trash2} label="Disabled" disabled />
              <IconButton id={`ib-${v}-busy`} variant={v} icon={Icons.stella.RefreshCw} label="Busy" busy />
            </Row>
          </box>
        </Section>
      ))}
      <Section title="Toggle" note="active holds the hover fill">
        <Row gap={10}>
          <IconButton id="ib-toggle" icon={Icons.stella.Mic} label={on ? "Stop listening" : "Listen"} active={on} onPress={() => setOn(!on)} />
          <IconButton id="ib-media" variant="primary" size="xl" diameter={56} icon={Icons.stella.Play} label="Play" />
        </Row>
      </Section>
    </col>
  );
}

function SegmentedPage() {
  const [motion, setMotion] = useState("system");
  const [shelf, setShelf] = useState("apps");
  const [mode, setMode] = useState("assistant");
  const [theme, setTheme] = useState("light");
  return (
    <col gap={28} w="full">
      <Section title="Segmented · sm" note="24 tall, 12/600">
        <Segmented id="seg-sm" size="sm" label="Reduce motion" value={motion} onValueChange={setMotion} items={[{ value: "system", label: "System" }, { value: "on", label: "On" }, { value: "off", label: "Off" }]} />
      </Section>
      <Section title="Segmented · md" note="28 tall, 13/600">
        <Row>
          <Segmented id="seg-md" label="Shelf" value={shelf} onValueChange={setShelf} items={[{ value: "apps", label: "Apps" }, { value: "views", label: "Views" }]} />
          <Segmented id="seg-icons" label="Theme" value={theme} onValueChange={setTheme} items={[{ value: "light", label: "Light", icon: Icons.stella.Sun }, { value: "dark", label: "Dark", icon: Icons.stella.Moon }, { value: "system", label: "System", icon: Icons.stella.Monitor }]} />
        </Row>
      </Section>
      <Section title="Segmented · full width" note="segments share the width">
        <col w={360}>
          <Segmented id="seg-full" w="full" label="Models" value={mode} onValueChange={setMode} items={[{ value: "assistant", label: "Assistant" }, { value: "image", label: "Image" }]} />
        </col>
      </Section>
      <Section title="Disabled" note="the track stays; the segments fade">
        <Row>
          <Segmented id="seg-dis" disabled value="a" items={[{ value: "a", label: "One" }, { value: "b", label: "Two" }]} />
          <Segmented id="seg-dis-item" value="a" onValueChange={NOOP} items={[{ value: "a", label: "One" }, { value: "b", label: "Two", disabled: true }, { value: "c", label: "Three" }]} />
        </Row>
      </Section>
    </col>
  );
}

function FieldsPage() {
  const [sel, setSel] = useState("opus");
  const [small, setSmall] = useState("en");
  const [bare, setBare] = useState("Lisbon weekend");
  const [time, setTime] = useState("09:30");
  const t = useTokens();
  const models = [{ value: "opus", label: "Claude Opus 5.5" }, { value: "gpt", label: "GPT 6.1" }, { value: "gemini", label: "Gemini 4" }];
  return (
    <col gap={28} w="full">
      <Section title="TextField · boxed" note="32 tall, 10 corner, 13 text; focused: accent edge and a soft halo; error: red-tinted edge and red text">
        <row gap={20} w="full" align="start" wrap>
          <col w={280}>
            <TextField id="tf-1" label="Name (focused)" placeholder="Your name" autoFocus />
          </col>
          <col w={280}>
            <TextField id="tf-2" label="Email" value="you@stella.sh" description="We'll send a sign-in link." />
          </col>
          <col w={280}>
            <TextField id="tf-3" label="Code" value="12" error="Enter the 6-digit code." />
          </col>
          <col w={280}>
            <TextField id="tf-4" label="Disabled" value="Can't change this" disabled />
          </col>
        </row>
      </Section>
      <Section title="TextField · search" note="leading search icon, same height">
        <col w={320}>
          <TextField id="tf-search" icon={Icons.stella.Search} placeholder="Search settings" hideLabel label="Search settings" />
        </col>
      </Section>
      <Section title="TextField · multiline">
        <col w={420}>
          <TextField id="tf-multi" multiline label="Feedback" placeholder="What should Stella do better?" />
        </col>
      </Section>
      <Section title="TimeInput" note="the boxed field's look; arrows, digits or the clock's columns">
        <Row gap={20}>
          <TimeInput id="ti-1" label="Time" value={time} onValueChange={setTime} />
          <TimeInput id="ti-2" label="Time" value="18:05" onValueChange={() => {}} disabled />
        </Row>
      </Section>
      <Section title="TextField · bare" note="only for editing in place inside a component">
        <row w={360} h={36} px={12} align="center" radius={radius.md} fill={t.c.surfaceInset}>
          <TextField id="tf-bare" variant="bare" value={bare} onValueChange={setBare} label="Rename" />
        </row>
      </Section>
      <Section title="Select" note="boxed like TextField (10 corner); md 32, sm 28; open: accent edge and halo">
        <Row gap={20}>
          <col w={260}>
            <Select id="sel" label="Model" value={sel} onValueChange={setSel} options={models} />
          </col>
          <col w={260}>
            <Select id="sel-ph" label="Placeholder" value={"" as string} placeholder="Choose a model" options={models} />
          </col>
          <Select id="sel-sm" size="sm" w="fit" minW={120} label="Language" hideLabel value={small} onValueChange={setSmall} options={[{ value: "en", label: "English" }, { value: "pt", label: "Português" }, { value: "ja", label: "日本語" }]} />
          <Select id="sel-dis" size="sm" w="fit" minW={120} label="Disabled" hideLabel value="en" options={[{ value: "en", label: "English" }]} disabled />
        </Row>
      </Section>
    </col>
  );
}

function TogglesPage() {
  const [a, setA] = useState(false);
  const [b, setB] = useState(true);
  const [c1, setC1] = useState(true);
  const [c2, setC2] = useState(false);
  return (
    <col gap={28} w="full">
      <Section title="Switch" note="40×24 pill track, round white knob">
        <Row gap={28}>
          <Switch id="sw-1" checked={a} onCheckedChange={setA} label="Off" />
          <Switch id="sw-2" checked={b} onCheckedChange={setB} label="On" />
          <Switch id="sw-3" checked={false} label="Disabled" disabled />
          <Switch id="sw-4" checked label="Disabled on" disabled />
        </Row>
      </Section>
      <Section title="Checkbox" note="16 square, 4 corner">
        <Row gap={28}>
          <Checkbox id="cb-1" checked={c1} onCheckedChange={setC1} label="Remember this answer" />
          <Checkbox id="cb-2" checked={c2} onCheckedChange={setC2} label="Also remove local files" />
          <Checkbox id="cb-3" checked={false} label="Disabled" disabled />
          <Checkbox id="cb-4" checked label="Disabled on" disabled />
          <Checkbox id="cb-5" checked={c1} onCheckedChange={setC1} label="No visible label" hideLabel />
        </Row>
      </Section>
    </col>
  );
}

function NoticePage() {
  const t = useTokens();
  return (
    <col gap={28} w="full">
      <Section title="Notice" note="icon, one line, up to two sm buttons, optional ×; no box, rail or tint">
        <col w="full" maxW={640} gap={14}>
          <Notice id="n-1" icon={Icons.stella.CircleQuestionMark}>Stella is using its own models until you connect a plan.</Notice>
          <Notice id="n-2" icon={Icons.stella.Sparkles} actions={[{ label: "Connect", onPress: NOOP, variant: "primary" }]} onDismiss={NOOP}>
            Connect Claude to use your own plan.
          </Notice>
          <Notice id="n-3" icon={Icons.stella.AlertCircle} iconColor={t.c.destructive} actions={[{ label: "Sign in", onPress: NOOP }, { label: "Not now", onPress: NOOP, variant: "ghost" }]}>
            Claude needs you to sign in again on this computer.
          </Notice>
          <Notice id="n-4" size="sm" icon={Icons.stella.Monitor} actions={[{ label: "Link", onPress: NOOP }]}>
            omarchy isn't linked to this account.
          </Notice>
          <Notice id="n-5" icon={Icons.stella.Clock} actions={[{ label: "Upgrade", onPress: NOOP, busy: true }]}>
            You've reached today's limit.
          </Notice>
        </col>
      </Section>
    </col>
  );
}

function OverlaysPage() {
  const [menu, setMenu] = useState(true);
  const [checked, setChecked] = useState(true);
  const [mode, setMode] = useState("dark");
  useEffect(() => {
    showToast({ title: "Update ready", description: "Stella 18.2 is ready to install.", duration: 0, action: { label: "Restart", onClick: NOOP }, secondaryAction: { label: "Later", onClick: NOOP } });
    showToast({ description: "Copied to clipboard", variant: "success", duration: 0 });
    showToast({ title: "Couldn't send", description: "Check your connection and try again.", variant: "error", duration: 0 });
  }, []);
  return (
    <row gap={48} w="full" align="start">
      <DropdownMenu
        id="menu"
        open={menu}
        onOpenChange={setMenu}
        trigger={(tr) => (
          <Button id={tr.id} iconRight={Icons.stella.ChevronDown} expanded={tr.open} onPress={tr.toggle}>
            Menu
          </Button>
        )}
      >
        <MenuLabel>Conversation</MenuLabel>
        <MenuItem icon={Icons.stella.Share}>Share</MenuItem>
        <MenuItem icon={Icons.stella.Link}>Copy link</MenuItem>
        <MenuItem icon={Icons.stella.ExternalLink} disabled>Open in browser</MenuItem>
        <MenuSeparator />
        <MenuCheckboxItem checked={checked} onCheckedChange={setChecked}>Show tools</MenuCheckboxItem>
        <MenuRadioItem checked={mode === "light"} onSelect={() => setMode("light")}>Light</MenuRadioItem>
        <MenuRadioItem checked={mode === "dark"} onSelect={() => setMode("dark")}>Dark</MenuRadioItem>
        <MenuSeparator />
        <MenuItem icon={Icons.stella.Trash2} destructive>Delete</MenuItem>
      </DropdownMenu>
      <ToastRegion />
    </row>
  );
}

function PopoverPage() {
  const [pop, setPop] = useState(true);
  const t = useTokens();
  return (
    <row gap={400} w="full" align="start">
      <Popover
        id="pop"
        open={pop}
        onOpenChange={setPop}
        align="start"
        width={320}
        trigger={(tr) => <IconButton id={tr.id} variant="glass" icon={Icons.stella.Bell} label="Notifications" active={tr.open} onPress={tr.toggle} />}
      >
        <col gap={10}>
          <PopoverHeader id="pop-header" title="Notifications" trailing={<Button id="pop-clear" variant="ghost" size="sm">Clear all</Button>} />
          <Notice id="pop-n1" icon={Icons.stella.Check}>Your Lisbon plan is ready.</Notice>
          <Notice id="pop-n2" icon={Icons.stella.Clock}>Dentist moved to Thursday 10:00.</Notice>
        </col>
      </Popover>
      <col w={320} gap={10} pad={13} radius={18} fill={t.c.surfaceRaised} shadows={t.shadow.md}>
        <PopoverHeader title="Schedule" trailing={<IconButton icon={Icons.stella.Plus} label="New schedule" size="sm" />} />
        <text {...look(fontSize.base, 400, { lh: 1.45 })} color={t.c.textWeak}>
          A header with one trailing IconButton (ghost sm).
        </text>
      </col>
    </row>
  );
}

function DialogPage() {
  const [open, setOpen] = useState(process.env.STELLA_RUNE_GALLERY_CONFIRM !== "1");
  const [confirm, setConfirm] = useState(process.env.STELLA_RUNE_GALLERY_CONFIRM === "1");
  const t = useTokens();
  return (
    <col gap={16} w="full" align="start">
      <row gap={8}>
        <Button id="open-dialog" variant="danger" onPress={() => setOpen(true)}>Delete account…</Button>
        <Button id="open-confirm" variant="danger" size="sm" onPress={() => setConfirm(true)}>Sign out</Button>
      </row>
      <ConfirmDialog id="confirm" open={confirm} onOpenChange={setConfirm} title="Sign out of this session?" body="That device will need to sign in again." confirmLabel="Sign out" onConfirm={() => undefined} />
      <Dialog id="dlg" open={open} onOpenChange={setOpen} label="Delete account">
        <DialogHeader>
          <DialogTitle>Delete your account?</DialogTitle>
          <DialogCloseButton id="dlg-close" onPress={() => setOpen(false)} />
        </DialogHeader>
        <DialogDescription>Your chats, files and schedules are erased from Stella's cloud. This can't be undone.</DialogDescription>
        <DialogBody>
          <col px={24} pb={20} gap={14}>
            <TextField id="dlg-tf" label="Type DELETE to confirm" placeholder="DELETE" />
            <Checkbox id="dlg-cb" checked label="Also remove files on this computer" />
            <text {...look(fontSize.sm, 400, { lh: 1.5 })} color={t.c.textWeak}>Signing out stops background agents on this computer.</text>
          </col>
        </DialogBody>
        <row w="full" justify="end" gap={8} px={24} pb={20}>
          <Button id="dlg-cancel" size="lg" onPress={() => setOpen(false)}>Cancel</Button>
          <Button id="dlg-ok" variant="destructive" size="lg" onPress={() => setOpen(false)}>Delete account</Button>
        </row>
      </Dialog>
    </col>
  );
}

function ConfirmPage() {
  const [open, setOpen] = useState(true);
  return (
    <col gap={16} w="full" align="start">
      <Button id="open-confirm" variant="danger" size="sm" onPress={() => setOpen(true)}>Delete</Button>
      <ConfirmDialog id="confirm" open={open} onOpenChange={setOpen} title="Delete “Morning briefing”?" body="It stops running and can't be undone." confirmLabel="Delete" onConfirm={() => new Promise((done) => setTimeout(done, 600))} />
    </col>
  );
}

function MiscPage() {
  return (
    <col gap={28} w="full">
      <Section title="Keybind · Avatar · WorkingDots · StellaMark">
        <Row gap={24}>
          <Keybind keys={["⌘", "K"]} />
          <Keybind keys={["Ctrl", "Shift", "P"]} />
          <Avatar fallback="Stella" size="small" />
          <Avatar fallback="Stella" />
          <Avatar fallback="omarchy" size="large" />
          <WorkingDots />
          <StellaMark size={16} />
          <StellaMark size={32} />
          <StellaMark size={58} />
        </Row>
      </Section>
      <Section title="ManualCopyField">
        <ManualCopyField id="mcf" value="https://stella.sh/c/9f2a1e" label="Copy link" />
      </Section>
    </col>
  );
}

function IconGrid({ group, icons }: { group: string; icons: Record<string, IconData> }) {
  const t = useTokens();
  return (
    <Section title={`${group} (${Object.keys(icons).length})`}>
      <row gap={6} wrap w="full">
        {Object.entries(icons).map(([name, icon]) => (
          <col key={name} w={64} h={56} gap={4} align="center" justify="center" radius={radius.md} hover={t.c.ghostHover} title={name}>
            <Icon icon={icon} size={20} color={t.c.textBase} />
            <text size={fontSize["2xs"]} lineHeight={13.5} color={t.c.textWeaker} truncate maxW={60}>{name}</text>
          </col>
        ))}
      </row>
    </Section>
  );
}

function IconsPage() {
  return (
    <col gap={20} w="full">
      <IconGrid group="icons.tsx" icons={Icons.stella} />
      <IconGrid group="nav · window · marks" icons={{ ...Icons.nav, ...Icons.window, ...Icons.mark }} />
      <IconGrid group="workspace display" icons={Icons.display} />
      <IconGrid group="brands" icons={Icons.brand} />
    </col>
  );
}

function MarkdownPage() {
  const t = useTokens();
  return (
    <row w="full" justify="start">
      <col maxW="85%" px={14} py={8} radius={radiusUnset} fill={t.c.chatAssistantBubbleFillTop} gradient={t.gradient.assistantBubble}>
        <Markdown id="md" text={GALLERY_MARKDOWN} />
      </col>
    </row>
  );
}

function EmptyPage() {
  return (
    <col gap={8} w="full">
      <row gap={24} w="full" h={380}>
        <EmptyState id="es-1" motif="files" live={false} title="No files yet" body="Files Stella makes or you drop here show up here." action={{ label: "Add files", onClick: NOOP, icon: Icons.stella.Plus }} secondaryAction={{ label: "Open folder", onClick: NOOP }} />
        <EmptyState id="es-2" motif="search" live={false} size="compact" title="Nothing matches" detail="“quarterly report”" body="Try another word." action={{ label: "Clear search", onClick: NOOP }} />
      </row>
      <row gap={0} w="full" wrap>
        {GALLERY_MOTIFS.map((m) => (
          <col key={m} w={150} h={200}>
            <EmptyState id={`es-${m}`} motif={m} live={false} size="compact" title={m} />
          </col>
        ))}
      </row>
    </col>
  );
}

function TypePage() {
  const t = useTokens();
  return (
    <col gap={20} w="full">
      {TYPE_FAMILIES.map((f) => (
        <Section key={f.family} title={f.family}>
          {f.sizes.map((size) =>
            f.weights.map((w) => (
              <text key={`${size}-${w}`} family={f.family} size={size} weight={w} lineHeight={Math.round(size * 1.4)} color={t.c.textStrong}>
                {`${size}/${w} ${TYPE_SAMPLE}`}
              </text>
            )),
          )}
        </Section>
      ))}
    </col>
  );
}

/** Every canonical control on one sheet, for a side-by-side look. */
function AllPage() {
  const [seg, setSeg] = useState("system");
  const [sel, setSel] = useState("en");
  const [sw, setSw] = useState(true);
  const [cb, setCb] = useState(true);
  return (
    <col gap={28} w="full">
      <Section title="Buttons">
        {BUTTON_VARIANTS.map((v) => (
          <Row key={v} label={v} gap={10}>
            {BUTTON_SIZES.map((s) => (
              <Button key={s} id={`all-b-${v}-${s}`} variant={v} size={s}>
                {v === "destructive" ? "Delete" : "Continue"}
              </Button>
            ))}
            <Button id={`all-b-${v}-d`} variant={v} disabled>Disabled</Button>
            {v === "primary" || v === "secondary" ? <Button id={`all-b-${v}-mark`} variant={v} leading={<StellaMark size={16} />}>Stella</Button> : null}
          </Row>
        ))}
      </Section>
      <Section title="Icon buttons">
        {ICON_VARIANTS.map((v) => (
          <Row key={v} label={v} gap={10}>
            {ICON_SIZES.map((s) => (
              <IconButton key={s} id={`all-ib-${v}-${s}`} variant={v} size={s} icon={v === "primary" ? Icons.stella.ArrowUp : Icons.stella.MoreHorizontal} label={`${v} ${s}`} />
            ))}
            <IconButton id={`all-ib-${v}-dis`} variant={v} size="lg" icon={v === "primary" ? Icons.stella.ArrowUp : Icons.stella.MoreHorizontal} label={`${v} disabled`} disabled />
          </Row>
        ))}
      </Section>
      <Section title="Pickers and fields">
        <Row gap={16}>
          <Segmented id="all-seg" size="sm" value={seg} onValueChange={setSeg} items={[{ value: "system", label: "System" }, { value: "on", label: "On" }, { value: "off", label: "Off" }]} />
          <Segmented id="all-seg-md" value="apps" onValueChange={NOOP} items={[{ value: "apps", label: "Apps" }, { value: "views", label: "Views" }]} />
          <Segmented id="all-seg-theme" size="sm" value="light" onValueChange={NOOP} items={[{ value: "light", label: "Light", icon: Icons.stella.Sun }, { value: "dark", label: "Dark", icon: Icons.stella.Moon }, { value: "system", label: "System", icon: Icons.stella.Monitor }]} />
          <Select id="all-sel" size="sm" w="fit" minW={120} label="Language" hideLabel value={sel} onValueChange={setSel} options={[{ value: "en", label: "English" }, { value: "pt", label: "Português" }]} />
          <col w={220}>
            <TextField id="all-tf" icon={Icons.stella.Search} placeholder="Search" label="Search" hideLabel />
          </col>
          <Switch id="all-sw" checked={sw} onCheckedChange={setSw} label="Switch" hideLabel />
          <Switch id="all-sw-off" checked={false} onCheckedChange={NOOP} label="Switch off" hideLabel />
          <Checkbox id="all-cb" checked={cb} onCheckedChange={setCb} label="Checkbox" />
        </Row>
      </Section>
      <Section title="Notice">
        <col maxW={560}>
          <Notice id="all-n" icon={Icons.stella.Sparkles} actions={[{ label: "Connect", onPress: NOOP }]} onDismiss={NOOP}>
            Connect Claude to use your own plan.
          </Notice>
        </col>
      </Section>
    </col>
  );
}

const PAGES: Record<GalleryPage, () => ReactNode> = {
  all: AllPage,
  buttons: ButtonsPage,
  "icon-buttons": IconButtonsPage,
  segmented: SegmentedPage,
  fields: FieldsPage,
  toggles: TogglesPage,
  notice: NoticePage,
  overlays: OverlaysPage,
  popover: PopoverPage,
  dialog: DialogPage,
  confirm: ConfirmPage,
  empty: EmptyPage,
  misc: MiscPage,
  type: TypePage,
  icons: IconsPage,
  markdown: MarkdownPage,
};

type ThemeKey = keyof typeof GALLERY_THEMES;

function Page({ page, themeKey, onPage, onTheme }: { page: GalleryPage; themeKey: ThemeKey; onPage: (p: GalleryPage) => void; onTheme: (k: ThemeKey) => void }) {
  const t = useTokens();
  const Body = PAGES[page];
  return (
    <col id="gallery" w="full" h="full">
      <ThemeBackdrop id="gallery-backdrop" />
      <col id="gallery-scroll" w="full" h="full" scrollY>
        <col w="full" pad={32} gap={24}>
          <row gap={12} align="center" wrap>
            <StellaMark size={20} />
            <text {...look(fontSize.xl, 600)} color={t.c.textStrong}>Kit</text>
            <Segmented id="gallery-page" size="sm" role="tablist" label="Page" value={page} onValueChange={onPage} items={GALLERY_PAGES.map((p) => ({ value: p, label: p }))} />
            <Segmented id="gallery-theme" size="sm" label="Theme" value={themeKey} onValueChange={onTheme} items={(Object.keys(GALLERY_THEMES) as ThemeKey[]).map((k) => ({ value: k, label: k }))} />
          </row>
          <Body key={page} />
        </col>
      </col>
    </col>
  );
}

/** The kit gallery, the live source of truth for Stella's controls: one page of a component family in one theme, first chosen by STELLA_RUNE_GALLERY ("page" or "page@theme"), then from its own header. */
export function Gallery() {
  const [envPage, envTheme] = (process.env.STELLA_RUNE_GALLERY ?? "all").split("@") as [string, string | undefined];
  const [page, setPage] = useState<GalleryPage>((GALLERY_PAGES as readonly string[]).includes(envPage) ? (envPage as GalleryPage) : "all");
  const [themeKey, setThemeKey] = useState<ThemeKey>(envTheme && envTheme in GALLERY_THEMES ? (envTheme as ThemeKey) : "light");
  const theme = GALLERY_THEMES[themeKey];
  return (
    <I18nProvider>
      <ThemeScope themeId={theme.themeId} mode={theme.mode} customBase={theme.base}>
        <Page page={page} themeKey={themeKey} onPage={setPage} onTheme={setThemeKey} />
      </ThemeScope>
    </I18nProvider>
  );
}