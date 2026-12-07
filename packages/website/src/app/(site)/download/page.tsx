import { DownloadPage, downloadMetadata } from "@/site-pages/download";

export const generateMetadata = () => downloadMetadata("en");

export default function Download() {
  return <DownloadPage locale="en" />;
}
