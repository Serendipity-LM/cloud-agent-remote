export type Project = {
  ID: string;
  Name: string;
  WorkspaceID?: string;
  Backend: string;
  BackendName: string;
};

export type ServerUIConfig = {
  show_tool_messages: boolean;
};

export type UploadedAttachment = {
  name: string;
  content_type: string;
  kind: "image" | "video";
  path: string;
  size: number;
};

export type AgentThread = {
  id: string;
  preview: string;
  name?: string | null;
  cwd: string;
  updatedAt: number;
  status?: { type?: string } | string;
  model?: string;
  turns?: AgentTurn[];
};

export type AgentModel = {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  isDefault: boolean;
  imageInputMode?: "native" | "ocr";
  videoInputMode?: "native" | "ocr";
};

export type AgentTurn = {
  id: string;
  status: string;
  items: AgentItem[];
};

export type AgentItem = {
  id: string;
  type: string;
  text?: string;
  origin?: string;
  activityKind?: string;
  summary?: string;
  content?: Array<{ type: string; text?: string }>;
  command?: string;
  aggregatedOutput?: string | null;
  changes?: unknown[];
  status?: string;
  phaseGroup?: string;
  phaseOrder?: number;
};

export type ChatAttachment = {
  name: string;
  kind: "image" | "video";
  contentType?: string;
  size?: number;
  previewUrl?: string;
};

export type ChatMessage = {
  id: string;
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  pending?: boolean;
  status?: string;
  origin?: string;
  kind?: "activity";
  activityKind?: string;
  summary?: string;
  attachments?: ChatAttachment[];
  phaseGroup?: string;
  phaseOrder?: number;
};

export type ApprovalRequest = {
  id: string | number;
  method: string;
  params: Record<string, unknown>;
};

export type JsonRpcNotification = {
  method: string;
  params: Record<string, any>;
};
