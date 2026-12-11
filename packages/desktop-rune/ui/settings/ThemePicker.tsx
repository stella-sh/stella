import { Button, Icons, Popover, focusRingFor, type IconData } from "../kit";
import { font, fontSize, look, mixOklch, radius, sheet, useTokens } from "../theme";
import { ThemeOrb } from "./ThemeOrb";
import {
  useState,
  useMemo,
} from "react";
import { useTheme, useThemeControl } from "@/context/theme-context";
import { isHiddenOverlay } from "@stella/theme";
import { AiryWordPicker } from "./AiryControls";

type ColorScheme = "light" | "dark" | "system";

const useThemePicker = sheet((c) => ({
  sections: { pad: 12, gap: 4, scrollY: true },
  sectionsInline: { pt: 4, px: 2, pb: 16 },
  section: { gap: 4 },
  sectionBordered: { pb: 8, mb: 8, borderSides: [0, 0, 1, 0], border: mixOklch(c.border, 50, "transparent") },
  sectionDisabled: { opacity: 0.78 },
  label: { py: 4, px: 8, mt: 4, ...look(fontSize.xs, 600, { em: -0.02, lh: 1.5, family: font.sans }), color: mixOklch(c.foreground, 72, "transparent") },
  labelRow: { align: "center", justify: "between", gap: 8 },
  themeName: { truncate: true, nowrap: true, color: c.foreground, weight: 500, shrink: true, minW: 0 },
  grid: { pt: 2, px: 8, pb: 4, gap: 6, wrap: true },
  orb: { w: 26, h: 26, radius: radius.full, border: mixOklch(c.foreground, 12, "transparent"), opacity: 0.82, motion: { dur: 0.2 }, pressScale: 0.94 },
  orbHover: { opacity: 1, scale: 1.08, border: mixOklch(c.foreground, 28, "transparent") },
  orbActive: { opacity: 1, border: c.selectBorder, shadows: [{ x: 0, y: 0, blur: 0, spread: 2, color: c.selectFill }] },
}));

const COLOR_SCHEMES: { id: ColorScheme; label: string; icon: IconData }[] = [
  { id: "light", label: "Light", icon: Icons.stella.Sun },
  { id: "dark", label: "Dark", icon: Icons.stella.Moon },
  { id: "system", label: "System", icon: Icons.stella.Monitor },
];

interface ThemePickerProps {
  inline?: boolean;
  hideTrigger?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onThemeSelect?: () => void;
  triggerLabel?: string;
  side?: "top" | "bottom";
  align?: "start" | "center" | "end";
  anchor?: string;
}

export function ThemePicker({
  inline = false,
  hideTrigger = false,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  onThemeSelect,
  triggerLabel = "Theme",
  side = "top",
  align = "end",
  anchor,
}: ThemePickerProps) {
  const {
    selectedThemeId,
    themes,
    colorMode,
    gradientMode,
    gradientColor,
    flat,
    resolvedColorMode,
  } = useTheme();
  const {
    setTheme,
    setColorMode,
    setGradientMode,
    setGradientColor,
    previewTheme,
    cancelThemePreview,
    cancelPreview,
  } = useThemeControl();

  const [internalOpen, setInternalOpen] = useState(false);
  const [hoveredThemeId, setHoveredThemeId] = useState<string | null>(null);
  const [hoveredOrbId, setHoveredOrbId] = useState<string | null>(null);

  const open = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const setOpen = controlledOnOpenChange || setInternalOpen;

  const sortedThemes = useMemo(
    () =>
      [...themes]
        .filter((t) => !isHiddenOverlay(t))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [themes]
  );

  const selectedTheme = useMemo(
    () => sortedThemes.find((t) => t.id === selectedThemeId),
    [sortedThemes, selectedThemeId]
  );
  const hoveredTheme = useMemo(
    () => sortedThemes.find((t) => t.id === hoveredThemeId),
    [sortedThemes, hoveredThemeId]
  );


  const s = useThemePicker();
  const focusRing = focusRingFor(useTokens());

  const themeContent = (
    <col {...s.sections} {...(inline ? s.sectionsInline : null)} maxH={inline ? undefined : 560} onHover={(inside) => {
        if (inside) return;
        setHoveredThemeId(null);
        cancelPreview();
      }}>
      <col {...s.section} {...s.sectionBordered}>
        <text {...s.label} mt={0} w="full">Appearance</text>
        <AiryWordPicker theme value={colorMode} ariaLabel="Appearance" onChange={setColorMode} options={COLOR_SCHEMES.map((scheme) => ({ value: scheme.id, label: scheme.label, icon: scheme.icon }))} />
      </col>

      <col {...s.section} {...s.sectionBordered} {...(flat ? s.sectionDisabled : null)} role="group" label="Gradient controls" disabled={flat || undefined}>
        <text {...s.label} mt={0} w="full">Gradient Style</text>
        <AiryWordPicker theme value={gradientMode} ariaLabel="Gradient Style" disabled={flat} onChange={setGradientMode} options={[{ value: "soft", label: "Soft" }, { value: "flat", label: "Flat" }]} />

        <text {...s.label} w="full">Gradient Color</text>
        <AiryWordPicker theme value={gradientColor} ariaLabel="Gradient Color" disabled={flat} onChange={setGradientColor} options={[{ value: "relative", label: "Relative" }, { value: "strong", label: "Strong" }]} />
      </col>

      <col {...s.section}>
        <row {...s.label} mt={0} {...s.labelRow}>
          <text {...s.label} py={0} px={0} mt={0}>Theme</text>
          <text {...s.label} py={0} px={0} mt={0} {...s.themeName}>
            {(hoveredTheme ?? selectedTheme)?.name ?? ""}
          </text>
        </row>
        <row {...s.grid} onHover={(inside) => {
            if (inside) return;
            setHoveredThemeId(null);
            cancelThemePreview();
          }}>
          {sortedThemes.map((t) => {
            const isSelected = t.id === selectedThemeId;
            const preview = () => {
              if (!open && !inline) return;
              setHoveredThemeId(t.id);
              previewTheme(t.id);
            };
            return (
              <row key={t.id} role="button" focusable focusRing={focusRing} {...s.orb} {...(hoveredOrbId === t.id ? s.orbHover : null)} {...(isSelected ? s.orbActive : null)} label={t.name} selected={isSelected} title={t.name} onPress={() => {
                  setTheme(t.id);
                  cancelPreview();
                  if (!inline) setOpen(false);
                  onThemeSelect?.();
                }} onHover={(inside) => {
                  setHoveredOrbId((id) => (inside ? t.id : id === t.id ? null : id));
                  if (inside) preview();
                }} onFocus={(focused) => focused && preview()}>
                <ThemeOrb theme={t} isDark={resolvedColorMode === "dark"} />
              </row>
            );
          })}
        </row>
      </col>
    </col>
  );

  if (inline) {
    return <col w="full">{themeContent}</col>;
  }

  return (
    <Popover
      id="theme-picker"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setHoveredThemeId(null);
          cancelPreview();
        }
      }}
      anchorTo={anchor && hideTrigger ? anchor : undefined}
      trigger={
        anchor && hideTrigger
          ? undefined
          : ({ id, open: isOpen, toggle }) =>
<Button id={id} variant="ghost" expanded={isOpen} onPress={toggle}>
                {triggerLabel}
              </Button>
      }
      side={side}
      align={align}
      width={296}
      padded={false}
    >
      {themeContent}
    </Popover>
  );
}
