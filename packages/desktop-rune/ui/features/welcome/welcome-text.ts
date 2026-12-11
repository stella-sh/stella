import { welcomeText, type WelcomeMark } from "@stella/contracts/welcome-message";
import { platformCapabilities } from "@/platform/capabilities";

/** Stella's welcome as this client words it: the web chat has no computer behind it to promise. */
export const welcomeTextHere = (mark?: WelcomeMark | null): string =>
  welcomeText(mark, platformCapabilities.webChat ? "web" : "computer");
