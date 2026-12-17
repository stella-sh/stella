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
    related: ["game-mods/install-minecraft-resource-pack", "game-mods/ai-mod-maker"],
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
    related: ["game-mods/install-sodium-iris-minecraft-1-21-fabric", "game-mods/ai-mod-maker"],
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
    related: ["game-mods/install-sodium-iris-minecraft-1-21-fabric", "game-mods/cyberpunk-mods-not-working-after-2-5"],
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
    related: ["game-mods/install-sodium-iris-minecraft-1-21-fabric", "game-mods/install-minecraft-shaders"],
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
    related: ["game-mods/ai-mod-maker", "game-mods/install-sodium-iris-minecraft-1-21-fabric"],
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
    related: ["game-mods/install-skse", "game-mods/ai-mod-maker"],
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
    related: ["game-mods/mod-skyrim", "game-mods/ai-mod-maker"],
    platforms: ["windows", "linux"],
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
    related: ["game-mods/ai-mod-maker", "game-mods/install-minecraft-mods"],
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
      ["Is it really free?", "Yes, with no account or AI plan needed. Your Claude, Gemini or ChatGPT plan works too."],
    ],
    byHand: [
      "Pick a game with an official or popular mod tool.",
      "Start from its example mod and change one thing at a time.",
      "Put it in the game's mods folder and try it.",
    ],
    related: ["game-mods/make-a-minecraft-mod", "game-mods/install-sodium-iris-minecraft-1-21-fabric"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-28",
  }),
];
