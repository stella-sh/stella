import { REQUEST_SECURE_INPUT_PARAMETERS } from "./secure-input-def.js";
import {
  handleRequestSecureInput,
  handleUseSecureValue,
  type UserToolsConfig,
} from "../user.js";
import type { ToolDefinition } from "../types.js";

export type SecureInputOptions = {
  requestSecureInput?: UserToolsConfig["requestSecureInput"];
  useSecureValue?: UserToolsConfig["useSecureValue"];
  revealSecureValueForFill?: UserToolsConfig["revealSecureValueForFill"];
  fillSecureBrowserField?: UserToolsConfig["fillSecureBrowserField"];
};

export const createRequestSecureInputTool = (
  options: SecureInputOptions,
): ToolDefinition => ({
  name: "request_secure_input",
  label: "Ask for information securely",
  workingText: "Asking for details",
  replay: "unsafe",
  awaitsUser: true,
  description:
    "Get a value only the user has (a login, card, one-time code, address), without asking anyone first. Saved values come first: a login or card the user chose to remember comes back at once, with no card shown, when `service` names it; otherwise the user gets a secure card asking only for what nothing saved answers, which they can answer on any device. Ask for every field you need in one call. Readable fields come back in `values`; sensitive ones (passwords, card numbers) never reach you: each comes back as its own handle in `handles` under its field id, for `use_secure_value`. A handle can be used again and again (an unsaved value for 30 minutes, a saved one until it is removed), so never ask twice for a value you hold a handle for. The user may add a note (`userNote`, e.g. \"read-only key\") that can change what you should do.",
  parameters: REQUEST_SECURE_INPUT_PARAMETERS,
  execute: (args, context, extras) =>
    handleRequestSecureInput(
      { requestSecureInput: options.requestSecureInput },
      args,
      context,
      extras?.signal,
    ),
});

const USE_SECURE_VALUE_PARAMETERS = {
  type: "object",
  properties: {
    handle: {
      type: "string",
      description:
        "One field's handle from `request_secure_input`, e.g. its `handles.card_number`; each field has its own.",
    },
    into: {
      type: "object",
      description:
        'Where the value goes: {"kind":"browser_field","selector":"#otp"} fills one field in the tab you are driving with the browser API (your current tab, or pass "tabId": tab.id and "backend": "in-app" or "external" for Chrome); make the selector match exactly that field (an id, name or autocomplete attribute, or a snapshot ref). Add "mode":"move" to clear the value from wherever it already is on the page before filling, or "mode":"clear" to only clear it. Or {"kind":"command","command":"login --token {{secret}}"}, or {"kind":"keychain","service":"…","account":"…"}.',
      properties: {
        kind: {
          type: "string",
          enum: ["browser_field", "command", "keychain"],
        },
        selector: { type: "string" },
        mode: {
          type: "string",
          enum: ["fill", "move", "clear"],
          description:
            'Browser fields only. "fill" (default); "move" clears the value from every field on the page that holds it, then fills selector (to correct a wrong landing); "clear" only clears it.',
        },
        tabId: { type: "string" },
        backend: { type: "string", enum: ["in-app", "external"] },
        command: { type: "string" },
        placeholder: {
          type: "string",
          description: "Token replaced by the secret. Defaults to {{secret}}.",
        },
        cwd: { type: "string" },
        service: { type: "string" },
        account: { type: "string" },
      },
      required: ["kind"],
    },
  },
  required: ["handle", "into"],
};

export const createUseSecureValueTool = (
  options: SecureInputOptions,
): ToolDefinition => ({
  name: "use_secure_value",
  label: "Use a stored secret",
  workingText: "Using it",
  replay: "unsafe",
  description:
    "Use a sensitive value you hold a handle for without ever seeing it, one call per field's handle: type it into a browser field, substitute it into one command, or store it in the OS keychain. You get back where it went, never the value: a browser fill names the field the value is now in. If it landed in the wrong field, call again with the right selector and `\"mode\":\"move\"` rather than asking the user again; a value that lands in a visible field other than the one your selector matched is cleared from there by itself. A command's output comes back with the value redacted; never write a command meant to reveal or transform it (echo, base64, writing it to a file you then read).",
  parameters: USE_SECURE_VALUE_PARAMETERS,
  execute: (args, context) =>
    handleUseSecureValue(
      {
        useSecureValue: options.useSecureValue,
        ...(options.revealSecureValueForFill
          ? { revealSecureValueForFill: options.revealSecureValueForFill }
          : {}),
        ...(options.fillSecureBrowserField
          ? { fillSecureBrowserField: options.fillSecureBrowserField }
          : {}),
      },
      args,
      context,
    ),
});

export { REQUEST_SECURE_INPUT_CLOUD_DESCRIPTION } from "./secure-input-def.js";

export const USE_SECURE_VALUE_CLOUD_DESCRIPTION =
  "Use a sensitive value you hold a handle for without ever seeing it, one call per field's handle: type it into a field of your cloud browser (the one `code`'s `browser` drives; open the page there first), or substitute it into one command run in your workspace as your shell's user. You get back where it went, never the value: a browser fill names the field the value is now in. If it landed in the wrong field, call again with the right selector and `\"mode\":\"move\"` rather than asking the user again; a value that lands in a visible field other than the one your selector matched is cleared from there by itself. A command's output comes back with the value redacted; never write a command meant to reveal or transform it (echo, base64, writing it to a file you then read). A cloud task has no keychain: nothing it stores outlasts the turn.";

export const USE_SECURE_VALUE_CLOUD_PARAMETERS = {
  ...USE_SECURE_VALUE_PARAMETERS,
  properties: {
    ...USE_SECURE_VALUE_PARAMETERS.properties,
    into: {
      ...USE_SECURE_VALUE_PARAMETERS.properties.into,
      description:
        'Where the value goes: {"kind":"browser_field","selector":"#otp"} fills one field in your cloud browser\'s current tab (or pass "tabId" from browser.tabs()); make the selector match exactly that field (a CSS selector, text=/role= selector, or ref=eN from the latest observation). Add "mode":"move" to clear the value from wherever it already is on the page before filling, or "mode":"clear" to only clear it. Or {"kind":"command","command":"login --token {{secret}}"} (cwd defaults to your workspace).',
      properties: {
        kind: { type: "string", enum: ["browser_field", "command"] },
        selector: USE_SECURE_VALUE_PARAMETERS.properties.into.properties.selector,
        mode: USE_SECURE_VALUE_PARAMETERS.properties.into.properties.mode,
        tabId: USE_SECURE_VALUE_PARAMETERS.properties.into.properties.tabId,
        command: USE_SECURE_VALUE_PARAMETERS.properties.into.properties.command,
        placeholder: USE_SECURE_VALUE_PARAMETERS.properties.into.properties.placeholder,
        cwd: USE_SECURE_VALUE_PARAMETERS.properties.into.properties.cwd,
      },
    },
  },
};
