type Open = { [key: string]: any };

export type ServiceTier = "auto" | "default" | "flex" | "scale" | "priority" | "fast" | "ultrafast" | null;
export type ToolChoiceOptions = "none" | "auto" | "required";
export type ToolChoiceFunction = { type: "function"; name: string };
export type ToolChoice = ToolChoiceOptions | ToolChoiceFunction | ({ type: string } & Open);

export type Tool = { type: string } & Open;
export type ResponseInputItem = Open;
export type ResponseInput = ResponseInputItem[];
export type ResponseStreamEvent = { type: string; sequence_number?: number } & Open;
export type Response = { id: string; object: "response"; output: Open[]; output_text?: string } & Open;

export type ResponseCreateParamsBase = Open & {
  model?: string;
  input?: string | ResponseInput;
  tools?: Tool[];
  tool_choice?: ToolChoice;
  service_tier?: ServiceTier | null;
};
export type ResponseCreateParamsStreaming = ResponseCreateParamsBase & { stream: true };
export type ResponseCreateParamsNonStreaming = ResponseCreateParamsBase & { stream?: false | null };
export type ResponseCreateParams = ResponseCreateParamsStreaming | ResponseCreateParamsNonStreaming;
