import { EnginesPage, enginesMetadata } from "@/site-pages/engines";

export const generateMetadata = () => enginesMetadata("en");

export default function Engines() {
  return <EnginesPage locale="en" />;
}
