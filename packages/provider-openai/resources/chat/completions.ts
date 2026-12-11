type Open = { [key: string]: any };

export type ChatCompletionRole = "developer" | "system" | "user" | "assistant" | "tool" | "function";
export type ChatCompletionMessageParam = { role: ChatCompletionRole } & Open;
export type ChatCompletionNamedToolChoice = { type: "function"; function: { name: string } };
export type ChatCompletionNamedToolChoiceCustom = { type: "custom"; custom: { name: string } };
export type ChatCompletionAllowedToolChoice = { type: "allowed_tools"; allowed_tools: Open };
export type ChatCompletionToolChoiceOption =
  | "none"
  | "auto"
  | "required"
  | ChatCompletionAllowedToolChoice
  | ChatCompletionNamedToolChoice
  | ChatCompletionNamedToolChoiceCustom;
export type ChatCompletionTool = { type: string } & Open;
export type ChatCompletionChunk = { id: string; object: "chat.completion.chunk"; choices: Open[] } & Open;
export type ChatCompletion = { id: string; object: "chat.completion"; choices: Open[] } & Open;
export type ChatCompletionCreateParamsBase = Open & {
  model?: string;
  messages?: ChatCompletionMessageParam[];
  tools?: ChatCompletionTool[];
  tool_choice?: ChatCompletionToolChoiceOption;
};
export type ChatCompletionCreateParamsStreaming = ChatCompletionCreateParamsBase & { stream: true };
export type ChatCompletionCreateParamsNonStreaming = ChatCompletionCreateParamsBase & { stream?: false | null };
export type ChatCompletionCreateParams = ChatCompletionCreateParamsStreaming | ChatCompletionCreateParamsNonStreaming;
