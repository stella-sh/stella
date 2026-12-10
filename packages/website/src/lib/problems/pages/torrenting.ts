import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const TORRENTING_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "fix-qbittorrent-stalled",
    niche: "torrenting",
    searchPhrases: [
      "qbittorrent stalled",
      "qbittorrent not downloading",
      "torrent stuck",
      "qbittorrent stalled downloading metadata",
      "qbittorrent stalled at 0",
      "how to fix qbittorrent stalled",
      "qbittorrent stalled meaning",
      "torrent stalled",
    ],
    title: "qBittorrent stalled? What it means and how to fix it",
    description:
      "Stalled means nobody is sending you data: no seeds online, a block list, the wrong VPN network or forced encryption. Stella (stella.sh) finds which and fixes it.",
    h1: "qBittorrent stalled and not downloading",
    short: "Fix stalled qBittorrent downloads",
    lede: "Stuck downloads moving again, and the reason in plain words.",
    answer:
      "Stalled means nobody is sending you the file right now: no one online has it, or a block list, a VPN setting or forced encryption shuts them out. Stella (stella.sh) finds which, fixes it and gets your torrents moving again.",
    gets: [
      "The reason your downloads stopped, in plain words",
      "Everything fixed and downloading",
      "A short list of what was wrong",
    ],
    prompt:
      "All my downloads in qBittorrent say stalled and never start. Find out why, fix it so they finish, and tell me what was wrong.",
    demo: {
      ack: "On it. Looking at why nothing is moving.",
      task: "Fixing stalled downloads",
      rows: [
        "Going through qBittorrent's settings",
        "Fixing four things in the way",
        "Waiting for the downloads to finish",
      ],
      reply:
        "All three downloads finished. What was wrong:\n- A block list that blocked everyone\n- Your seed box on the banned list\n- One download using an old address\n- Encryption set to Require, now Allow",
    },
    faq: [
      ["Why is qBittorrent stuck on downloading metadata?", "It hasn't found anyone to get the file list from yet. Stella turns on what helps it look, or uses the torrent file."],
      ["Will I lose what's already downloaded?", "No. The downloads carry on from where they were."],
    ],
    byHand: [
      "Click the stuck download, open the Trackers tab and read the message. In Seeds, 0 (0) means nobody with the whole file is online.",
      "In Tools → Options → Connection, switch off IP filtering for a moment and check the banned list.",
      "Under BitTorrent, choose Allow encryption. With a VPN, check Advanced → Network interface names the one that's running.",
    ],
    related: ["torrenting/speed-up-qbittorrent", "torrenting/convert-magnet-link-to-torrent-file", "torrenting/download-torrents-automatically-with-rss"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "speed-up-qbittorrent",
    niche: "torrenting",
    searchPhrases: [
      "qbittorrent slow download speed",
      "qbittorrent settings for faster download",
      "qbittorrent slow download",
      "qbittorrent slow download fix",
      "speed up qbittorrent",
    ],
    title: "qBittorrent slow download speed: find the limit and remove it",
    description:
      "qBittorrent crawling? Ask Stella (stella.sh) to find what's slowing it down. It fixes it on your computer and tells you the speed before and after.",
    h1: "qBittorrent slow download speed",
    short: "Speed up qBittorrent downloads",
    lede: "Slow downloads back to full speed.",
    answer:
      "A slow qBittorrent is usually held back by its own speed limits, often more than one. Stella (stella.sh) finds them on your computer and lifts them.",
    gets: ["What was slowing it down", "It fixed, and your download finished", "The speed before and after"],
    prompt:
      "qBittorrent downloads way too slowly. Find what's slowing it down, fix it and tell me the speed before and after.",
    demo: {
      ack: "On it. Measuring the speed before I change anything.",
      task: "Speeding up qBittorrent",
      rows: ["Measuring today's speed", "Lifting four limits stacked up", "Letting the download finish"],
      reply:
        "Fixed. This download, the overall setting, the alternative limit and a daily schedule each had a speed limit.\n**Before:** 47 KiB/s. **After:** about 33 MiB/s, roughly 700 times faster.",
    },
    faq: [
      ["Why is qBittorrent so slow when my internet is fast?", "Often a speed limit someone turned on and forgot. Stella checks every one."],
      ["What are the best qBittorrent settings for faster downloads?", "No download limit, uploads at about 80% of your upload speed, 500 connections and encryption on Allow."],
    ],
    byHand: [
      "Untick Tools → Alternative Speed Limits, and its schedule under Options → Speed, so it doesn't switch back on.",
      "Set the global download limit to 0, then right-click the torrent → Torrent options and set its limit to 0 too.",
      "In Options → Connection, allow 500 connections overall and 100 per torrent. A file with one or two seeds stays slow regardless.",
    ],
    related: ["torrenting/fix-qbittorrent-stalled", "torrenting/download-torrents-automatically-with-rss", "torrenting/convert-magnet-link-to-torrent-file"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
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
    related: ["torrenting/fix-qbittorrent-stalled", "torrenting/speed-up-qbittorrent", "torrenting/convert-magnet-link-to-torrent-file"],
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
    related: ["torrenting/fix-qbittorrent-stalled", "torrenting/speed-up-qbittorrent", "torrenting/download-torrents-automatically-with-rss"],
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
    related: ["torrenting/download-torrents-automatically-with-rss", "torrenting/speed-up-qbittorrent", "torrenting/fix-qbittorrent-stalled"],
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
    related: ["torrenting/speed-up-qbittorrent", "torrenting/fix-qbittorrent-stalled", "torrenting/convert-magnet-link-to-torrent-file"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
