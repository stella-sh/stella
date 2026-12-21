import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { trackedSources } from "./lib/tracked-sources.mjs";

// RequestRedirect includes "error" in DOM types, but workerd throws before sending the request.
export function check(root) {
  const problems = [];
  for (const file of trackedSources(root, [":(glob)workers/*/src/**"])) {
    const source = readFileSync(file, "utf8");
    if (!source.includes("redirect")) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    function visit(node) {
      if (ts.isPropertyAssignment(node)) {
        const key = ts.isComputedPropertyName(node.name) ? node.name.expression : node.name;
        const value = ts.skipOuterExpressions(node.initializer);
        if (key.text === "redirect" && ts.isStringLiteralLike(value) && value.text === "error") {
          const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
          problems.push(`${path.relative(root, file)}:${line + 1}: Workers reject redirect: "error". Use "manual" and reject 3xx responses.`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  return problems;
}