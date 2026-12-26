/**
 * Who cut a running step off, and why, in the words the model reads. Claude Code records every cut in its session as
 * the user turning a tool use down, whoever made it, so Stella notes the cause where she makes the cut and says it
 * herself, in the next prompt and in the session's log. An unknown cause is said to be unknown.
 */
export const STEP_CUTS = {
  "user-stop": {
    call: "The user stopped this step while this call was running (Stop in Stella). It was cut off and may have partly run. Do not repeat it or carry on with it unless the user asks you to.",
    step: "[The user stopped this step.]",
    prompt:
      "The user stopped your previous step (Stop in Stella). A call that was running was cut off and may have partly run; do not repeat it or carry on with that work unless what follows asks for it.",
  },
  stopped: {
    call: "This task was stopped while this call was running, by the user or by whoever started the task. The call was cut off and may have partly run. Do not repeat it or carry on with it unless what follows asks you to.",
    step: "[This task was stopped here, by the user or by whoever started it.]",
    prompt:
      "Your previous step was stopped, by the user or by whoever started you; which of them is not recorded. A call that was running was cut off and may have partly run. Carry on only as what follows asks, and check what a cut-off call did before you repeat it.",
  },
  "starter-stop": {
    call: "Whoever started this task stopped it while this call was running; the user did not turn the call down. It was cut off and may have partly run. Do not repeat it or carry on with it unless what follows asks you to.",
    step: "[Whoever started this task stopped it here.]",
    prompt:
      "Whoever started you stopped your previous step. A call that was running was cut off and may have partly run. Carry on only as what follows asks, and check what a cut-off call did before you repeat it.",
  },
  "model-switch": {
    call: "Stella cut this call off to move this task to the model whoever started it chose. The user did not turn it down. It may have partly run: check what it did before you repeat it.",
    step: "[Stella interrupted this step to change the model. The user did not stop it.]",
    prompt:
      "Stella interrupted your previous step to move you to the model whoever started you chose. The user did not stop you or turn anything down. A call that was cut off may have partly run: check what it did before you repeat it.",
  },
  moved: {
    call: "Stella cut this call off because this conversation carried on somewhere else. The user did not turn it down. It may have partly run: check what it did before you repeat it.",
    step: "[Stella interrupted this step because the conversation carried on somewhere else. The user did not stop it.]",
    prompt:
      "Stella interrupted your previous step because this conversation carried on somewhere else. The user did not stop you or turn anything down. A call that was cut off may have partly run: check what it did before you repeat it.",
  },
  "account-change": {
    call: "Stella cut this call off: someone else signed in on this computer and wrote in this chat. The user did not turn it down. It was cut off and may have partly run. Do not repeat it or carry on with it unless what follows asks you to.",
    step: "[Stella ended this step because someone else signed in on this computer and wrote in this chat. It was not finished.]",
    prompt:
      "Stella ended your previous step because someone else signed in on this computer and wrote in this chat. It was not finished, and a call that was running may have partly run. Answer only what follows; do not carry on with that work unless it asks you to.",
  },
  "between-steps": {
    call: "This call was not turned down: it ended, and Stella restarted Claude Code before it could read the result. The result is in the message that follows.",
    step: "[Stella restarted Claude Code here, between two steps. The user did not stop it.]",
    prompt: "Stella restarted your session between two steps. The user did not stop you or turn anything down.",
  },
  restart: {
    call: "Stella stopped while this call was running (an update, a restart or a crash on this computer). The user did not turn it down. It may have partly run: check what it did before you repeat it.",
    step: "[Stella stopped here (an update, a restart or a crash on this computer). The user did not stop this step.]",
    prompt: "",
  },
  "engine-restart": {
    call: "Stella had to restart Claude Code while this call was running. The user did not turn it down. It may have finished or partly run: check what it did before you repeat it.",
    step: "[Stella had to restart Claude Code here. The user did not stop this step.]",
    prompt: "",
  },
  unknown: {
    call: "This call was cut off before its result arrived. It is not recorded who or what interrupted it: it may have been the user stopping it, or Stella. It may have partly run: check what it did before you repeat it.",
    step: "[This step was interrupted. It is not recorded who or what interrupted it.]",
    prompt:
      "Your previous step was interrupted, and it is not recorded who or what did it: it may have been the user stopping you, or Stella. Don't take it as a no from the user, nor rule one out. A call that was cut off may have partly run: check what it did before you repeat it.",
  },
} as const satisfies Record<string, { call: string; step: string; prompt: string }>;

export type StepCutCause = keyof typeof STEP_CUTS;

export const isStepCutCause = (value: unknown): value is StepCutCause => typeof value === "string" && Object.hasOwn(STEP_CUTS, value);