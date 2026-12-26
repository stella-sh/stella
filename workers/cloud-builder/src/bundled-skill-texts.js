import f2 from "../../../packages/home-seed/skills/show-me/SKILL.md" with { type: "text" };
import f3 from "../../../packages/home-seed/skills/skill-creator/SKILL.md" with { type: "text" };
import f4 from "../../../packages/home-seed/skills/skill-creator/license.txt" with { type: "text" };
import f5 from "../../../packages/home-seed/skills/skill-creator/assets/skill-creator-small.svg" with { type: "text" };
import f6 from "../../../packages/home-seed/skills/skill-creator/references/openai_yaml.md" with { type: "text" };
import f7 from "../../../packages/home-seed/skills/skill-creator/scripts/generate_openai_yaml.py" with { type: "text" };
import f8 from "../../../packages/home-seed/skills/skill-creator/scripts/init_skill.py" with { type: "text" };
import f9 from "../../../packages/home-seed/skills/skill-creator/scripts/quick_validate.py" with { type: "text" };
import f12 from "../../../packages/home-seed/skills/stella-llm/SKILL.md" with { type: "text" };
import f14 from "../../../packages/home-seed/skills/stella-office/SKILL.md" with { type: "text" };
import f21 from "../../../packages/home-seed/skills/stella-office/pdf.md" with { type: "text" };
import f22 from "../../../packages/home-seed/skills/stella-office/scripts/pdf.mjs" with { type: "text" };
import f23 from "../../../packages/home-seed/skills/stella-office/scripts/office.mjs" with { type: "text" };
import f24 from "../../../packages/home-seed/skills/stella-office/scripts/fetch-tool.mjs" with { type: "text" };
import f15 from "../../../packages/home-seed/skills/stella-views/SKILL.md" with { type: "text" };
import f20 from "../../../packages/home-seed/skills/stella-views/GAME.md" with { type: "text" };
import f19 from "../../../packages/home-seed/skills/stella-views/HTML.md" with { type: "text" };
import f18 from "../../../packages/home-seed/skills/stella-views/RUNE.md" with { type: "text" };
import f16 from "../../../packages/home-seed/skills/visual-craft/SKILL.md" with { type: "text" };
import bakuWindows from "../../../packages/home-seed/skills/baku/windows.mjs" with { type: "text" };
import bakuDaemon from "../../../packages/home-seed/skills/baku/Daemon.cs" with { type: "text" };
import f17 from "../../../packages/home-seed/skills/baku/SKILL.md" with { type: "text" };

export const BUNDLED_SKILL_FILES = {
  "baku": {
    "SKILL.md": f17,
    "windows.mjs": bakuWindows,
    "Daemon.cs": bakuDaemon,
  },
  "show-me": {
    "SKILL.md": f2,
  },
  "skill-creator": {
    "SKILL.md": f3,
    "assets/skill-creator-small.svg": f5,
    "license.txt": f4,
    "references/openai_yaml.md": f6,
    "scripts/generate_openai_yaml.py": f7,
    "scripts/init_skill.py": f8,
    "scripts/quick_validate.py": f9,
  },
  "stella-llm": {
    "SKILL.md": f12,
  },
  "stella-office": {
    "SKILL.md": f14,
    "pdf.md": f21,
    "scripts/fetch-tool.mjs": f24,
    "scripts/office.mjs": f23,
    "scripts/pdf.mjs": f22,
  },
  "stella-views": {
    "SKILL.md": f15,
    "RUNE.md": f18,
    "GAME.md": f20,
    "HTML.md": f19,
  },
  "visual-craft": {
    "SKILL.md": f16,
  },
};
