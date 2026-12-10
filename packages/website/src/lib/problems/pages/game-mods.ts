import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const GAME_MOD_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "install-sodium-iris-minecraft-1-21-fabric",
    niche: "game-mods",
    searchPhrases: [
      "install sodium and iris minecraft 1.21 fabric",
      "how to install iris shaders 1.21",
      "sodium iris mod menu fabric install",
      "how to install fabric mods 1.21",
      "iris requires sodium crash fix",
      "does sodium need fabric api",
      "iris and sodium download",
    ],
    title: "Sodium and Iris for Minecraft 1.21 (Fabric): no Fabric API needed",
    description:
      "Sodium and Iris need Fabric for your exact 1.21 version, not Fabric API, and Iris needs Sodium. Stella (stella.sh) downloads matching versions and sets up a profile.",
    h1: "Install Sodium and Iris on Minecraft 1.21 (Fabric)",
    short: "Sodium, Iris and Mod Menu on 1.21",
    lede: "Faster Minecraft with shaders, installed and ready to play.",
    answer:
      "Install Fabric for your exact 1.21 version, then put Sodium and Iris built for that version in your mods folder. Stella (stella.sh) does it all and sets up a profile to play.",
    gets: [
      "All the mods built for one version",
      "A Fabric profile ready to play",
      "Other profiles and worlds left alone",
    ],
    prompt:
      "Install Fabric for Minecraft 1.21.1 and add Sodium, Iris and Mod Menu so my game runs faster.",
    demo: {
      ack: "On it. Matching every version.",
      task: "Installing Sodium and Iris",
      rows: ["Installing Fabric for 1.21.1", "Downloading Sodium, Iris and Mod Menu", "Creating a Fabric profile"],
      reply:
        "Done. In the Minecraft Launcher, pick **Fabric 1.21.1 - Sodium + Iris** and press Play. Sodium's menu and Shader Packs are under Video Settings.",
      files: [
        "sodium-fabric-0.8.13+mc1.21.1.jar",
        "iris-fabric-1.8.14-beta.1+mc1.21.1.jar",
        "fabric-api-0.116.18+1.21.1.jar",
      ],
    },
    faq: [
      ["Does Sodium need Fabric API?", "No, but Mod Menu does, with placeholder-api-2.4.2+1.21.jar, and so do most other Fabric mods."],
      ["Why does it say Iris requires Sodium, which is missing?", "Get the newest of both for your exact version, like Sodium 0.8.13 with Iris 1.8.14 on 1.21.1."],
      ["How do I open the Sodium menu?", "Options, then Video Settings. With Sodium installed, that screen is its menu."],
      ["Does it work on 1.21.10 or 1.21.11?", "Yes. Stella picks the newest builds for the version you play."],
    ],
    byHand: [
      "Run the installer from [fabricmc.net/use/installer](https://fabricmc.net/use/installer/): Client, your exact version, newest loader. Run it again to update Fabric.",
      "On Modrinth, get [Sodium](https://modrinth.com/mod/sodium), [Iris](https://modrinth.com/mod/iris), [Mod Menu](https://modrinth.com/mod/modmenu) and [Fabric API](https://modrinth.com/mod/fabric-api) for Fabric and your version.",
      "Put the .jar files in %appdata%\\.minecraft\\mods (Windows) or ~/Library/Application Support/minecraft/mods (Mac), and start the Fabric profile.",
    ],
    related: ["game-mods/install-minecraft-resource-pack", "game-mods/skse-dll-plugin-failed-to-load", "game-mods/ai-mod-maker"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "cyberpunk-mods-not-working-after-2-5",
    niche: "game-mods",
    searchPhrases: [
      "cyberpunk mods not working after update 2.5",
      "cyberpunk 2077 2.5 mods",
      "redscript compilation has failed",
      "cyber engine tweaks not working",
      "cyberpunk crashing on startup mods",
    ],
    title: "Cyberpunk 2077 mods not working after update 2.5? Fix it",
    description:
      "Cyberpunk 2077 mods broken by update 2.5? Stella (stella.sh) finds which ones broke, updates everything it can and sets aside the rest.",
    h1: "Cyberpunk 2077 mods not working after update 2.5",
    short: "Cyberpunk mods after update 2.5",
    lede: "Your Cyberpunk mods loading again after update 2.5.",
    answer:
      "Update 2.5 broke what many mods rely on, and one broken mod can switch off all the others. Stella (stella.sh) updates what it can and moves out each mod that still fails.",
    gets: ["Your mods updated for 2.5", "The ones that still fail, set aside", "The game starting again"],
    prompt:
      "My Cyberpunk 2077 mods stopped working after update 2.5. Update them and move out any that still break.",
    demo: {
      ack: "On it. Finding what the update broke.",
      task: "Fixing Cyberpunk mods for 2.5",
      rows: ["Updating your mods", "Starting the game", "Setting aside the ones that fail"],
      reply:
        "Cyberpunk starts and your mods are back. Two have no 2.5 version yet, so they're in a folder called **Mods set aside**.",
    },
    faq: [
      ["Why does it say REDScript compilation has failed?", "One script mod isn't ready for 2.5, and it stops all the others. The message lists the files to move out."],
      ["Why is Cyber Engine Tweaks not working?", "Update 2.5 needs version 1.38.0 or later."],
      ["Do I need to reinstall the game?", "Usually not. If it still crashes with no mods, verify the game files in Steam or GOG."],
    ],
    byHand: [
      "Install Cyber Engine Tweaks 1.38.0 or later, RED4ext 1.31.0 and redscript 0.5.32, then ArchiveXL, TweakXL and Codeware.",
      "Game closes after a few seconds? The newest file in red4ext\\logs names the plugin to move out.",
      "REDScript compilation failed? Move the listed mods out of r6\\scripts until r6\\logs\\redscript.log says “Output successfully saved”.",
    ],
    related: ["game-mods/install-sodium-iris-minecraft-1-21-fabric", "game-mods/skse-dll-plugin-failed-to-load", "game-mods/ai-mod-maker"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "install-minecraft-resource-pack",
    niche: "game-mods",
    searchPhrases: [
      "how to install resource packs minecraft",
      "how to install texture packs minecraft",
      "minecraft resource pack not showing up",
      "resource pack not showing in minecraft list",
      "texture pack zip inside folder minecraft",
    ],
    title: "Install a Minecraft resource pack (not showing up? Fix it)",
    description:
      "Minecraft resource pack not showing up? Stella (stella.sh) finds the download, fixes the folder inside the zip, installs the pack and switches it on for you.",
    h1: "How to install a Minecraft resource pack that isn't showing up",
    short: "Install a Minecraft resource pack",
    lede: "A resource pack that finally shows up, switched on.",
    answer:
      "Drop the pack's zip into the folder that Options, Resource Packs, Open Pack Folder opens. If it doesn't show up, it's usually wrapped in an extra folder. Stella (stella.sh) fixes that, installs it and switches it on.",
    gets: [
      "The pack in the right folder, fixed if needed",
      "Switched on, over the default look",
      "Your other settings left alone",
    ],
    prompt:
      "My Mossy Stone texture pack doesn't show up in Minecraft's resource pack list. Install it properly and turn it on.",
    demo: {
      ack: "On it. Looking inside the zip.",
      task: "Installing Mossy Stone",
      rows: ["Finding the download", "Spotting an extra folder inside", "Switching it on"],
      reply:
        "Done. Mossy Stone was wrapped in an extra folder, so Minecraft couldn't see it. It's now in your resource packs and switched on. Start Minecraft to see it.",
    },
    faq: [
      ["Why is my resource pack not showing up in Minecraft?", "Usually the zip holds an extra folder, so pack.mcmeta isn't at the top. Or it's in another launcher's folder."],
      ["Should I unzip resource packs?", "No. Minecraft reads the zip as it is."],
      ["Is a texture pack the same as a resource pack?", "Yes. Texture packs were renamed resource packs in Java 1.6. Shaders are different and need Iris."],
    ],
    byHand: [
      "Go to Options → Resource Packs → Open Pack Folder, drag the .zip in, then move it to Selected and click Done.",
      "Not listed? Open the zip. If pack.mcmeta sits inside another folder, move that inner folder into resourcepacks.",
      "Marked incompatible? Get the release for your version. With CurseForge or Prism, use Open Pack Folder from the game you play.",
    ],
    related: ["game-mods/install-sodium-iris-minecraft-1-21-fabric", "game-mods/allocate-more-ram-to-minecraft", "game-mods/skse-dll-plugin-failed-to-load"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "allocate-more-ram-to-minecraft",
    niche: "game-mods",
    searchPhrases: [
      "how to allocate more ram to minecraft",
      "minecraft out of memory error",
      "allocate more ram to minecraft modpack",
      "how to allocate more ram to minecraft curseforge",
      "minecraft java heap space crash",
    ],
    title: "Allocate more RAM to Minecraft for a modpack",
    description:
      "Minecraft running out of memory? Stella (stella.sh) checks the crash log, then gives your modpack more RAM on your computer, a safe amount for your machine.",
    h1: "How to allocate more RAM to Minecraft and stop out of memory crashes",
    short: "Allocate more RAM to Minecraft",
    lede: "More memory for your modpack, and no more out of memory crashes.",
    answer:
      "In the Minecraft Launcher, edit the modpack's installation, open More Options and raise the memory from 2G to 6G. Stella (stella.sh) checks the crash log and sets a safe amount for you.",
    gets: [
      "Memory confirmed as the cause first",
      "More RAM on that modpack only",
      "Your other profiles left as they were",
    ],
    prompt:
      "Minecraft keeps crashing with an out of memory error when I play my modpack. Can you give it more RAM?",
    demo: {
      ack: "On it. Checking the crash log first.",
      task: "Giving Minecraft more RAM",
      rows: ["Reading the crash report", "Raising the modpack to 6 GB"],
      reply:
        "Done. Your modpack hit its 2 GB limit loading the world, so it now has **6 GB**, on that modpack only. Keep the launcher closed until you play.",
    },
    faq: [
      ["How much RAM should I give Minecraft?", "2 to 4 GB for plain Minecraft, 6 to 8 GB for most modpacks, never more than half your computer's memory."],
      ["What does “not enough RAM available to launch this instance” mean?", "You set more memory than the computer can spare. Lower it, to at most half your RAM."],
      ["Why does it still run out of memory after I added RAM?", "The launcher was open and wrote over it, or it went on another installation. F3 in game shows the limit."],
    ],
    byHand: [
      "Minecraft Launcher: Installations, hover the modpack, three dots, Edit, More Options. In JVM Arguments change -Xmx2G to -Xmx6G and Save.",
      "CurseForge: Settings → Minecraft → Java Settings → Allocated Memory. Prism and the Modrinth app set it per instance.",
      "Load the world and press F3. The Mem line shows the new maximum.",
    ],
    related: ["game-mods/install-minecraft-resource-pack", "game-mods/install-sodium-iris-minecraft-1-21-fabric", "game-mods/skse-dll-plugin-failed-to-load"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "install-minecraft-mods",
    niche: "game-mods",
    searchPhrases: [
      "how to install minecraft mods",
      "minecraft mods not showing up",
      "how to install fabric mods",
      "minecraft mods folder",
      "minecraft duplicate mods found",
      "are minecraft mods safe",
    ],
    title: "Install Minecraft mods (and why they don't show up)",
    description:
      "Minecraft mods not showing up? Stella (stella.sh) checks every mod you downloaded, installs the ones that fit your game and tells you which won't work and why.",
    h1: "How to install Minecraft mods, and why yours don't show up",
    short: "Install Minecraft mods",
    lede: "Your downloaded mods installed, and the ones that won't work named.",
    answer:
      "Minecraft only loads mods from your profile's mods folder, built for its Fabric or Forge and exact version. Stella (stella.sh) checks each download for malware and fit, installs what works and names what won't.",
    gets: [
      "Every mod checked for malware, then installed once",
      "Duplicates and old versions moved out",
      "Which mods won't work, and why",
    ],
    prompt:
      "My mods for Fabric 1.21.4 don't show up in Minecraft. Install the ones that will work and tell me which won't.",
    demo: {
      ack: "On it. Checking each mod you downloaded.",
      task: "Installing your mods",
      rows: ["Checking each mod for malware and version", "Installing the ones that fit", "Moving an older copy aside"],
      reply:
        "Done. All clean. Six mods are installed, one copy each. One is made for Forge and one for 1.20.1, so they won't work. Start the Fabric profile to play.",
    },
    faq: [
      ["Why don't my Minecraft mods show up?", "They're still in Downloads, in another profile's folder, or you started the plain profile instead of Fabric or Forge."],
      ["What does “Duplicate mods found” mean?", "Two copies of one mod are in the mods folder, often an old and new version. Keep one."],
      ["Can I use Forge mods with Fabric?", "No. Find the Fabric version, or make a separate Forge profile."],
    ],
    byHand: [
      "Open the mods folder: Win+R and %appdata%\\.minecraft\\mods on Windows, ~/Library/Application Support/minecraft/mods on a Mac.",
      "Drag in one .jar per mod for your profile's version, such as fabric-loader-1.21.4, plus mods they need, like Fabric API.",
      "Pick the Fabric profile, not Latest release. If it says Incompatible mods found, replace the mod it names.",
    ],
    related: ["game-mods/install-sodium-iris-minecraft-1-21-fabric", "game-mods/install-minecraft-shaders", "game-mods/skse-dll-plugin-failed-to-load"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-28",
  }),
  shortGuide({
    slug: "install-minecraft-shaders",
    niche: "game-mods",
    searchPhrases: [
      "how to install minecraft shaders",
      "minecraft shaders not showing up",
      "shaders not showing up in shader packs iris",
      "minecraft shaderpacks folder",
      "minecraft shaders not working",
      "shaders option not showing minecraft",
      "shader packs button not showing",
    ],
    title: "Minecraft shaders or Shader Packs button not showing up: fix",
    description:
      "No Shader Packs button means Iris isn't installed; packs go zipped in the shaderpacks folder. Stella (stella.sh) sets up Iris, moves your pack and turns it on.",
    h1: "Minecraft shaders not showing up in the Shader Packs list",
    short: "Install Minecraft shaders",
    lede: "Your shader pack showing up and switched on.",
    answer:
      "No Shader Packs button in Video Settings means Iris isn't installed. With Iris, packs go in the shaderpacks folder, still zipped, not in resourcepacks. Stella (stella.sh) installs Iris, moves your pack and switches it on.",
    gets: ["The pack in the shaderpacks folder", "Shaders switched on in Iris", "Your mods and settings left alone"],
    prompt:
      "My Lumen shaders don't show up in the Shader Packs list, and Iris is installed. Fix it and turn the shader on.",
    demo: {
      ack: "On it. Looking for the Lumen pack.",
      task: "Turning on Lumen shaders",
      rows: ["Finding Lumen among your resource packs", "Moving it to shaderpacks", "Switching it on in Iris"],
      reply:
        "Done. Lumen was in your resource packs folder, where Iris never looks. It's now in shaderpacks and switched on. Start the Fabric profile to see it.",
    },
    faq: [
      ["Where is the shaders folder in Minecraft?", "%appdata%\\.minecraft\\shaderpacks on Windows, ~/Library/Application Support/minecraft/shaderpacks on a Mac."],
      ["Why is there no Shader Packs button?", "Iris isn't running: you started the plain profile, or Iris doesn't match your game version."],
      ["Do I need to unzip shaders?", "No. Iris reads the zip, as long as the shaders folder is the first thing inside."],
    ],
    byHand: [
      "No Shader Packs button in Video Settings? [Install Sodium and Iris](/how/game-mods/install-sodium-iris-minecraft-1-21-fabric) first.",
      "In Shader Packs, click Open Shader Pack Folder, drop the .zip in still zipped, then click the pack and Apply.",
      "Still missing? Open the zip. If you see another folder or zip instead of shaders, that inner one is the pack.",
    ],
    related: [
      "game-mods/install-sodium-iris-minecraft-1-21-fabric",
      "game-mods/install-minecraft-resource-pack",
      "game-mods/install-minecraft-mods",
    ],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "back-up-minecraft-worlds",
    niche: "game-mods",
    searchPhrases: [
      "how to backup minecraft worlds",
      "how to transfer minecraft worlds from pc to pc",
      "minecraft saves folder",
      "how to restore minecraft world from backup",
      "back up minecraft worlds java",
    ],
    title: "Back up Minecraft worlds and move them to a new PC",
    description:
      "Want your Minecraft worlds safe or moved to a new PC? Stella (stella.sh) finds every world, launchers included, zips each one and checks the backups open.",
    h1: "Back up all your Minecraft worlds and move them to a new computer",
    short: "Back up Minecraft worlds",
    lede: "Every Minecraft world zipped and ready for a new computer.",
    answer:
      "Close Minecraft, open your saves folder and zip each world. Launchers like Prism and CurseForge keep their own saves too. Stella (stella.sh) finds every world, zips each one and checks the zips open.",
    gets: [
      "Every world zipped on its own",
      "Worlds from other launchers included",
      "Backups ready for your new computer",
    ],
    prompt:
      "Back up all my Minecraft worlds so I don't lose them. I want to copy the backups to my new computer.",
    demo: {
      ack: "On it. Looking for every world.",
      task: "Backing up your worlds",
      rows: ["Finding worlds in every launcher", "Zipping each world on its own", "Checking each zip opens"],
      reply:
        "Done. Four worlds, including the modded one in Prism, are zipped in a dated **Minecraft Backups** folder, and in your Stella Drive for the new computer.",
      files: ["Minecraft Backups"],
    },
    faq: [
      ["Where are my Minecraft worlds saved?", "In the saves folder inside .minecraft, plus a separate saves folder in each Prism, CurseForge or Modrinth App instance."],
      ["Where is the Prism Launcher world folder?", "Right-click the instance, choose Folder, then open minecraft/saves. Each instance keeps its own."],
      ["How do I restore a world from a backup?", "Quit the game, unzip the backup into saves so level.dat sits one folder down, then open Singleplayer."],
    ],
    byHand: [
      "Quit Minecraft, press Win+R and paste %appdata%\\.minecraft\\saves. On a Mac, go to ~/Library/Application Support/minecraft/saves.",
      "Right-click each world folder → Send to → Compressed (zipped) folder. On a Mac, right-click → Compress.",
      "Zip worlds from your launchers' instances too, then copy the zips to the new computer and unzip them into its saves.",
    ],
    related: ["game-mods/install-minecraft-mods", "game-mods/install-minecraft-shaders"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "mod-gta-5",
    niche: "game-mods",
    searchPhrases: [
      "how to mod gta 5",
      "gta 5 mods",
      "how to install gta 5 mods",
      "how to mod gta 5 enhanced",
      "how to mod gta 5 pc",
      "gta 5 mods pc",
      "are gta 5 mods safe",
    ],
    title: "How to mod GTA 5 on PC (Legacy and Enhanced)",
    description:
      "Want mods in GTA 5? Tell Stella (stella.sh) which ones. It installs them for your version, Legacy or Enhanced, and keeps the original game safe.",
    h1: "How to mod GTA 5",
    short: "Mod GTA 5",
    lede: "Pick the mods you want. They're in the game when you start it.",
    answer:
      "To mod GTA 5, ask Stella (stella.sh) for the mods you want in story mode. It works out whether you have Legacy or Enhanced, installs everything they need and puts them in.",
    gets: [
      "The mods you picked, working in story mode",
      "Every download checked for malware first",
      "Everything they need, added for you",
      "A clean copy to go back to",
    ],
    prompt:
      "Install a trainer and a realistic graphics mod in my GTA 5 and make sure they work.",
    demo: {
      ack: "Sure. Checking which GTA 5 you have, then adding both.",
      task: "Modding GTA 5",
      rows: ["Checking your GTA 5 version", "Getting both mods, checked for malware", "Adding what they need"],
      reply:
        "Both mods are clean and in. Press F4 in the game for the trainer; the graphics load by themselves. The unmodded game is kept, so you can switch back anytime.",
    },
    faq: [
      ["Can I mod GTA 5 Enhanced?", "Yes. Many mods have an Enhanced version, and Stella picks the right one."],
      ["Where do GTA 5 mods go?", "Mostly in the folder the game is installed in. Stella finds it for you."],
      ["Can I still play GTA Online?", "Yes. Ask Stella to switch to the clean copy first."],
    ],
    byHand: [
      "Find the game folder: in Steam, right-click GTA V, Manage, Browse local files.",
      "Copy Script Hook V from [dev-c.com](http://www.dev-c.com/gtav/scripthookv/) into it, then the mod's files, following its readme.",
      "Start story mode and open the mod with the key its page names.",
    ],
    related: ["game-mods/install-script-hook-v", "game-mods/gta-5-mods-not-working", "game-mods/skse-dll-plugin-failed-to-load"],
    platforms: ["windows"],
    lastChecked: "2026-11-28",
  }),
  shortGuide({
    slug: "gta-5-mods-not-working",
    niche: "game-mods",
    searchPhrases: [
      "gta 5 mods not working",
      "gta 5 mods not working after update",
      "gta 5 enhanced mods not working",
      "gta 5 mods not loading",
      "gta v mods not working",
    ],
    title: "GTA 5 mods not working after an update? Fix it",
    description:
      "GTA 5 mods stopped working? Stella (stella.sh) finds which one broke, updates it or takes it out, and gets the game starting with your mods again.",
    h1: "GTA 5 mods not working",
    short: "GTA 5 mods not working",
    lede: "Find the mod that broke and get back to playing.",
    answer:
      "Game updates are the usual reason GTA 5 mods stop working. Stella (stella.sh) finds which ones no longer fit, updates them and leaves the rest of your setup as it was.",
    gets: ["The mod that broke, by name", "Updated versions put in", "The game starting again"],
    prompt:
      "GTA 5 updated and now none of my mods work. Fix it.",
    demo: {
      ack: "Looking at what the update broke now.",
      task: "Fixing your GTA 5 mods",
      rows: ["Reading what the game says went wrong", "Updating Script Hook V", "Setting aside one old mod"],
      reply:
        "Your mods work again. Script Hook V was too old for the update, so I updated it. One car pack had no new version, so it's in a folder called Mods set aside.",
    },
    faq: [
      ["Why do mods break after every update?", "Mods are made for one version of the game. A new version needs a new mod."],
      ["What does “unknown game version” mean?", "Script Hook V is older than your game. Updating it fixes that."],
    ],
    byHand: [
      "Update Script Hook V and any mod you use to their newest versions.",
      "Move all other mods out of the game folder, start the game, then put them back one at a time.",
      "When it stops again, the last one you put back is the cause.",
    ],
    related: ["game-mods/install-script-hook-v", "game-mods/mod-gta-5", "game-mods/skse-dll-plugin-failed-to-load"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "install-script-hook-v",
    niche: "game-mods",
    searchPhrases: [
      "script hook v",
      "script hook v gta 5 enhanced",
      "script hook v download",
      "script hook v dot net",
      "script hook v not working",
    ],
    title: "Script Hook V: install it for GTA 5 and keep it working",
    description:
      "Need Script Hook V for a GTA 5 mod? Stella (stella.sh) gets the right version, puts it in the game and updates it when the game changes.",
    h1: "Script Hook V for GTA 5",
    short: "Install Script Hook V",
    lede: "The piece most GTA 5 mods need, put in the right place.",
    answer:
      "Script Hook V is what most GTA 5 story mods run on. Stella (stella.sh) gets the version that matches your game, installs it and adds the .NET one if your mods want it.",
    gets: ["Script Hook V, matching your game", "The extra pieces your mods ask for", "An update whenever GTA 5 changes"],
    prompt:
      "Install Script Hook V for my GTA 5, and Script Hook V .NET too if my mods need it.",
    demo: {
      ack: "Getting the ones that match your game.",
      task: "Installing Script Hook V",
      rows: ["Checking your game's version", "Getting Script Hook V", "Checking which mods need .NET"],
      reply:
        "Script Hook V is in and matches your game. Two of your mods need the .NET one, so I added that too. Start story mode to use them.",
    },
    faq: [
      ["Is Script Hook V for Enhanced too?", "Yes, the newer releases cover both GTA 5 Legacy and Enhanced."],
      ["Why does it say critical error?", "It's usually an old copy after a game update. Ask Stella to update it."],
    ],
    byHand: [
      "Download it from [dev-c.com](http://www.dev-c.com/gtav/scripthookv/) and open the zip.",
      "Copy the two files inside its bin folder into your GTA 5 folder.",
      "Mods that ask for Script Hook V .NET need that one copied there as well.",
    ],
    related: ["game-mods/mod-gta-5", "game-mods/gta-5-mods-not-working", "game-mods/skse-dll-plugin-failed-to-load"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "mod-gta-san-andreas",
    niche: "game-mods",
    searchPhrases: [
      "gta san andreas mods",
      "how to mod gta san andreas",
      "gta san andreas mods pc",
      "gta sa mod loader",
      "gta san andreas widescreen mod",
    ],
    title: "GTA San Andreas mods: install them the easy way",
    description:
      "Mod GTA San Andreas on PC: ask Stella (stella.sh) for widescreen, fixes, cars or a whole remaster pack and it gets the old game running with them.",
    h1: "GTA San Andreas mods, made easy",
    short: "GTA San Andreas mods",
    lede: "The classic with sharper looks, new cars and fewer bugs.",
    answer:
      "Old GTA San Andreas needs a few fixes before mods behave. Stella (stella.sh) adds those first, then the mods you want, and each one can be taken out again.",
    gets: ["Widescreen and smooth play on a new PC", "The mods you want", "Each mod easy to remove"],
    prompt:
      "Get GTA San Andreas running in widescreen on my PC and add this car pack.",
    demo: {
      ack: "Fixing the widescreen first, then the cars.",
      task: "Modding San Andreas",
      rows: ["Getting your game ready for mods", "Adding widescreen and fixes", "Adding the car pack"],
      reply:
        "San Andreas fills your screen now and runs smoothly, and the car pack is in. To remove the cars, delete their folder in modloader.",
    },
    faq: [
      ["Does it work with the Steam version?", "Yes. Stella gets it ready for mods first."],
      ["Does this work for Vice City and GTA 3?", "Yes, the same way. Just name the game."],
    ],
    byHand: [
      "Most mods want version 1.0 of the game; Steam copies need a downgrade first.",
      "Add an ASI loader, then Mod Loader, to the game folder.",
      "Put each mod in its own folder inside the modloader folder.",
    ],
    related: ["game-mods/mod-gta-5", "game-mods/mod-rdr2", "game-mods/skse-dll-plugin-failed-to-load"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "mod-rdr2",
    niche: "game-mods",
    searchPhrases: ["rdr2 mods", "how to mod rdr2", "rdr2 mods pc", "rdr2 mods not working", "red dead redemption 2 mods",
      "how to mod rdr2 on pc"],
    title: "How to mod RDR2 on PC: Script Hook, Lenny's Mod Loader, mods",
    description:
      "Most RDR2 mods need Script Hook RDR2 and Lenny's Mod Loader first. Name the mods you want and Stella (stella.sh) installs those and your mods in the right order.",
    h1: "RDR2 mods, installed and working",
    short: "RDR2 mods",
    lede: "Your Red Dead story, with the mods you always wanted.",
    answer:
      "Most RDR2 mods need two helpers first: Script Hook RDR2 and Lenny's Mod Loader. Stella (stella.sh) adds those and your mods to the story game, and sorts it out when one doesn't load.",
    gets: ["Your mods in story mode", "The helpers they need", "Help when one won't load"],
    prompt:
      "Install these RDR2 mods from my Downloads and make the game start with them.",
    demo: {
      ack: "Sorting out what each one needs first.",
      task: "Modding Red Dead Redemption 2",
      rows: ["Checking what each mod needs", "Adding what they need", "Putting in your mods"],
      reply:
        "All five mods are in and the game starts with them. One needed the Rampage trainer, so I added it: open it with F5.",
    },
    faq: [
      ["Why are my RDR2 mods not loading?", "One of the helpers is usually missing or out of date. Stella checks them all."],
      ["Can I use mods in Red Dead Online?", "They're for story mode. Stella can keep a clean copy for playing online."],
    ],
    byHand: [
      "Add Script Hook RDR2 and an ASI loader to the game folder.",
      "Add Lenny's Mod Loader and put mods made for it in its lml folder.",
      "Start story mode, adding one mod at a time.",
    ],
    related: ["game-mods/mod-gta-5", "game-mods/skse-dll-plugin-failed-to-load", "game-mods/ai-mod-maker"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "mod-skyrim",
    niche: "game-mods",
    searchPhrases: ["how to mod skyrim", "skyrim mods", "how to mod skyrim special edition", "skyrim mods pc", "best skyrim mods"],
    title: "How to mod Skyrim: your mods picked, installed and sorted",
    description:
      "Mod Skyrim without the homework: tell Stella (stella.sh) the kind of game you want and it picks the mods, installs them and puts them in order.",
    h1: "How to mod Skyrim",
    short: "Mod Skyrim",
    lede: "Describe the Skyrim you want and play it tonight.",
    answer:
      "Tell Stella (stella.sh) what you want Skyrim to feel like, or which mods. It sets up a mod manager, adds the mods and what they need, and sorts their order.",
    gets: ["A modded Skyrim that starts", "Mods picked for what you asked", "Your original game left clean"],
    prompt:
      "Make my Skyrim Special Edition prettier and harder, about 20 mods, nothing that crashes.",
    demo: {
      ack: "Good one. Picking about 20 that work well together.",
      task: "Modding Skyrim",
      rows: ["Picking mods that fit your version", "Setting up Mod Organizer", "Installing and sorting them"],
      reply:
        "Skyrim has 22 mods: new weather, textures, combat and tougher enemies. Start it from the **Skyrim modded** icon. The normal game is untouched.",
    },
    faq: [
      ["What's the best mod manager for Skyrim?", "Mod Organizer 2 keeps the game folder clean, and Vortex is the simplest. Stella can use either."],
      ["Can ChatGPT mod Skyrim for me?", "In a browser, ChatGPT, Claude or Gemini can only list steps. Stella puts that same AI on your PC, so it gets the mods, checks them, installs them and fixes clashes."],
      ["Where do I get Skyrim mods?", "Mostly from Nexus Mods. Stella uses your own account in your browser."],
      ["Can I mod Skyrim on Xbox or PS5?", "Yes, from the in-game Creations menu. Stella mods the PC game."],
    ],
    byHand: [
      "Install Mod Organizer 2 or Vortex and point it at Skyrim.",
      "Add SKSE, then a few mods at a time from [Nexus Mods](https://www.nexusmods.com/skyrimspecialedition).",
      "Sort the order with LOOT and start the game through the manager.",
    ],
    related: ["game-mods/install-skse", "game-mods/skse-dll-plugin-failed-to-load", "game-mods/ai-mod-maker"],
    platforms: ["windows", "linux"],
    lastChecked: "2026-11-28",
  }),
  shortGuide({
    slug: "install-skse",
    niche: "game-mods",
    searchPhrases: ["skse", "how to install skse", "skse64", "skse skyrim special edition", "skse not working"],
    title: "SKSE: install the right version for your Skyrim",
    description:
      "Need SKSE for Skyrim? Stella (stella.sh) checks which Skyrim you have, installs the SKSE that fits and makes the game start with it.",
    h1: "SKSE, installed for your Skyrim",
    short: "Install SKSE",
    lede: "The one most Skyrim mods ask for, matched to your game.",
    answer:
      "SKSE only works when it matches your exact Skyrim. Stella (stella.sh) checks your version, installs the right one and sets the game to start with it.",
    gets: ["The SKSE that fits your Skyrim", "The game starting with it", "Mods that need it, working"],
    prompt:
      "Install SKSE for my Skyrim and make the game launch with it.",
    demo: {
      ack: "Checking your Skyrim version first.",
      task: "Installing SKSE",
      rows: ["Checking which Skyrim you have", "Getting the matching SKSE", "Making a new start icon"],
      reply:
        "SKSE is in and matches your Skyrim. Use the **Skyrim (SKSE)** icon on your desktop from now on.",
    },
    faq: [
      ["Which SKSE do I need?", "It depends on your Skyrim: Steam and GOG copies differ. Stella checks for you."],
      ["How do I know SKSE is working?", "Its version shows in the corner of the game's System menu."],
      ["Skyrim updated and SKSE broke. Now what?", "Ask Stella. It gets the new SKSE or steps the game back."],
    ],
    byHand: [
      "Right-click SkyrimSE.exe, Properties, Details, and note the version, such as 1.6.1170.",
      "Get the SKSE made for it from [skse.silverlock.org](https://skse.silverlock.org).",
      "Copy its files next to SkyrimSE.exe and start the game with skse64_loader.",
    ],
    related: ["game-mods/mod-skyrim", "game-mods/skse-dll-plugin-failed-to-load", "game-mods/ai-mod-maker"],
    platforms: ["windows", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "mod-resident-evil-4",
    niche: "game-mods",
    searchPhrases: [
      "resident evil 4 mods",
      "resident evil 4 remake mods",
      "resident evil 4 mods pc",
      "re4 remake mods",
      "fluffy mod manager re4",
    ],
    title: "Resident Evil 4 mods: add them to the remake or original",
    description:
      "Add Resident Evil 4 mods with Stella (stella.sh), in the remake or the 2005 game. Pick what you want and it's in when you start.",
    h1: "Resident Evil 4 mods, added for you",
    short: "Resident Evil 4 mods",
    lede: "New outfits, weapons and difficulty for Leon.",
    answer:
      "Say which Resident Evil 4 you play and which mods you like. Stella (stella.sh) adds them to the remake or the original and gets the game starting with them.",
    gets: ["Outfits, weapons or a new challenge", "Each mod easy to switch off", "The right version for your game"],
    prompt:
      "Put these outfit and camera mods in my Resident Evil 4 remake.",
    demo: {
      ack: "Adding them to the remake.",
      task: "Modding Resident Evil 4",
      rows: ["Setting up the mod manager", "Adding the outfits", "Adding the camera mod"],
      reply:
        "The outfits and the wider camera are in. Switch any of them on or off in Fluffy Mod Manager.",
    },
    faq: [
      ["Do mods work on the 2005 version?", "Yes. The HD Project is the big one, and Stella can set it up."],
      ["Can I add mods to Village or Requiem?", "Yes, the same way. Name the game."],
    ],
    byHand: [
      "For the remake, use Fluffy Mod Manager and drop each mod in.",
      "Mods that need REFramework want its file in the game folder.",
      "For the 2005 game, copy the mod's folders over the game's own, after saving a copy.",
    ],
    related: ["game-mods/skse-dll-plugin-failed-to-load", "game-mods/ai-mod-maker", "game-mods/install-sodium-iris-minecraft-1-21-fabric"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "stardew-valley-recolor-mods",
    niche: "game-mods",
    searchPhrases: [
      "stardew valley recolor mods",
      "vibrant pastoral recolor",
      "earthy recolor stardew valley",
      "stardew valley recolor not working",
    ],
    title: "Stardew Valley recolor mods: Vibrant Pastoral, Earthy and more",
    description:
      "Give Stardew Valley a new look. Stella (stella.sh) installs a recolor like Vibrant Pastoral or Earthy, with matching buildings and the patches for Expanded.",
    h1: "Stardew Valley recolor mods, installed",
    short: "Stardew Valley recolor mods",
    lede: "Your whole valley in a softer, cosier palette.",
    answer:
      "Describe the look you want. Stella (stella.sh) installs a recolor like Vibrant Pastoral or Earthy, adds buildings and animals in colours to match, and turns on the settings that make it fit Expanded or other map mods.",
    gets: [
      "One matching palette across the whole valley",
      "Buildings, animals and furniture to fit",
      "Settings for Expanded and your other mods",
    ],
    prompt:
      "Make my Stardew Valley look pastel and cosy, like the screenshots on Pinterest. I already have Expanded installed.",
    demo: {
      ack: "Pastel it is. Setting up Vibrant Pastoral.",
      task: "Recoloring your Stardew Valley",
      rows: ["Adding Vibrant Pastoral Recolor", "Adding Elle's seasonal buildings to match", "Switching on its Expanded support"],
      reply:
        "Your valley now uses Vibrant Pastoral, with Elle's seasonal buildings set to the same colours and the Expanded areas recoloured too. Fancy something warmer later? Ask for Earthy and I'll swap them.",
    },
    faq: [
      ["Which recolor should I pick?", "Vibrant Pastoral is bright and soft; Earthy is warmer and muted. Stella sets up one and swaps to the other whenever you ask."],
      ["Stardew Valley recolor not working?", "Content Patcher is usually missing or old, or two recolors are fighting. Stella reads the SMAPI log and fixes it."],
      ["Can I use two recolors at once?", "Keep one for the map. Buildings, animals and portraits from other creators can sit on top of it."],
    ],
    byHand: [
      "Install SMAPI and Content Patcher.",
      "Download a recolor from Nexus Mods and unzip it into Mods.",
      "Check its page for Expanded settings and set them in Generic Mod Config Menu or its settings file.",
    ],
    related: ["game-mods/cozy-minecraft-texture-packs", "game-mods/skse-dll-plugin-failed-to-load", "game-mods/ai-mod-maker"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "cozy-minecraft-texture-packs",
    niche: "game-mods",
    searchPhrases: [
      "cozy minecraft texture packs",
      "minecraft cozy shaders",
      "cozy minecraft mods",
      "cozy minecraft modpacks",
    ],
    title: "Make Minecraft cozy: texture packs, shaders and mods",
    description:
      "Make your Minecraft cozy. Stella (stella.sh) sets up soft shaders, a warm texture pack and furniture and cooking mods that all fit your game version.",
    h1: "Cozy Minecraft texture packs, shaders and mods",
    short: "A cozy Minecraft look",
    lede: "Soft light, warm colours and cute furniture in your world.",
    answer:
      "Tell Stella (stella.sh) the vibe. It picks a soft shader like Complementary Reimagined, a warm texture pack and cozy mods such as Farmer's Delight, installs them for your Minecraft version and switches them on.",
    gets: [
      "Shaders, textures and mods that work together",
      "Everything matched to your Minecraft version",
      "Your worlds copied before anything changes",
    ],
    prompt:
      "Make my Minecraft look cozy like those TikTok cottage builds: soft lighting, warm textures, furniture and cooking mods.",
    demo: {
      ack: "Putting together a cozy setup that all fits.",
      task: "Making your Minecraft cozy",
      rows: ["Installing Sodium and Iris for shaders", "Adding a soft shader pack", "Adding a warm texture pack", "Adding furniture and cooking mods"],
      reply:
        "A Cozy profile is ready in your launcher: Complementary Reimagined with softer light, a warm texture pack, Farmer's Delight and Macaw's Furniture. Open Minecraft, pick Cozy and play.",
    },
    faq: [
      ["Will cozy shaders run on my laptop?", "Stella can pick a lighter shader for slower computers, or keep the cozy textures and skip shaders."],
      ["Can I keep my old worlds?", "Yes. Stella copies them first, and the new look works on old worlds too. Furniture mods only add new blocks."],
      ["Is there a ready-made cozy modpack?", "A few exist on CurseForge and Modrinth. Stella can install one, or build yours from the pieces you like."],
    ],
    byHand: [
      "Install Fabric, then Sodium and Iris from Modrinth.",
      "Put a shader such as Complementary Reimagined in shaderpacks and a texture pack in resourcepacks.",
      "Add cozy mods like Farmer's Delight that match your Minecraft version.",
    ],
    related: ["game-mods/install-minecraft-shaders", "game-mods/install-minecraft-resource-pack", "game-mods/install-minecraft-mods"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "disney-dreamlight-valley-mods",
    niche: "game-mods",
    searchPhrases: [
      "disney dreamlight valley mods",
      "disney dreamlight valley mods pc",
      "how to install mods disney dreamlight valley",
      "disney dreamlight valley mods nexus",
    ],
    title: "Disney Dreamlight Valley mods: how to install them on PC",
    description:
      "Mod Disney Dreamlight Valley on PC. Stella (stella.sh) sets up BepInEx, adds the Nexus mods you pick and checks each one fits the current game version.",
    h1: "How to install Disney Dreamlight Valley mods",
    short: "Disney Dreamlight Valley mods",
    lede: "More room to decorate and less grinding in your valley.",
    answer:
      "Stella (stella.sh) installs BepInEx in your Steam copy of Disney Dreamlight Valley, adds the mods you pick from Nexus, like one that lifts the furniture limit, and copies your saves first.",
    gets: [
      "BepInEx set up in the game folder",
      "Your chosen mods, each checked against the current update",
      "Saves copied before the first modded start",
    ],
    prompt:
      "Add mods to my Disney Dreamlight Valley on Steam so I can place way more furniture around the valley.",
    demo: {
      ack: "Setting up mods for Dreamlight Valley.",
      task: "Modding Disney Dreamlight Valley",
      rows: ["Copying your saves", "Installing BepInEx in the game folder", "Adding the object limit mod from Nexus"],
      reply:
        "Done. BepInEx is in the game folder with the mod that removes the village object limit. Launch from Steam as usual; the first start takes longer while it sets itself up.",
    },
    faq: [
      ["Can I mod Dreamlight Valley from Game Pass?", "Mods go in the Steam version, where the game files are open. Stella sets them up there."],
      ["Why did my mods stop after a game update?", "Updates often break them. Stella checks each mod page for a fix and sets aside the ones still waiting."],
      ["Will mods affect my save?", "Stella copies your save first, so you can go back to it any time."],
    ],
    byHand: [
      "Download BepInEx (the IL2CPP build) and unzip it into the game's Steam folder.",
      "Start the game once to the main screen, then close it.",
      "Put each mod's files in BepInEx, plugins, and start again.",
    ],
    related: ["game-mods/coral-island-mods", "game-mods/install-bepinex", "game-mods/skse-dll-plugin-failed-to-load"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "coral-island-mods",
    niche: "game-mods",
    searchPhrases: [
      "coral island mods",
      "coral island mods nexus",
      "coral island mods not working",
      "how to install coral island mods",
    ],
    title: "Coral Island mods: how to install and fix them",
    description:
      "Install Coral Island mods with Stella (stella.sh): files from Nexus put in the game's Paks folder, named so they load, and sorted out when an update breaks them.",
    h1: "How to install Coral Island mods",
    short: "Coral Island mods",
    lede: "A wider camera, new outfits and easier farm days.",
    answer:
      "Most Coral Island mods are single files the game picks up from its Paks folder. Stella (stella.sh) downloads the ones you choose from Nexus, puts them there named so they load, and copies your saves first.",
    gets: [
      "Your picks from Nexus in the right folder",
      "Old ones pulled out after a game update",
      "Saves copied before anything changes",
    ],
    prompt:
      "Install some Coral Island mods for me: more camera zoom and the cute outfit mods on Nexus. I play on Steam.",
    demo: {
      ack: "Picking those up from Nexus now.",
      task: "Modding Coral Island",
      rows: ["Copying your saves", "Downloading three mods from Nexus", "Placing them in the Paks folder"],
      reply:
        "Three mods are in: camera zoom and two outfit packs, all in the game's Paks folder. Start Coral Island from Steam as usual. Your saves are copied to Coral Island Backups.",
    },
    faq: [
      ["Coral Island mods not working?", "After a game update, older mods can stop loading or crash the game. Stella checks each mod page, updates what has a fix and moves the rest aside."],
      ["Why does a mod's file name end in _P?", "The game only loads extra files whose names end that way. Stella keeps the names right."],
    ],
    byHand: [
      "Download a mod from [Nexus Mods](https://www.nexusmods.com/coralisland).",
      "Unzip the .pak file into Coral Island, ProjectCoral, Content, Paks.",
      "Keep _P at the end of the file name, then start the game.",
    ],
    related: ["game-mods/disney-dreamlight-valley-mods", "game-mods/skse-dll-plugin-failed-to-load", "game-mods/ai-mod-maker"],
    platforms: ["windows"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "install-wickedwhims",
    niche: "game-mods",
    searchPhrases: [
      "how to install wickedwhims",
      "how to install wickedwhims on mac",
      "how to add wickedwhims animations",
      "wickedwhims not working after update",
    ],
    title: "How to install WickedWhims for Sims 4 (PC and Mac)",
    description:
      "Install WickedWhims for Sims 4 with Stella (stella.sh): the newest version from its official site, your animation packs added and script mods switched on.",
    h1: "How to install WickedWhims",
    short: "Install WickedWhims",
    lede: "WickedWhims and its animation packs, set up and working.",
    answer:
      "Stella (stella.sh) gets the newest WickedWhims from its official site, puts it no more than one folder inside Mods, adds the animation packs you downloaded and switches script mods on, on PC or Mac.",
    gets: [
      "The current WickedWhims, matched to your game patch",
      "Animation packs gathered in their own folder",
      "Older copies cleared out so only one loads",
    ],
    prompt:
      "Install WickedWhims in my Sims 4 and add the animation packs sitting in my Downloads folder.",
    demo: {
      ack: "Fetching WickedWhims and looking at your downloads.",
      task: "Installing WickedWhims",
      rows: ["Downloading the newest WickedWhims", "Removing an older copy from Mods", "Sorting 8 animation packs", "Turning script mods on"],
      reply:
        "WickedWhims is in its own folder in Mods, and the old copy is gone. Your 8 animation packs are together in a WW Animations folder. Start the game and click any Sim to see the WickedWhims menu.",
    },
    faq: [
      ["How do I install WickedWhims on Mac?", "The same way as on PC: it goes in Mods inside Documents. Stella sets it up identically on a Mac."],
      ["WickedWhims not working after an update?", "Its creator, TURBODRIVER, usually releases a fix soon after each patch. Stella swaps in the new version and removes the old one."],
      ["Where do the animations go?", "Anywhere in Mods, since they're package files. Stella keeps them in one folder so they're easy to update."],
    ],
    byHand: [
      "Download the newest version from [wickedwhimsmod.com](https://wickedwhimsmod.com).",
      "Unzip it into Mods, at most one folder deep, and delete any older copy.",
      "Put animation packs anywhere in Mods.",
      "Tick Script Mods Allowed in Game Options, Other, and restart.",
    ],
    related: ["game-mods/skse-dll-plugin-failed-to-load", "game-mods/ai-mod-maker", "game-mods/install-sodium-iris-minecraft-1-21-fabric"],
    platforms: ["windows", "mac"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "sims-4-tray-files",
    niche: "game-mods",
    searchPhrases: [
      "sims 4 tray files",
      "how to download sims 4 lots",
      "sims 4 tray files not showing up in gallery",
      "how to download sims 4 lots from patreon",
    ],
    title: "Sims 4 Tray files: add downloaded lots, houses and Sims",
    description:
      "Downloaded a Sims 4 house or Sim? Stella (stella.sh) puts its Tray files and the CC it uses in place, so it shows in your Gallery library ready to place.",
    h1: "Sims 4 Tray files: put downloaded lots in your game",
    short: "Sims 4 Tray files and lots",
    lede: "Downloaded houses and Sims, ready in your library.",
    answer:
      "A downloaded lot or Sim comes as Tray files, usually with CC it needs. Stella (stella.sh) puts the Tray files in Tray and the CC in Mods, fetches anything missing from the creator's list, and it appears in your library.",
    gets: [
      "Houses, rooms and Sims in My Library",
      "The CC each lot uses, added alongside",
      "Anything paid or gone, listed with its link",
    ],
    prompt:
      "I downloaded three houses and a family from Patreon for Sims 4. Put them in my game with all the CC they need.",
    demo: {
      ack: "Sorting those downloads into Tray and Mods.",
      task: "Adding lots to your Sims 4",
      rows: ["Unzipping four downloads", "Moving Tray files into Tray", "Fetching CC from each creator's list"],
      reply:
        "Your three houses and the family are in the Gallery under My Library. 41 CC items went into Mods, one folder per lot. Tick Include Custom Content in the Gallery, then place a house from Manage Worlds.",
    },
    faq: [
      ["Sims 4 Tray files not showing up in the Gallery?", "Tick Include Custom Content in My Library. Tray files inside subfolders don't show either; Stella keeps them at the top of Tray."],
      ["Where is the Tray folder?", "Beside Mods, in Documents, Electronic Arts, The Sims 4, Tray."],
    ],
    byHand: [
      "Unzip the download. Files ending in .trayitem, .blueprint, .bpi, .hhi and .sgi go straight into Tray.",
      "Put any .package files into Mods.",
      "In the game, open the Gallery, My Library, and tick Include Custom Content.",
    ],
    related: ["game-mods/skse-dll-plugin-failed-to-load", "game-mods/ai-mod-maker", "game-mods/install-sodium-iris-minecraft-1-21-fabric"],
    platforms: ["windows", "mac"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "install-bepinex",
    niche: "game-mods",
    searchPhrases: ["bepinex", "bepinex install", "how to install bepinex", "bepinex not working", "bepinex config"],
    title: "BepInEx: install it for any Unity game",
    description:
      "Install BepInEx with Stella (stella.sh): the right one for your game, set up so mods load, on Windows, Linux or Steam Deck.",
    h1: "BepInEx, installed for your game",
    short: "Install BepInEx",
    lede: "The helper so many game mods run on, working.",
    answer:
      "BepInEx comes in several kinds, and only one fits your game. Stella (stella.sh) picks it, installs it and checks that mods load.",
    gets: ["The BepInEx that fits", "Mods loading", "Settings changed for you"],
    prompt:
      "Install BepInEx for my game and put these mods in.",
    demo: {
      ack: "Finding which BepInEx your game needs.",
      task: "Installing BepInEx",
      rows: ["Checking how the game is made", "Getting the right BepInEx", "Adding your mods"],
      reply:
        "BepInEx is in and your three mods load. Tell me if you'd like any of their settings changed.",
    },
    faq: [
      ["BepInEx 5 or 6?", "Most games use 5. Newer kinds of Unity games need 6."],
      ["Why does nothing happen?", "The wrong kind is the usual reason. Stella swaps it."],
    ],
    byHand: [
      "Get BepInEx from [its GitHub page](https://github.com/BepInEx/BepInEx/releases) for your system.",
      "Unzip it next to the game's .exe and start the game once.",
      "Put mods in BepInEx, plugins.",
    ],
    related: ["game-mods/ai-mod-maker", "game-mods/skse-dll-plugin-failed-to-load", "game-mods/install-sodium-iris-minecraft-1-21-fabric"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "steam-deck-mods",
    niche: "game-mods",
    searchPhrases: [
      "steam deck mods",
      "how to mod games on steam deck",
      "steam deck skyrim mods",
      "nexus mods steam deck",
      "steam deck mods software",
    ],
    title: "Steam Deck mods: mod your games without a PC",
    description:
      "Mod games on Steam Deck with Stella (stella.sh): Skyrim, Stardew Valley, Cyberpunk and more, set up so they start in gaming mode.",
    h1: "Steam Deck mods without a PC",
    short: "Steam Deck mods",
    lede: "Modded games on the sofa.",
    answer:
      "Stella (stella.sh) runs in the Steam Deck's desktop mode and mods your games there, then they start from gaming mode as usual.",
    gets: ["Your games modded on the Deck", "Start them from gaming mode", "No PC needed"],
    prompt:
      "Add Stardew Valley Expanded to the game on my Steam Deck.",
    demo: {
      ack: "Setting it up on the Deck.",
      task: "Modding Stardew on your Deck",
      rows: ["Installing SMAPI", "Adding Expanded", "Setting it to start from Steam"],
      reply:
        "Stardew Valley Expanded is in. Go back to gaming mode and press Play.",
    },
    faq: [
      ["Do updates remove my mods?", "Game updates can switch some off. Ask Stella to put them back."],
      ["Which games work?", "Most PC games that take mods, from Skyrim to Balatro."],
    ],
    byHand: [
      "Hold the power button and choose Switch to Desktop.",
      "Find the game's folder: in Steam, right-click the game, Manage, Browse local files.",
      "Add the mods as on a PC, then any launch option their page names.",
    ],
    related: ["game-mods/mod-skyrim", "game-mods/skse-dll-plugin-failed-to-load", "game-mods/ai-mod-maker"],
    platforms: ["linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "make-a-minecraft-mod",
    niche: "game-mods",
    searchPhrases: [
      "how to make a minecraft mod",
      "make a minecraft mod with ai",
      "ai minecraft mod maker",
      "how to make a minecraft mod without coding",
      "minecraft mod maker",
    ],
    title: "How to make a Minecraft mod without coding",
    description:
      "Make a Minecraft mod without coding: describe it to Stella (stella.sh) and it makes the mod and puts it in your game.",
    h1: "How to make a Minecraft mod without coding",
    short: "Make a Minecraft mod",
    lede: "Think of it, describe it, play it.",
    answer:
      "You don't need to code. Describe the Minecraft mod you want and Stella (stella.sh) makes it, pictures included, and puts it in your game.",
    gets: ["Your own mod, playable", "New items, mobs or rules", "Changes whenever you ask"],
    prompt:
      "Make a Minecraft mod with a grappling hook I can craft and swing from.",
    demo: {
      ack: "Fun. Making the hook now.",
      task: "Making your Minecraft mod",
      rows: ["Making the item and its picture", "Making it swing", "Putting it in your game"],
      reply:
        "Your grappling hook is in the game. Craft it from three iron and a string, then hold right-click to swing.",
    },
    faq: [
      ["Which Minecraft does it work on?", "Java Edition. Stella makes it for the version you play."],
      ["Can I share my mod?", "Yes. It's one file your friends drop in their mods folder."],
      ["Can't ChatGPT just write me a mod?", "In a browser it can only hand you code and steps. Stella puts that same ChatGPT, Claude or Gemini plan on your PC, so it builds the mod and puts it in your game."],
    ],
    byHand: [
      "With no code, [MCreator](https://mcreator.net) builds simple mods from blocks and forms.",
      "With code, start from the Fabric or NeoForge template and follow its guide.",
      "Put the finished file in your mods folder.",
    ],
    related: ["game-mods/ai-mod-maker", "game-mods/install-minecraft-mods", "game-mods/skse-dll-plugin-failed-to-load"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-28",
  }),
  shortGuide({
    slug: "ai-mod-maker",
    niche: "game-mods",
    searchPhrases: ["ai mod maker", "how to make a mod", "make game mods with ai", "ai that makes mods", "how to make mods"],
    title: "AI mod maker: describe a mod and get it in your game",
    description:
      "An AI mod maker for real games: describe a mod to Stella (stella.sh) and it makes it and puts it in, from Minecraft to Skyrim.",
    h1: "AI mod maker: describe the mod you want",
    short: "AI mod maker",
    lede: "You have the idea. The mod gets made.",
    answer:
      "Stella (stella.sh) is an AI that makes mods for games you own. Describe the change, and it makes the mod, puts it in your game and adjusts it until you like it.",
    gets: ["A mod made from your words", "It in your game, ready to play", "As many changes as you like"],
    prompt:
      "Make a Balatro joker that gives more money each time I skip a blind.",
    demo: {
      ack: "Making your joker now.",
      task: "Making your mod",
      rows: ["Writing what the joker does", "Drawing its card", "Adding it to Balatro"],
      reply:
        "**Early Bird** is in the game. It earns $1 more for each blind you skip. Want it rarer or stronger?",
    },
    faq: [
      ["Which games can it make mods for?", "Minecraft, Stardew Valley, Skyrim, Balatro, RimWorld, GTA 5 and many more that take mods."],
      ["Do I need to code?", "No. You describe it and play it."],
      ["Can't ChatGPT make mods already?", "In a browser it writes code you then put together yourself. Stella runs that same ChatGPT, Claude or Gemini plan on your PC and puts the finished mod in your game."],
      ["Is it really free?", "Yes. Stella is free on your own AI: your Claude, Gemini or ChatGPT plan, an API key, a local model or a free Gemini key from Google."],
    ],
    byHand: [
      "Pick a game with an official or popular mod tool.",
      "Start from its example mod and change one thing at a time.",
      "Put it in the game's mods folder and try it.",
    ],
    related: ["game-mods/make-a-minecraft-mod", "game-mods/skse-dll-plugin-failed-to-load", "game-mods/install-sodium-iris-minecraft-1-21-fabric"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-28",
  }),
  shortGuide({
    slug: "skyrim-newer-version-than-skse",
    niche: "game-mods",
    searchPhrases: [
      "you are using a newer version of skyrim than this version of skse64 supports",
      "you are using a newer version of skyrim skse64",
      "skse version mismatch",
      "skyrim updated skse not working",
      "skse64 runtime version mismatch",
    ],
    title: "Newer version of Skyrim than this version of SKSE64 supports",
    description:
      "Skyrim updated and SKSE64 says it doesn't support this version? Stella (stella.sh) brings SKSE and your mods up to date, or steps Skyrim back to match.",
    h1: "You are using a newer version of Skyrim than this version of SKSE64 supports",
    short: "Skyrim newer than SKSE64 supports",
    lede: "Your modded Skyrim starting again after Steam updated it.",
    answer:
      "Steam updated Skyrim and your SKSE64 is built for the old version. Stella (stella.sh) gets the SKSE64 made for your new Skyrim, or, if your big mods aren't ready yet, steps Skyrim back to the version they all fit.",
    gets: [
      "Your Skyrim and SKSE64 versions compared",
      "The SKSE64 that matches, or Skyrim stepped back",
      "Steam set to update Skyrim only when you launch it",
    ],
    prompt:
      "Skyrim says I'm using a newer version than this version of SKSE64 supports. I have 300 mods in MO2. Get it working.",
    demo: {
      ack: "On it. Comparing your Skyrim and SKSE64 versions.",
      task: "Matching SKSE64 to your Skyrim",
      rows: ["Steam updated Skyrim last night", "Six of your mods aren't updated yet", "Stepping Skyrim back one version", "Saves copied before anything changed"],
      reply:
        "Steam's update got ahead of six mods you rely on, so Skyrim is back on the version they all support, with matching SKSE64. Your saves are copied in Documents/Skyrim backup. Launch through MO2 as usual.",
    },
    faq: [
      ["Should I update SKSE64 or downgrade Skyrim?", "Update once your bigger mods have caught up. Until then, stepping Skyrim back keeps the whole list working."],
      ["How do I stop Steam updating Skyrim?", "Steam has no off switch. Set Skyrim to update only when launched from Steam, then always start it through SKSE64. Stella sets that up for you."],
    ],
    byHand: [
      "Check SkyrimSE.exe's version (Properties, Details) and get the SKSE64 build for it from [skse.silverlock.org](https://skse.silverlock.org).",
      "Or roll back with the Skyrim downgrade patcher on Nexus Mods.",
      "Update Address Library for SKSE Plugins too.",
    ],
    related: ["game-mods/install-skse", "game-mods/skse-dll-plugin-failed-to-load", "game-mods/ai-mod-maker"],
    platforms: ["windows", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "skse-dll-plugin-failed-to-load",
    niche: "game-mods",
    searchPhrases: [
      "a dll plugin has failed to load correctly",
      "a dll plugin has failed to load correctly skyrim skse",
      "racemenu incompatible with current version of the game",
      "a dll plugin has failed to load correctly racemenu",
      "address library for skse plugins not working",
    ],
    title: "A DLL plugin has failed to load correctly (Skyrim SKSE)",
    description:
      "Skyrim pops up 'A DLL plugin has failed to load correctly' at launch? Stella (stella.sh) updates each named mod and Address Library so nothing gets switched off.",
    h1: "A DLL plugin has failed to load correctly in Skyrim",
    short: "A DLL plugin has failed to load correctly",
    lede: "Every Skyrim mod on its list switched on again.",
    answer:
      "SKSE turns off any mod with its own DLL plugin that doesn't fit your Skyrim version, then shows this box. Stella (stella.sh) reads which ones were switched off, gets their matching versions and updates Address Library so they load.",
    gets: [
      "Each disabled plugin named, with why",
      "Matching versions of RaceMenu and the rest",
      "Address Library brought up to date",
    ],
    prompt:
      "Skyrim says a DLL plugin has failed to load correctly and lists RaceMenu and Engine Fixes. Fix them so they load.",
    demo: {
      ack: "On it. Reading the list SKSE switched off.",
      task: "Fixing failed DLL plugins in Skyrim",
      rows: ["RaceMenu: needs the newer build", "Engine Fixes: Address Library is old", "Updating both through Vortex"],
      reply:
        "Both load now. RaceMenu had an older build for your Skyrim version, and Engine Fixes was waiting on a newer Address Library. The popup is gone and character sliders are back.",
    },
    faq: [
      ["What does 'disabled, address library needs to be updated' mean?", "That mod looks up the game through Address Library, whose copy is older than your Skyrim. Updating Address Library alone often fixes several plugins at once."],
      ["What if a plugin has no update yet?", "Stella turns that one mod off cleanly so the rest keep working, or steps Skyrim back if it's one you can't play without."],
    ],
    byHand: [
      "Note each .dll listed in the popup and the reason beside it.",
      "Update those mods on Nexus Mods, picking the file for your Skyrim version.",
      "Install the All in one (all game versions) Address Library for SKSE Plugins.",
    ],
    related: ["game-mods/skyrim-newer-version-than-skse", "game-mods/install-skse", "game-mods/ai-mod-maker"],
    platforms: ["windows", "linux"],
    lastChecked: "2026-11-24",
  }),
];
