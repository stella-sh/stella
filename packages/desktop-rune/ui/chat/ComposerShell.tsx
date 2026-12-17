import { memo, useCallback, useId, useState, type ReactNode } from "react";
import { fontSize, useTokens } from "../theme";
import { ComposerAddButton, ComposerSubmitButton, ComposerTextarea, type ComposerTextareaProps } from "./ComposerPrimitives";
import { COMPOSER_CAPPED_PAD_X, COMPOSER_MAX_W, composerShellLook, INPUT_MAX_H, MIN_COMPOSER_SHELL_HEIGHT, upperBoundPrintableAsciiLineWidth } from "./Composer";

const LINE = fontSize.md * 1.5;
const PILL_INPUT_PAD_X = 4;
const EXPANDED_RADIUS = 20;
const SHELL_SPRING = { dur: 0.35, bounce: 0 };

export type ComposerShellProps = {
  value: string;
  dictationPartial?: string;
  dictating?: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
  placeholder?: string;
  disabled?: boolean;
  canSubmit?: boolean;
  inputId?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  bare?: boolean;
  header?: ReactNode;
  toolbar?: ReactNode;
  keys?: string[];
  onKey?: ComposerTextareaProps["onKey"];
  marks?: ComposerTextareaProps["marks"];
  /** Holds the shell expanded at this many lines whatever its text (a demo that must not change height); unset, it follows its text. */
  lines?: number;
};

export const ComposerShell = memo(function ComposerShell({ value, dictationPartial, dictating, onChange, onSubmit, placeholder, disabled = false, canSubmit, inputId, leading, trailing, bare = false, header, toolbar, keys, onKey, marks, lines }: ComposerShellProps) {
  const tokens = useTokens();
  const fallbackId = `composer-shell-input:${useId()}`;
  const id = inputId ?? fallbackId;
  const [focused, setFocused] = useState(false);
  const [pillFieldW, setPillFieldW] = useState(0);
  const [pillTextH, setPillTextH] = useState(0);
  const measureW = Math.max(1, pillFieldW - PILL_INPUT_PAD_X * 2);
  const hasNewline = value.includes("\n");
  const allowAsciiFastPath = !tokens.look?.fonts;
  const asciiUpperW = !hasNewline && allowAsciiFastPath && pillFieldW > 0 ? upperBoundPrintableAsciiLineWidth(value, fontSize.md) : null;
  const plainlyShort = asciiUpperW !== null && asciiUpperW < measureW;
  const needsMeasure = !toolbar && lines === undefined && value.length > 0 && pillFieldW > 0 && !hasNewline && !plainlyShort;
  if ((!needsMeasure || value.length === 0) && pillTextH !== 0) setPillTextH(0);
  const expanded = Boolean(toolbar) || (lines !== undefined || (value.length > 0 && pillFieldW > 0 && (hasNewline || (!plainlyShort && pillTextH > LINE + 0.5))));
  const look = composerShellLook(tokens);
  const submittable = canSubmit ?? (!disabled && value.trim().length > 0);
  const lead = leading ?? <ComposerAddButton disabled />;
  const trail = trailing ?? <ComposerSubmitButton disabled={!submittable} animated onPress={onSubmit} />;
  const handleFieldSize = useCallback(
    (r: { w: number }) => setPillFieldW((prev) => (Math.abs(prev - r.w) < 0.5 ? prev : r.w)),
    [],
  );
  return (
    <col w="full" shrink={false} align="center" justify="end" gap={8} {...(bare ? {} : { pt: 4, px: COMPOSER_CAPPED_PAD_X, pb: 10 })}>
      <col
        w="full"
        maxW={COMPOSER_MAX_W}
        minH={MIN_COMPOSER_SHELL_HEIGHT}
        pad={1}
        radius={expanded ? EXPANDED_RADIUS : MIN_COMPOSER_SHELL_HEIGHT / 2}
        clip={expanded ? EXPANDED_RADIUS : MIN_COMPOSER_SHELL_HEIGHT / 2}
        gradient={look.gradient}
        border={focused ? look.focusBorder : look.border}
        shadows={look.shadows}
        motion={SHELL_SPRING}
        layout={SHELL_SPRING.dur}
        onFocusWithin={setFocused}
      >
        {header}
        <row w="full" align="center" gap={8} minH={expanded ? undefined : 44} py={expanded ? 0 : 6} px={expanded ? 0 : 8}>
          {expanded ? null : <box key="lead">{lead}</box>}
          <box key="field" grow={1} minW={0} selfAlign={expanded ? "stretch" : "center"} onSize={expanded ? undefined : handleFieldSize}>
            {needsMeasure ? (
              <text absolute={{ left: 0, top: 0 }} w={measureW} size={fontSize.md} lineHeight={LINE} hidden inert onSize={(r) => setPillTextH(r.h)}>
                {value.endsWith("\n") ? `${value} ` : value}
              </text>
            ) : null}
            <ComposerTextarea
              id={id}
              value={value}
              dictationPartial={dictationPartial}
              dictating={dictating}
              placeholder={placeholder}
              disabled={disabled}
              minH={expanded ? 36 : 28}
              maxH={INPUT_MAX_H}
              {...(lines !== undefined ? { minLines: lines } : {})}
              pt={expanded ? 10 : 3.5}
              pb={expanded ? 2 : 3.5}
              px={expanded ? 16 : PILL_INPUT_PAD_X}
              onInput={onChange}
              onSubmit={() => {
                if (submittable) onSubmit();
              }}
              {...(marks ? { marks } : {})}
              {...(keys ? { keys } : {})}
              {...(onKey ? { onKey } : {})}
            />
          </box>
          {expanded ? null : <box key="trail">{trail}</box>}
        </row>
        {toolbar ?? (expanded ? (
          <row w="full" align="center" justify="between" pt={2} px={8} pb={6}>
            <row align="center" gap={4}>
              {lead}
            </row>
            <row align="center" gap={8}>
              {trail}
            </row>
          </row>
        ) : null)}
      </col>
    </col>
  );
});
