import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const REVERSE_ENGINEERING_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "decompile-exe-to-source-code",
    niche: "reverse-engineering",
    searchPhrases: [
      "decompile exe",
      "decompile exe to source code",
      "ai decompiler",
      "decompile exe file to source code",
      "can you decompile an exe",
    ],
    title: "Decompile an EXE to readable C source code",
    description:
      "Lost the source code of a program? Stella (stella.sh) turns the EXE back into source code you can read, change and build again.",
    h1: "Decompile an EXE back to source code",
    short: "Decompile an EXE to source",
    lede: "A program with no source code, turned back into code.",
    answer:
      "Give Stella (stella.sh) the EXE and it writes the source code back for you. It runs both side by side, so you know the new code does the same thing.",
    gets: [
      "Source code you can read and change",
      "A check that it works like the original",
      "What the program does, in plain words",
    ],
    prompt:
      "I lost the source code for this program. Turn the EXE back into code I can build, and tell me what it does.",
    demo: {
      ack: "On it. Reading the program now.",
      task: "Turning parcelquote.exe into code",
      rows: ["Taking the program apart", "Writing it back as readable C", "Running old and new side by side"],
      reply:
        "Done. **parcelquote.c** is 441 readable lines, and it gives the same results as the original every time. It quotes parcel prices by zone and weight, then adds fuel, insurance and discounts.",
      files: ["parcelquote.c"],
    },
    faq: [
      ["Can AI really decompile an EXE?", "Yes. Stella reads the program, writes it back as code and runs both side by side until they behave the same."],
      ["Will I get the original names back?", "You get clear new ones that say what each part does."],
    ],
    byHand: [
      "Install Ghidra, free from [its GitHub releases](https://github.com/NationalSecurityAgency/ghidra/releases), with the Java version it asks for.",
      "Make a project, import the .exe and let it analyze. Window → Decompile shows each function as C.",
      "Rename things as you work out what they do, then File → Export Program → C/C++ and tidy it until it builds.",
    ],
    related: ["reverse-engineering/extract-renpy-rpa", "reverse-engineering/decompile-apk"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "decompile-apk",
    niche: "reverse-engineering",
    searchPhrases: [
      "decompile apk",
      "how to decompile apk",
      "reverse engineer android app",
      "decompile apk to source code",
      "decompile apk with jadx",
    ],
    title: "Decompile an APK to its source code",
    description:
      "Curious what an Android app does? Stella (stella.sh) opens the APK, shows you its code and lists what it can access and who it contacts.",
    h1: "Decompile an APK to read its code",
    short: "Decompile an APK",
    lede: "See what an Android app really does.",
    answer:
      "Give Stella (stella.sh) an APK and it shows you the app's code, what it's allowed to access and which servers it talks to.",
    gets: ["The app's code in a folder", "What it can access on your phone", "Every server it connects to"],
    prompt:
      "Open up this Android app and tell me what it can access and who it connects to.",
    demo: {
      ack: "On it. Opening the app up.",
      task: "Looking inside Currencies 1.23",
      rows: ["Turning the app back into code", "Listing what it's allowed to do", "Finding every server it contacts"],
      reply:
        "Done, without installing it. Currencies only asks for internet access. It gets exchange rates from six servers, including the European Commission and the Bank of Canada. The code is in a folder in Downloads.",
    },
    faq: [
      ["Do I need an Android phone?", "No. It all happens on your computer."],
      ["Can Stella change the app too?", "Yes. Ask it to make the change and it rebuilds and signs the APK for you to install."],
    ],
    byHand: [
      "Download jadx from [its releases](https://github.com/skylot/jadx/releases) and open the APK in jadx-gui.",
      "Open AndroidManifest.xml under Resources: each uses-permission line is something the app asks for.",
      "Search the code for http to find its servers. jadx -d out app.apk saves everything to a folder.",
    ],
    related: ["reverse-engineering/decompile-jar-file", "reverse-engineering/decompile-exe-to-source-code"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "decompile-jar-file",
    niche: "reverse-engineering",
    searchPhrases: [
      "decompile jar file",
      "decompile jar",
      "decompile jar to source code",
      "decompile jar file in intellij",
      "decompile jar online",
      "java decompiler",
    ],
    title: "Decompile a JAR file back to Java source that compiles",
    description:
      "Only have the JAR file? Stella (stella.sh) turns it back into Java source code that builds and works the same as the original.",
    h1: "Decompile a JAR file back to Java source code",
    short: "Decompile a JAR to Java",
    lede: "Java code back from the only file you have.",
    answer:
      "Stella (stella.sh) gets the Java source code back out of a JAR file and makes sure it builds and behaves like the original.",
    gets: ["Java code you can change", "A check that it still builds", "Everything in one folder"],
    prompt:
      "I only have the JAR of our old program. Get the Java code back so we can change it.",
    demo: {
      ack: "On it. Opening the JAR.",
      task: "Getting RouteSheet's Java back",
      rows: ["Turning the JAR back into Java", "Fixing the parts that don't build", "Comparing old and new side by side"],
      reply:
        "Done. The code is in a **source** folder next to the JAR, with the original class names. Prices sit in rates.properties, so changing one is a small edit. The rebuilt version gives the same results as the old one.",
    },
    faq: [
      ["Will it build straight away?", "Yes. Stella fixes what doesn't before handing it over."],
      ["Do I need Java installed?", "No. Stella gets what it needs."],
    ],
    byHand: [
      "Download Vineflower from [its GitHub releases](https://github.com/Vineflower/vineflower/releases) and run java -jar vineflower.jar app.jar src.",
      "To just read it in IntelliJ IDEA, add the JAR as a library and open any class.",
      "Build with a JDK of the version the JAR targets, fix what doesn't build, and compare both on the same inputs.",
    ],
    related: ["reverse-engineering/decompile-apk", "reverse-engineering/decompile-exe-to-source-code"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "decompile-lua",
    niche: "reverse-engineering",
    searchPhrases: [
      "decompile lua",
      "decompile luac",
      "decompile lua bytecode",
      "decompile lua script",
      "luac decompiler",
      "lua decompiler",
    ],
    title: "Decompile Lua bytecode (.luac) back to readable Lua",
    description:
      "Only have the compiled Lua? Stella (stella.sh) turns it back into a readable Lua script that does exactly the same.",
    h1: "Decompile Lua bytecode back to readable Lua source",
    short: "Decompile Lua bytecode",
    lede: "A luac file turned back into a Lua script you can edit.",
    answer:
      "Stella (stella.sh) turns a luac file back into a Lua script you can read and edit, and checks it does exactly the same thing.",
    gets: ["A readable Lua script", "Clear names instead of gibberish", "A check that it works the same"],
    prompt:
      "Our game server's loot rules only exist as a luac file. Turn it back into a Lua script I can edit.",
    demo: {
      ack: "On it. Reading the luac file.",
      task: "Turning loot.luac back into Lua",
      rows: ["Rebuilding the script", "Giving every value a real name", "Comparing old and new side by side"],
      reply:
        "Done. **loot.lua** is next to the original and works exactly the same. The rules: common drops 60%, legendary 1%, luck makes rare finds likelier, and prices go up 25% on Fridays and Saturdays.",
      files: ["loot.lua"],
    },
    faq: [
      ["What's a luac file?", "A Lua script that's been turned into a form only the computer reads."],
      ["Can Stella change it too?", "Yes. Say what you want different."],
    ],
    byHand: [
      "Check the version: the file starts with .Lua, and the next byte gives it (54 means Lua 5.4).",
      "Run java -jar unluac.jar loot.luac > loot.lua, with unluac from its SourceForge page.",
      "Rename the L0_1 style names by hand, and compare old and new with the matching Lua from LuaBinaries.",
    ],
    related: ["reverse-engineering/decompile-jar-file", "reverse-engineering/extract-pak-files", "reverse-engineering/decompile-exe-to-source-code"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "decompile-unity-game",
    niche: "reverse-engineering",
    searchPhrases: [
      "decompile unity game",
      "decompile Assembly-CSharp.dll",
      "decompile unity game for modding",
      "il2cpp dumper",
      "decompile unity game to project",
      "dnspy unity game mod",
    ],
    title: "Decompile a Unity game to C# and patch it",
    description:
      "See how a Unity game works, or change it: Stella (stella.sh) gets the C# code out and can make the change you want.",
    h1: "How to decompile a Unity game (and change how it plays)",
    short: "Decompile a Unity game",
    lede: "Read a Unity game's code, or change how it plays.",
    answer:
      "Stella (stella.sh) gets the code out of a Unity game so you can read it, and changes how it plays if you ask, like never losing health.",
    gets: ["The game's C# code in a folder", "The change you asked for", "The original kept, so you can undo it"],
    prompt:
      "Get the code out of this game so I can read it, and make it so I never lose health.",
    demo: {
      ack: "On it. Getting the code out first.",
      task: "Opening up Unguided",
      rows: ["Turning the game's code into C#", "Finding where damage is handled", "Changing it, with a backup"],
      reply:
        "Done. **Unguided Source** on your Desktop has the game's C#. Every hit now goes through a changed TakeDamage that keeps your health where it was. The original game file is backed up.",
    },
    faq: [
      ["Can I make a mod this way?", "Yes. Say what you want the mod to do."],
      ["Does it work on every Unity game?", "It works on most PC games made with Unity."],
      ["What about IL2CPP games?", "They keep no readable code file, so Il2CppDumper recovers the names instead. Stella works with both kinds."],
    ],
    byHand: [
      "Look in <Game>_Data/Managed: if Assembly-CSharp.dll is there, the code can be read back as C#.",
      "Copy that DLL somewhere safe, open it in ILSpy or dnSpyEx and search for words like health or damage.",
      "In dnSpyEx, right-click a method → Edit Method (C#), change it, Compile, then File → Save Module.",
    ],
    related: ["reverse-engineering/decompile-exe-to-source-code", "reverse-engineering/decompile-apk"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "extract-renpy-rpa",
    niche: "reverse-engineering",
    searchPhrases: ["rpa extractor", "renpy decompiler", "extract rpa files", "rpyc to rpy", "unrpa", "how to open rpa files"],
    title: "RPA extractor: unpack a Ren'Py game and decompile .rpyc",
    description:
      "Stella (stella.sh) opens a Ren'Py game's RPA file and gives you the pictures, the music and the story script to read.",
    h1: "RPA extractor and Ren'Py decompiler: get a game's files and script back",
    short: "Extract a Ren'Py .rpa",
    lede: "Pictures, music and script out of a Ren'Py game.",
    answer:
      "Stella (stella.sh) is an RPA extractor and Ren'Py decompiler in one: ask, and you get the game's pictures, music and readable story script in a folder.",
    gets: ["All the pictures and music", "The story script, readable", "Everything in one folder"],
    prompt:
      "Unpack this Ren'Py game and give me its pictures and the story script.",
    demo: {
      ack: "On it. Unpacking the archive.",
      task: "Unpacking The Question",
      rows: ["Opening archive.rpa", "Turning the scripts back into text", "Putting it all in one folder"],
      reply:
        "Done. **The Question - unpacked** is next to the game: 60 pictures and 4 scripts. The story is in script.rpy, and any text editor opens it. Your game folder wasn't touched.",
    },
    faq: [
      ["What's an RPA file?", "The one big file where a Ren'Py game keeps its pictures, sounds and story."],
      ["Can I change the story?", "Yes. Tell Stella what to change."],
    ],
    byHand: [
      "Open the game's folder, then game, and find the .rpa files.",
      "With Python installed, run pip install unrpa, then unrpa -mp out game/archive.rpa.",
      "Turn the .rpyc files into readable .rpy with [unrpyc](https://github.com/CensoredUsername/unrpyc).",
    ],
    related: ["reverse-engineering/decompile-exe-to-source-code", "reverse-engineering/decompile-apk"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "extract-pak-files",
    niche: "reverse-engineering",
    searchPhrases: [
      "extract pak files",
      "unpack pak files",
      "extract pak files unreal engine",
      "extract pak files ue5",
      "unreal pak extractor",
      "unreal pak tool",
      "open pak files",
    ],
    title: "Extract Unreal Engine .pak files and make a mod pak",
    description:
      "Want to change an Unreal game? Stella (stella.sh) opens its PAK files, makes your change and packs it as a mod you can remove anytime.",
    h1: "Extract Unreal Engine .pak files and pack a mod",
    short: "Extract .pak files and mod",
    lede: "Change something in an Unreal game.",
    answer:
      "Games made with Unreal Engine keep everything in PAK files. Stella (stella.sh) opens them, finds what to change and makes you a small mod.",
    gets: ["The change you asked for, as a mod", "The game's own files untouched", "Delete the mod to undo it"],
    prompt:
      "The lanterns in this game burn out too fast. Make a mod that makes them last twice as long.",
    demo: {
      ack: "On it. Looking inside the game's pak.",
      task: "Making a longer lanterns mod",
      rows: ["Finding the burn time setting", "Doubling it in a small mod", "Leaving the game's pak alone"],
      reply:
        "Done. **LongerLanterns_P.pak** doubles every lantern: tin goes from 3 to 6 minutes, miner's from 6 to 12. It goes in the game's Paks folder, and deleting it undoes it.",
      files: ["LongerLanterns_P.pak"],
    },
    faq: [
      ["Can I just extract the files?", "Yes. Ask for the pictures, sounds or anything else inside."],
      ["How do I install the mod?", "Stella puts it in the right folder for you."],
    ],
    byHand: [
      "Download repak from [its GitHub releases](https://github.com/trumank/repak/releases) and run repak info on the game's pak in Content\\Paks.",
      "Run repak unpack, then copy only the files you change into a new folder, keeping their path inside the pak.",
      "Pack it with repak pack --version V11 mod MyMod_P.pak and put it in Content\\Paks\\~mods.",
    ],
    related: ["reverse-engineering/decompile-lua", "reverse-engineering/decompile-exe-to-source-code"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
];
