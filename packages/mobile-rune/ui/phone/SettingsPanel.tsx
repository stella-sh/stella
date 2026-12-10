import { memo } from "react";
import type { PhoneInsets } from "./insets";
import { AccountPanel } from "./AccountPanel";

// The drawer at the end: everything that was split between the account drawer (left) and chat
// settings (right) before the left drawer became Messages. (Interim: the account pages; the merge
// with chat settings lands here.)
export const SettingsPanel = memo(function SettingsPanel(props: { showing: boolean; open: boolean; width: number; insets: PhoneInsets }) {
  return <AccountPanel {...props} />;
});
