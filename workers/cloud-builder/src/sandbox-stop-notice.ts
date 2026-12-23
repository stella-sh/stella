import { CLOUD_CONTAINER_STOPPING_FILE } from "@stella/contracts/cloud-turn-attempt";
import { SANDBOX_CODE_HOST } from "./sandbox-code.js";

/** Where a container that was told to stop asks what is left to do; SandboxCode passes it on to its Durable Object. */
export const SANDBOX_STOPPING_PATHNAME = "/stopping";

/** "gone": the object can't do anything for this container any more. An agent inside can still save and end by itself. */
export type SandboxStopAnswer = "stay" | "exit" | "gone";

export const sandboxStopAnswerText = (answer: SandboxStopAnswer): string => `stella-${answer}\n`;

/**
 * The main process of a world container. Cloudflare can send it SIGTERM before it stops the machine; that used to end
 * the container within milliseconds, with every file since the last save. Now a running turn sees the file, saves its
 * workspace and ends, and the Durable Object is asked every few seconds what is left: it saves what the container holds
 * and stops it once nothing needs it. Without an answer, or with "gone", the container ends by itself after two minutes.
 *
 * STOP_AGENT_SCRIPT finds an agent's processes by their command lines: this one must never contain what it looks for.
 */
const STOP_NOTICE_SCRIPT = `rm -f "$1"
stopping() {
  trap '' TERM
  : > "$1"
  answered=$SECONDS
  while :; do
    case "$(curl -sS -m 110 -X POST "$2" 2>/dev/null)" in
      stella-exit) exit 0 ;;
      stella-stay) answered=$SECONDS ;;
      *) [ $((SECONDS - answered)) -lt 120 ] || exit 0 ;;
    esac
    sleep 5
  done
}
trap 'stopping "$1" "$2"' TERM
sleep infinity &
wait
`;

/** `start` names this one start, so that a call from a container that was replaced is never taken for the new one's. */
export const sandboxEntrypoint = (start: string): string[] => [
  "/usr/bin/tini",
  "--",
  "bash",
  "-c",
  STOP_NOTICE_SCRIPT,
  "stella-sandbox",
  CLOUD_CONTAINER_STOPPING_FILE,
  `http://${SANDBOX_CODE_HOST}${SANDBOX_STOPPING_PATHNAME}?start=${start}`,
];
