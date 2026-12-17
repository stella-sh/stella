import { NATIVE_API_TOOL_NAMES } from "@stella/contracts/native-api-tools";

const CLOUD_GENERAL_TOOLS = [
  "Bash",
  "write_stdin",
  "apply_patch",
  "web",
  "view",
  "Read",
  "Write",
  "Edit",
  "Grep",
  "ask_user",
  "request_secure_input",
  "use_secure_value",
  "messages",
  "code",
  "steps",
  "gpu",
] as const;

const CLOUD_TOOL_NAMES: readonly string[] = [...CLOUD_GENERAL_TOOLS, ...NATIVE_API_TOOL_NAMES];

export const cloudGeneralToolNames = (): readonly string[] => CLOUD_TOOL_NAMES;
