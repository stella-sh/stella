import { OneChatPage, oneChatMetadata } from "@/site-pages/one-chat";

export const generateMetadata = () => oneChatMetadata("en");

export default function OneChat() {
  return <OneChatPage locale="en" />;
}
