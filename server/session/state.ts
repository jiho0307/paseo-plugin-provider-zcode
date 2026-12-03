import type { V4SessionConfig, V4SessionProjection } from "../v4/projection";

export interface ActiveSession {
  paseoSessionId: string;
  zcodeSessionId: string;
  workspacePath: string;
  topic: string;
  subscriptionId: string;
  projection: V4SessionProjection;
  providerId?: string;
  model?: string;
  mode: string;
  planEnabled: boolean;
  thinkingOption?: string;
  /** The last ZCode session config seen in frames, to detect changes made inside ZCode. */
  zcodeConfig: V4SessionConfig | null;
}

export interface SessionFrame {
  subscriptionId: string;
  params: unknown;
}
