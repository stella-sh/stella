import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const STREAMING_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "capture-card-obs-setup",
    niche: "streaming",
    searchPhrases: [
      "capture card obs setup",
      "how to stream ps5 on obs",
      "capture card obs no audio",
      "how to stream switch on twitch with capture card",
      "capture card obs audio delay",
      "capture card ps5 to pc",
      "how to use a capture card for ps5",
    ],
    title: "Capture card PS5 to PC: OBS setup with sound (Xbox, Switch too)",
    description:
      "Console into the capture card, card into your PC, then add it in OBS. Stella (stella.sh) picks the picture mode, brings the game sound in and fixes the delay.",
    h1: "Capture card OBS setup for PS5, Xbox or Switch",
    short: "Capture card and console in OBS",
    lede: "Your console's picture and sound in OBS, in step with your mic.",
    answer:
      "The console plugs into the card, the card into your PC, and OBS adds it as a video device. Stella (stella.sh) chooses the right picture mode, brings the game sound in and lines it up with your voice.",
    gets: [
      "Picture at the best mode your card supports",
      "Console sound in OBS and in your headphones",
      "Mic and game in sync on stream",
    ],
    prompt:
      "I plugged my Elgato HD60 X between my PS5 and PC. OBS shows nothing and there's no sound. Get it streaming to Twitch.",
    demo: {
      ack: "First, on the PS5: Settings, System, HDMI, turn off HDCP.",
      task: "Getting the PS5 into OBS",
      rows: ["Card found, picture now arriving", "Setting 1080p at 60 fps", "Adding the card's sound", "Matching mic delay to the game"],
      reply:
        "Your PS5 is in OBS at 1080p60 with game sound, and you hear it in your headset too. I delayed your mic slightly so it matches the picture. Your Twitch scene is called **PS5**.",
    },
    faq: [
      ["Can I stream PS5 on OBS without a capture card?", "Yes. Use Sony's PS Remote Play app on your PC, then capture its window in OBS."],
      ["Why is there no sound from my capture card?", "In its OBS properties, set Audio Output Mode to Capture audio only and choose the card under custom audio device."],
    ],
    byHand: [
      "Plug the card into a USB 3 socket and the console into its HDMI In.",
      "Add a Video Capture Device in OBS and choose the card.",
      "PS5: turn off Enable HDCP under Settings > System > HDMI.",
    ],
    related: ["video/make-gaming-montage", "pc-gaming/hdr-washed-out-windows-11", "pc-gaming/update-graphics-drivers"],
    lastChecked: "2026-11-24",
  }),
];
