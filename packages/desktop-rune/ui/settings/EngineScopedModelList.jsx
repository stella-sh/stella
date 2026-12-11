import { Icon, Icons, focusRingFor } from "../kit";
import { useTokens } from "../theme";
import { useEngineScopedModelList } from "./EngineScopedModelList.styles";
import { useProviderModelPicker } from "./ProviderModelPicker.styles";
import { useT } from "@/shared/i18n";
export function EngineScopedModelList({ engineLabel, models, value, onSelect, loading = false, disabled = false, emptyMessage, hideHead = false, selectedRowExtra = null, }) {
  const s = useEngineScopedModelList();
  const sProviderModelPicker = useProviderModelPicker();
    const t = useT();
    const focusRing = focusRingFor(useTokens());
    return (<col {...s.engineScopedModelList} label={t("settings.engineModels.ariaLabel", { engine: engineLabel })}>
      {hideHead ? null : (<row {...s.engineScopedModelListHead}>
          <text {...s.engineScopedModelListHead} pb={0} px={0}>{engineLabel}</text>
        </row>)}
      <col {...s.engineScopedModelListRows}>
        {loading && models.length === 0 ? (<text w="full" {...s.engineScopedModelListRows_p}>{t("settings.engineModels.loading", { engine: engineLabel })}</text>) : models.length === 0 ? (emptyMessage === null ? null : (<text w="full" {...s.engineScopedModelListRows_p}>{emptyMessage ?? t("settings.engineModels.empty", { engine: engineLabel })}</text>)) : (models.map((model) => {
            const selected = model.id === value;
            const off = disabled || model.unavailable;
            const rowText = selected ? s.engineScopedModelListRowSlot_buttonSelected.color : s.engineScopedModelListRowSlot_button.color;
            return (<col {...s.engineScopedModelListRowSlot} key={model.id}>
                <row role="button" focusable={!off} focusRing={focusRing} selected={selected} disabled={off} {...s.engineScopedModelListRowSlot_button} {...(selected ? s.engineScopedModelListRowSlot_buttonSelected : null)} {...(off ? s.engineScopedModelListRowSlot_buttonDisabled : null)} onPress={off ? undefined : () => onSelect(model.id)}>
                  <col {...s.engineScopedModelListText}>
                    <text {...s.engineScopedModelListRowSlot_button} {...s.engineScopedModelListName} color={rowText} py={0} px={0} minH={undefined} w={undefined} border={undefined} hover={undefined} focusFill={undefined}>
                      {model.label}
                    </text>
                    {model.description ? (<text {...s.engineScopedModelListDescription}>
                        {model.description}
                      </text>) : null}
                  </col>
                  {selected ? (<Icon icon={Icons.stella.Check} size={13} color={s.engineScopedModelListCheck.color}/>) : null}
                </row>
                {selected && selectedRowExtra ? (<row w="full" {...sProviderModelPicker.modelPickerSelectedExtra}>{selectedRowExtra}</row>) : null}
              </col>);
        }))}
      </col>
    </col>);
}