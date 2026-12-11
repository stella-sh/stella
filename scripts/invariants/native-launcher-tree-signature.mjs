import { readFileSync } from "node:fs";
import path from "node:path";

const expectations = [
  ["launcher/linux/stella-launcher.c", 'xasprintf("stella-tree-v1\\n%s\\n", tree)', '#define NOTES_REF "stella-signed"'],
  ["launcher/macos/Sources/StellaLauncher/Signing.swift", 'Data("stella-tree-v1\\n\\(tree)\\n".utf8)', 'notesRef = "stella-signed"'],
  ["launcher/windows/stella-launcher.cpp", 'return "stella-tree-v1\\n" + tree + "\\n";', 'kNotesRef = "stella-signed"'],
  ["packages/desktop-rune/main/launcher-client.ts", "Buffer.from(`stella-tree-v1\\n${tree}\\n`)", 'SIGNED_NOTES_REF = "stella-signed"'],
];

const hybrid = [
  ["launcher/common/pq/stella_pq.c", 'memcpy(message, "stella-tree-v1\\n", 15);'],
  ["launcher/common/pq/stella_pq.h", '#define SPQ_TREE_ALG "p256+mldsa44"'],
  ["launcher/common/pq/stella_pq.h", '#define SPQ_TREE_LABEL "stella-launcher-tree"'],
  ["launcher/common/pq/stella_pq.h", '#define SPQ_TREE_NOTES_REF "stella-signed-hybrid"'],
  ["packages/desktop-rune/main/launcher-client.ts", '"p256+mldsa44"'],
  ["packages/desktop-rune/main/launcher-client.ts", 'HYBRID_TREE_LABEL = "stella-launcher-tree"'],
  ["packages/desktop-rune/main/launcher-client.ts", 'HYBRID_NOTES_REF = "stella-signed-hybrid"'],
];

export async function check(root) {
  const problems = [];
  for (const [file, message, notesRef] of expectations) {
    const source = readFileSync(path.join(root, file), "utf8");
    if (!source.includes(message)) {
      problems.push(`${file}: the signed tree message is no longer "stella-tree-v1\\n<tree>\\n", which every launcher and the desktop app must sign and verify identically`);
    }
    if (!source.includes(notesRef)) {
      problems.push(`${file}: tree signatures are no longer kept under the git notes ref "stella-signed" shared by every launcher and the desktop app`);
    }
  }
  for (const [file, needle] of hybrid) {
    if (!readFileSync(path.join(root, file), "utf8").includes(needle)) {
      problems.push(`${file}: the hybrid tree signature (p256+mldsa44, label "stella-launcher-tree", notes ref "stella-signed-hybrid") must stay identical in the launchers and the desktop app; missing ${needle}`);
    }
  }
  return problems;
}