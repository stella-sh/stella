import { VoicePage, voiceMetadata } from "@/site-pages/voice";

export const generateMetadata = () => voiceMetadata("en");

export default function Voice() {
  return <VoicePage locale="en" />;
}
