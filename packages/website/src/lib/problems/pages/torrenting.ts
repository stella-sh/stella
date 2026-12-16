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
    title: "Slow qBittorrent downloads? Four settings to check",
    description:
      "Find a speed cap on one torrent, every download or a recurring schedule. See how we tested all four settings in qBittorrent 5.3.1.",
    h1: "Why is my qBittorrent download speed so slow?",
    short: "Speed up qBittorrent downloads",
    lede: "One slow file? Check its own limit. All of them slow? Check the global limit.",
    answer:
      "If downloads slow down at the same time every day, check the schedule under Speed. It can switch you back to a lower limit. Stella (stella.sh) can check all four settings and measure the change.",
    fieldTest: {
      stepsTitle: "Check your limits.",
      result:
        "We set three caps in qBittorrent 5.3.1 on Linux: 48 KiB/s on a Debian download, 150 KiB/s overall and 50 KiB/s in alternative mode. We scheduled that mode all day. Stella backed up the settings, measured 47 KiB/s over a minute, then cleared the limits and schedule. The download finished about 23 seconds later. Stella reported about 33 MiB/s. That’s one deliberately slowed test, not a typical speed gain.",
    },
    gets: ["A list of active limits", "A backup of your settings", "Speeds before and after"],
    prompt:
      "Check what’s slowing down qBittorrent. Back up my settings and ask me before changing limits. Compare the speed before and after.",
    demo: {
      ack: "Checking your speed limits.",
      task: "Checking qBittorrent",
      rows: ["Saving the settings", "Measuring download speed"],
      reply: "I found a limit on this file and a daily schedule. Should I lift both for a speed check?",
    },
    faq: [
      ["What if the speed is zero?", "If it says Stalled, [check why the download stopped](/how/torrenting/fix-qbittorrent-stalled). Removing a speed limit won’t help if nobody is sending the file."],
      ["Should I change the connection count?", "No. Leave it unchanged to isolate the speed limit."],
    ],
    byHand: [
      "Right-click the slow torrent → Torrent options. Note the Download limit. To test without it, set it to 0 (∞).",
      "Open Options (Preferences on Mac) → Speed. Under Global Rate Limits, note the Download value. Set it to 0 for the test.",
      "Hover over the speed toggle in the bottom bar. “Click to switch to regular speed limits” means Alternative Rate Limits are active.",
      "Return to Speed and check the schedule under Alternative Rate Limits. If it matches the slowdown, untick it and switch back to normal speeds.",
      "Compare the same download for a minute before and after each change. Restore any limits you need to share the connection.",
    ],
    related: ["torrenting/fix-qbittorrent-stalled", "torrenting/download-torrents-automatically-with-rss", "torrenting/convert-magnet-link-to-torrent-file"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-12-16",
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
