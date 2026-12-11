type Open = { [key: string]: any };

export type Blob = { data?: string; mimeType?: string; displayName?: string };
export type FileData = { fileUri?: string; mimeType?: string; displayName?: string };
export type FunctionCall = { id?: string; name?: string; args?: Record<string, unknown> } & Open;
export type FunctionResponse = { id?: string; name?: string; response?: Record<string, unknown>; parts?: Open[] } & Open;

export type Part = {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: Blob;
  fileData?: FileData;
  functionCall?: FunctionCall;
  functionResponse?: FunctionResponse;
} & Open;

export type Content = { parts?: Part[]; role?: string };
export type PartUnion = Part | string;
export type PartListUnion = PartUnion[] | PartUnion;
export type ContentUnion = Content | PartUnion[] | PartUnion;
export type ContentListUnion = Content | Content[] | PartUnion | PartUnion[];

export type ThinkingConfig = { includeThoughts?: boolean; thinkingBudget?: number; thinkingLevel?: string } & Open;

export type FunctionDeclaration = {
  name?: string;
  description?: string;
  parameters?: Open;
  parametersJsonSchema?: unknown;
  response?: Open;
  responseJsonSchema?: unknown;
} & Open;

export type Tool = { functionDeclarations?: FunctionDeclaration[] } & Open;
export type ToolConfig = { functionCallingConfig?: { mode?: string; allowedFunctionNames?: string[] } & Open } & Open;

export type GenerateContentConfig = {
  temperature?: number;
  maxOutputTokens?: number;
  systemInstruction?: ContentUnion;
  tools?: Tool[];
  toolConfig?: ToolConfig;
  thinkingConfig?: ThinkingConfig;
  responseSchema?: Open;
  responseJsonSchema?: unknown;
  abortSignal?: AbortSignal;
  httpOptions?: import("./index.ts").HttpOptions;
  automaticFunctionCalling?: { disable?: boolean; maximumRemoteCalls?: number } & Open;
  automaticContinuation?: boolean | null;
} & Open;

export type GenerateContentParameters = { model: string; contents: ContentListUnion; config?: GenerateContentConfig };

export type SafetyRating = { category?: string; probability?: string; blocked?: boolean } & Open;
export type GenerateContentResponsePromptFeedback = { blockReason?: string; blockReasonMessage?: string; safetyRatings?: SafetyRating[] } & Open;
export type GenerateContentResponseUsageMetadata = {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  cachedContentTokenCount?: number;
  thoughtsTokenCount?: number;
  toolUsePromptTokenCount?: number;
  totalTokenCount?: number;
} & Open;
export type Candidate = { content?: Content; finishReason?: string; finishMessage?: string; index?: number } & Open;
