// The skills Stella ships (packages/home-seed/skills), as text, for cloud agents: each worker release
// carries this release's versions, as each desktop release seeds its own. Plain JS with a .d.ts beside it
// (text imports of .md, .js and .py files). scripts/invariants/cloud-b-bundled-skills.mjs keeps this list
// equal to the folder: every text file of every skill but the desktop-only ones.

import f0 from "../../../packages/home-seed/skills/derive-site-api/SKILL.md" with { type: "text" };
import f1 from "../../../packages/home-seed/skills/derive-site-api/scripts/program.js" with { type: "text" };
import f2 from "../../../packages/home-seed/skills/show-me/SKILL.md" with { type: "text" };
import f3 from "../../../packages/home-seed/skills/skill-creator/SKILL.md" with { type: "text" };
import f4 from "../../../packages/home-seed/skills/skill-creator/license.txt" with { type: "text" };
import f5 from "../../../packages/home-seed/skills/skill-creator/assets/skill-creator-small.svg" with { type: "text" };
import f6 from "../../../packages/home-seed/skills/skill-creator/references/openai_yaml.md" with { type: "text" };
import f7 from "../../../packages/home-seed/skills/skill-creator/scripts/generate_openai_yaml.py" with { type: "text" };
import f8 from "../../../packages/home-seed/skills/skill-creator/scripts/init_skill.py" with { type: "text" };
import f9 from "../../../packages/home-seed/skills/skill-creator/scripts/quick_validate.py" with { type: "text" };
import f10 from "../../../packages/home-seed/skills/stella-browser/SKILL.md" with { type: "text" };
import f11 from "../../../packages/home-seed/skills/stella-browser/reference.md" with { type: "text" };
import f12 from "../../../packages/home-seed/skills/stella-llm/SKILL.md" with { type: "text" };
import f13 from "../../../packages/home-seed/skills/stella-media/SKILL.md" with { type: "text" };
import f14 from "../../../packages/home-seed/skills/stella-office/SKILL.md" with { type: "text" };
import f15 from "../../../packages/home-seed/skills/stella-views/SKILL.md" with { type: "text" };
import f16 from "../../../packages/home-seed/skills/visual-craft/SKILL.md" with { type: "text" };
import f17 from "../../../packages/home-seed/skills/x-api/SKILL.md" with { type: "text" };

/** Skill slug → file path in the skill → its text. */
export const BUNDLED_SKILL_FILES = {
  "derive-site-api": {
    "SKILL.md": f0,
    "scripts/program.js": f1,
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
  "stella-browser": {
    "SKILL.md": f10,
    "reference.md": f11,
  },
  "stella-llm": {
    "SKILL.md": f12,
  },
  "stella-media": {
    "SKILL.md": f13,
  },
  "stella-office": {
    "SKILL.md": f14,
  },
  "stella-views": {
    "SKILL.md": f15,
  },
  "visual-craft": {
    "SKILL.md": f16,
  },
  "x-api": {
    "SKILL.md": f17,
  },
};
