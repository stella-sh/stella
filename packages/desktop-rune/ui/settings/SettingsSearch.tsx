import { memo, useCallback } from "react";
import { useT } from "@/shared/i18n";
import { IconButton, Icons, TextField } from "../kit";
import { useDismissLayer } from "../kit/dismiss-layer";

const INPUT_ID = "settings-search-input";

interface SettingsSearchProps {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
}

/** Settings' search: the kit TextField with the search icon; Escape clears it first, then closes Settings. */
export const SettingsSearch = memo(function SettingsSearch({ value, onChange, placeholder }: SettingsSearchProps) {
  const t = useT();
  const dismiss = useDismissLayer();

  const handleClear = useCallback(() => {
    onChange("");
    void stella.engine.focus(INPUT_ID);
  }, [onChange]);

  return (
    <row w="full" role="search">
      <TextField
        id={INPUT_ID}
        icon={Icons.stella.Search}
        value={value}
        onValueChange={onChange}
        onEscape={() => (value.length > 0 ? onChange("") : dismiss?.())}
        placeholder={placeholder ?? t("settings.search.placeholder")}
        label={t("settings.search.placeholder")}
        hideLabel
        trailing={value.length > 0 ? <IconButton id="settings-search-clear" icon={Icons.stella.X} size="sm" label={t("settings.search.clear")} onPress={handleClear} /> : null}
      />
    </row>
  );
});