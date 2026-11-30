// 纯多协议聚合网关渠道与聚合路由前端类型定义（与 crates/elves-core/src/settings.rs v2 保持一致）。

export type RelayProtocol = "responses" | "chatCompletions" | "anthropic" | "gemini";

export type DetectedProtocolEndpoint = {
  protocol: RelayProtocol;
  baseUrl: string;
  supported: boolean;
  statusCode?: number | null;
  latencyMs?: number | null;
  message?: string;
};

export type RelayProfile = {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  enabled: boolean;
  weight: number;
  userAgent: string;
  detectedProtocols: DetectedProtocolEndpoint[];
  detectedAtMs: number | null;
};

export type AggregateRelayStrategy =
  | "failover"
  | "conversationRoundRobin"
  | "requestRoundRobin"
  | "weightedRoundRobin";

export type AggregateRelayMember = {
  relayId: string;
  weight: number;
};

export type AggregateRelayProfile = {
  id: string;
  name: string;
  strategy: AggregateRelayStrategy;
  members: AggregateRelayMember[];
};
