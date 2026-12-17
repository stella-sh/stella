// Sucrase's parser (its CommonJS build ships no declaration at this path): what the row transforms read.
declare module "sucrase/dist/parser" {
  export type ParsedToken = {
    type: number;
    start: number;
    end: number;
    identifierRole: number | null | undefined;
    contextId: number | null;
    rhsEndIndex: number | null;
    subscriptStartIndex: number | null;
  };
  export type ParsedScope = { startTokenIndex: number; endTokenIndex: number; isFunctionScope: boolean };
  export function parse(input: string, isJSXEnabled: boolean, isTypeScriptEnabled: boolean, isFlowEnabled: boolean): { tokens: ParsedToken[]; scopes: ParsedScope[] };
}

declare module "sucrase/dist/parser/tokenizer/types" {
  export const TokenType: {
    readonly num: number;
    readonly name: number;
    readonly string: number;
    readonly template: number;
    readonly regexp: number;
    readonly jsxName: number;
    readonly jsxTagStart: number;
    readonly jsxTagEnd: number;
    readonly _import: number;
    readonly _export: number;
  };
}
