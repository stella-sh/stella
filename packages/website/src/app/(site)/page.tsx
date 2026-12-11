import { HomePage, homeMetadata } from "@/site-pages/home";

export const generateMetadata = () => homeMetadata("en");

export default function Home() {
  return <HomePage locale="en" />;
}
