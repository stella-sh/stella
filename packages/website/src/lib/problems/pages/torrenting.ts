import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const TORRENTING_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "download-torrents-automatically-with-rss",
    niche: "torrenting",
    searchPhrases: [
      "qbittorrent rss rules",
      "qbittorrent rss setup",
      "qbittorrent rss downloader",
      "automate torrent downloads",
      "qbittorrent rss feeds",
      "qbittorrent rss downloader regular expressions",
    ],
    title: "qBittorrent RSS rules: download torrents automatically",
    description:
      "Get new releases automatically: tell Stella (stella.sh) what you want and it sets up qBittorrent to grab every new one, and nothing else.",
    h1: "qBittorrent RSS rules that download torrents automatically",
    short: "Automate torrents with qBittorrent RSS",
    lede: "New releases download themselves.",
    answer:
      "qBittorrent can watch a feed and download new releases by itself. Tell Stella (stella.sh) what you're waiting for, and it sets that up and gets the latest one now.",
    gets: ["New releases downloaded as they come out", "Only the version you asked for", "The latest one, right away"],
    prompt:
      "Set up qBittorrent to download every new Alpine Linux release from this feed by itself, and get the latest one now.",
    demo: {
      ack: "Setting it up now. The first file follows shortly.",
      task: "Setting up automatic downloads",
      rows: ["Adding your feed to qBittorrent", "Matching only the version you want", "Downloading the current release"],
      reply:
        "Done. Every 30 minutes qBittorrent checks the feed and downloads each new Alpine Linux release for your computer, and nothing else. The current one is in your **Downloads**.",
      files: ["alpine-minirootfs-3.23.3-x86_64.tar.gz"],
    },
    faq: [
      ["What is RSS in qBittorrent?", "A list of new releases that qBittorrent keeps checking for you, every half hour or as often as you like."],
      ["Why is the qBittorrent RSS downloader not working?", "Usually automatic downloading is switched off, or the rule isn't ticked for your feed."],
    ],
    byHand: [
      "In Tools → Options → RSS, tick Enable fetching RSS feeds and Enable auto downloading of RSS torrents.",
      "Tick View → RSS Reader, open the RSS tab, click New subscription and paste the feed's address.",
      "Click RSS Downloader, add a rule, tick your feed and fill in Must Contain. For exact matches, tick Use Regular Expressions.",
    ],
    related: ["torrenting/convert-magnet-link-to-torrent-file", "torrenting/sonarr-radarr-prowlarr-setup", "torrenting/bind-qbittorrent-to-vpn"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "convert-magnet-link-to-torrent-file",
    niche: "torrenting",
    searchPhrases: [
      "magnet link to torrent",
      "open magnet link",
      "magnet link not working",
      "convert magnet link to torrent file",
      "magnet link downloader",
      "magnet link opener",
    ],
    title: "Magnet link to torrent file: convert, open and fix links",
    description:
      "Got magnet links that won't open? Stella (stella.sh) turns them into torrent files, repairs broken ones and tells you what's inside each.",
    h1: "Magnet link to torrent file",
    short: "Convert magnet links to .torrent files",
    lede: "Magnet links turned into torrent files, broken ones repaired.",
    answer:
      "Give Stella (stella.sh) your magnet links. It turns them into torrent files, repairs the broken ones and lists what's inside, without downloading the contents.",
    gets: ["A torrent file for every working link", "What's inside each one", "Which links are dead"],
    prompt:
      "Turn the magnet links in magnets.txt into torrent files and tell me what's in each one and which don't work.",
    demo: {
      ack: "On it. Fetching only the file lists.",
      task: "Turning magnet links into torrents",
      rows: ["Repairing two damaged links", "Fetching each file list", "Saving the torrent files"],
      reply:
        "Four of your five links are now torrent files in **Downloads**: Popeye for President, two Alpine Linux releases and Debian 13.8.0. Nothing was downloaded. The newsletter link is dead, so ask for a fresh one.",
    },
    faq: [
      ["Why won't my magnet link open?", "It's often cut off or mangled by the website it came from. Stella can often repair it."],
      ["How do I open a magnet link?", "Click it with qBittorrent installed, or paste it in File → Add Torrent Link."],
    ],
    byHand: [
      "In qBittorrent, choose File → Add Torrent Link and paste the link. When the file list appears, click Save as .torrent file.",
      "A working link starts magnet:?xt=urn:btih: and a long code. Change &amp; back to &, and join links split over two lines.",
      "For a whole list, aria2 saves just the torrent files: aria2c --bt-metadata-only=true --bt-save-metadata=true -i links.txt.",
    ],
    related: ["torrenting/download-torrents-automatically-with-rss", "torrenting/bind-qbittorrent-to-vpn", "torrenting/sonarr-radarr-prowlarr-setup"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "sonarr-radarr-prowlarr-setup",
    niche: "torrenting",
    searchPhrases: [
      "sonarr radarr prowlarr setup",
      "sonarr radarr setup",
      "sonarr radarr prowlarr docker compose",
      "automated media server",
      "how to set up sonarr and radarr",
    ],
    title: "Sonarr, Radarr and Prowlarr setup, done for you",
    description:
      "Set up Sonarr, Radarr and Prowlarr with Stella (stella.sh): installed, connected to each other and to qBittorrent, and ready to use.",
    h1: "Sonarr, Radarr and Prowlarr setup",
    short: "Set up Sonarr and Radarr",
    lede: "Shows and movies that arrive and sort themselves.",
    answer:
      "Sonarr follows shows, Radarr follows movies and Prowlarr finds them. Stella (stella.sh) installs all three, connects them to qBittorrent and sorts everything into your library.",
    gets: ["All three installed and connected", "New episodes by themselves", "Files named for Plex or Jellyfin"],
    prompt:
      "Set up Sonarr, Radarr and Prowlarr with my qBittorrent and put everything in my Media folder.",
    demo: {
      ack: "Installing all three, then connecting them.",
      task: "Setting up Sonarr and Radarr",
      rows: ["Installing the three apps", "Connecting them to qBittorrent", "Setting your Media folders"],
      reply:
        "All three are running and connected. Open Sonarr to add a show or Radarr to add a movie; they land in Media, named for Plex.",
    },
    faq: [
      ["Do I need Docker?", "No, but Stella can set it up that way if you like."],
      ["Where do they find things?", "In the sources you add to Prowlarr, which shares them with the other two."],
    ],
    byHand: [
      "Install Sonarr, Radarr and Prowlarr and open each in your browser.",
      "In Prowlarr add your sources, then add Sonarr and Radarr under Settings, Apps.",
      "In Sonarr and Radarr add qBittorrent under Download Clients and choose your media folder.",
    ],
    related: ["torrenting/download-torrents-automatically-with-rss", "torrenting/bind-qbittorrent-to-vpn", "torrenting/convert-magnet-link-to-torrent-file"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "bind-qbittorrent-to-vpn",
    niche: "torrenting",
    searchPhrases: [
      "bind qbittorrent to vpn",
      "qbittorrent vpn",
      "qbittorrent vpn kill switch",
      "torrent ip check",
      "how to use a vpn with qbittorrent",
    ],
    title: "Bind qBittorrent to your VPN so it never runs without it",
    description:
      "Bind qBittorrent to your VPN with Stella (stella.sh): downloads run only through it, stop when it drops, and you see the address others see.",
    h1: "Bind qBittorrent to your VPN",
    short: "Bind qBittorrent to your VPN",
    lede: "Downloads only when the VPN is on.",
    answer:
      "Binding qBittorrent to your VPN means it only downloads while the VPN is on. Stella (stella.sh) sets that up and shows you the address other people see.",
    gets: ["qBittorrent using only your VPN", "Downloads pausing if it drops", "The address others see"],
    prompt:
      "Make qBittorrent only work through my VPN and show me it's working.",
    demo: {
      ack: "Setting it to your VPN now.",
      task: "Binding qBittorrent to your VPN",
      rows: ["Finding your VPN", "Setting qBittorrent to it", "Checking the address others see"],
      reply:
        "qBittorrent now uses only your VPN. Others see the VPN's address in Amsterdam, and with the VPN off nothing downloads.",
    },
    faq: [
      ["Is that a kill switch?", "Yes, for qBittorrent. Without the VPN it has no way out."],
      ["Does it work with any VPN?", "Yes, with any that has an app or a connection on your computer."],
    ],
    byHand: [
      "Connect your VPN, then in qBittorrent open Options, Advanced.",
      "Set Network interface to your VPN's name and restart qBittorrent.",
      "Use a torrent address check page to see what others see.",
    ],
    related: ["torrenting/sonarr-radarr-prowlarr-setup", "torrenting/download-torrents-automatically-with-rss", "torrenting/convert-magnet-link-to-torrent-file"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
