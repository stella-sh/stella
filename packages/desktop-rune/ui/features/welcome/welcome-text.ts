import { welcomeText, type WelcomeMark } from "@stella/contracts/welcome-message";
import { platformCapabilities } from "@/platform/capabilities";

export const welcomeTextHere = (mark?: WelcomeMark | null): string =>
  welcomeText(mark, platformCapabilities.webChat ? "web" : "computer");
