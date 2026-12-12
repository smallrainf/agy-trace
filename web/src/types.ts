export interface SessionListItem {
  conversationId: string;
  source: "desktop" | "cli" | string;
  hasDb: boolean;
  updatedAtMs: number;
  updatedAtIso: string;
  transcriptBytes: number;
  title: string;
  model: string;
  stepCount: number;
  turnCount: number;
  toolCallCount: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalOutputTokens: number;
  peakContextTokens: number;
  totalTokens: number;
}

export type CacheMissCause =
  | "model_switch"
  | "plan_mode_switch"
  | "media_injection"
  | "server_routing_miss"
  | "prefix_mutation";

export interface AnomalyItem {
  type: "CONTEXT_BOMB" | "CACHE_MISS_SPIKE" | "DUPLICATE_READ" | "COMPACTION_CLIFF";
  cause?: CacheMissCause;
  causeLabel?: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  stepIndex: number;
  turnNumber: number;
  toolId?: string;
  toolName?: string;
  label: string;
  tokens: number;
  detail: string;
}

export interface ToolCallNode {
  id: string;
  callIndex: number;
  parentStepIndex: number;
  resultStepIndex: number | null;
  toolName: string;
  category: "read" | "command" | "search" | "edit" | "web" | "mcp" | "subagent" | "other";
  label: string;
  filePath: string;
  startLine: number | null;
  endLine: number | null;
  targetKey: string;
  argsPreview: string;
  outputPreview: string;
  contextChars: number;
  contextBytes: number;
  diskBytes: number;
  truncated: boolean;
  spillPath: string | null;
  estimatedTokens: number;
  mediaCount: number;
  startedAtMs: number | null;
  completedAtMs: number | null;
  durationMs: number | null;
  status: string;
  childConversationId: string | null;
  childSummary?: SubagentSummary;
  childTrace?: TraceData;
  attributedTokens: number;
  attributionMethod: string;
  attributionShare: number;
  retainedTurns: number;
  amplifiedTokens: number;
  anomalies: AnomalyItem[];
}

export interface ModelStepNode {
  id: string;
  turnNumber: number;
  stepIndex: number;
  model: string;
  createdAtMs: number | null;
  completedAtMs: number | null;
  durationMs: number | null;
  ttftMs: number | null;
  streamingMs: number | null;
  inputTokens: number;
  cacheReadTokens: number;
  contextTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  responseTokens: number;
  contextBreakdown: {
    usedTokens: number;
    maxTokens: number;
    categories: Array<{
      key: string;
      label: string;
      tokens: number;
      children: Array<{ label: string; tokens: number }>;
    }>;
  } | null;
  contentPreview: string;
  thinkingPreview: string;
  toolCalls: ToolCallNode[];
  contextDelta: number;
  modelHistoryOverhead: number;
  toolsDeltaTotal: number;
  cacheHitRatio: number;
  anomalies: AnomalyItem[];
}

export interface TurnNode {
  turnNumber: number;
  stepIndex: number;
  promptTitle: string;
  promptPreview: string;
  promptChars: number;
  mediaCount: number;
  startedAtMs: number | null;
  completedAtMs: number | null;
  modelSteps: ModelStepNode[];
}

export interface TimelinePoint {
  index: number;
  stepIndex: number;
  turnNumber: number;
  createdAtMs: number | null;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  contextTokens: number;
  outputTokens: number;
  cacheHitRatio: number;
  contextDelta: number;
  toolsDeltaTotal: number;
  toolCount: number;
  isCompaction: boolean;
  hasCacheMiss: boolean;
  hasBomb: boolean;
}

export interface CulpritRow {
  id: string;
  stepIndex: number;
  callIndex: number;
  turnNumber: number;
  toolName: string;
  category: string;
  label: string;
  filePath: string;
  attributedTokens: number;
  attributionMethod: string;
  retainedTurns: number;
  amplifiedTokens: number;
  durationMs: number | null;
  truncated: boolean;
  contextBytes: number;
  diskBytes: number;
  anomalyTypes: string[];
}

export interface AggregatedRow {
  key: string;
  label?: string;
  toolName?: string;
  category: string;
  filePath?: string;
  calls: number;
  attributedTokens: number;
  amplifiedTokens: number;
  totalDurationMs?: number;
  maxSingleTokens?: number;
  sampleStepIndex: number;
  sampleCallIndex: number;
}

export interface SubagentSummary {
  conversationId: string;
  title: string;
  model: string;
  totalTokens: number;
  peakContextTokens: number;
  toolCallCount: number;
  anomalyCount: number;
}

export interface TraceSummary {
  conversationId: string;
  source: string;
  title: string;
  primaryModel: string;
  dbAvailable: boolean;
  updatedAtMs: number;
  updatedAtIso: string;
  durationMs: number | null;
  turnCount: number;
  modelStepCount: number;
  toolCallCount: number;
  inclusiveToolCallCount: number;
  lastStepIndex: number;
  baselineContextTokens: number;
  peakContextTokens: number;
  latestContextTokens: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalOutputTokens: number;
  mainTotalTokens: number;
  subagentCount: number;
  subagentTotalTokens: number;
  inclusiveTotalTokens: number;
  overallCacheHitRatio: number;
  compactionCount: number;
  anomalyCount: number;
  anomalyBreakdown: {
    contextBombs: number;
    cacheMissSpikes: number;
    duplicateReads: number;
    compactions: number;
  };
}

export interface TraceData {
  conversationId: string;
  depth: number;
  summary: TraceSummary;
  timeline: TimelinePoint[];
  turns: TurnNode[];
  rankings: {
    delta: CulpritRow[];
    amplified: CulpritRow[];
    byTool: AggregatedRow[];
    byTarget: AggregatedRow[];
  };
  anomalies: AnomalyItem[];
  subagents: SubagentSummary[];
}

export interface StepDetailData {
  kind: "tool_call" | "model_step";
  conversationId: string;
  stepIndex: number;
  callIndex?: number;
  resultStepIndex?: number | null;
  toolName?: string;
  category?: string;
  filePath?: string;
  startLine?: number | null;
  endLine?: number | null;
  args?: Record<string, unknown>;
  truncated?: boolean;
  contextOutput?: string;
  contextOutputTotalChars?: number;
  contextOutputTruncatedByViewer?: boolean;
  diskOutput?: string;
  diskOutputTotalBytes?: number;
  spillPath?: string | null;
  model?: string;
  createdAt?: string;
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  content?: string;
  thinking?: string;
}

export interface AppSettings {
  thresholds: {
    contextBombTokens: number;
    contextBombRatio: number;
    cacheMissMaxGapSec: number;
    cacheMissMinPrevCache: number;
    cacheMissMinPrevHitRatio: number;
    cacheMissMinNewInput: number;
    duplicateOverlapRatio: number;
    compactionDropRatio: number;
    imageTokenWeight: number;
  };
  export: {
    redactByDefault: boolean;
    minimalByDefault: boolean;
  };
  ui: {
    pollIntervalMs: number;
    defaultRankingTab: string;
    maxSubagentDepth: number;
  };
}

export interface InspectorSelection {
  conversationId: string;
  stepIndex: number;
  callIndex: number | null;
  toolNode?: ToolCallNode;
  modelNode?: ModelStepNode;
}
