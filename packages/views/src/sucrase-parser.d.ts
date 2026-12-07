// Sucrase's parser (its CommonJS build ships no declaration at this path): what src/compact.ts reads.
declare module "sucrase/dist/parser" {
  export type ParsedToken = { type: number; start: number; end: number; identifierRole: number | null | undefined };
  export function parse(input: string, isJSXEnabled: boolean, isTypeScriptEnabled: boolean, isFlowEnabled: boolean): { tokens: ParsedToken[] };
}