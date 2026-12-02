export const TicketWorkerState = {
  Progress: 'progress',
  Waiting: 'waiting',
  Attention: 'attention',
  Ready: 'ready',
  Blocked: 'blocked',
  Failed: 'failed',
  Dropped: 'dropped',
} as const
export type TicketWorkerStateValue = (typeof TicketWorkerState)[keyof typeof TicketWorkerState]

export const TicketDeliveryMode = {
  EngineAuto: 'engine_auto',
  MainReview: 'main_review',
} as const
export type TicketDeliveryModeValue = (typeof TicketDeliveryMode)[keyof typeof TicketDeliveryMode]

export const HandbackScopeRelation = {
  HandbackToMain: 'handback_to_main',
  IgnoreUnrelated: 'ignore_unrelated',
} as const
export type HandbackScopeRelationValue = (typeof HandbackScopeRelation)[keyof typeof HandbackScopeRelation]

export const GoalStatusValue = {
  Active: 'active',
  Paused: 'paused',
  Achieved: 'achieved',
  Cancelled: 'cancelled',
} as const
export type GoalStatusType = (typeof GoalStatusValue)[keyof typeof GoalStatusValue]

export const SourceKind = {
  Interval: 'interval',
  Stream: 'stream',
  Webhook: 'webhook',
  OnDemand: 'on_demand',
} as const
export type SourceKindValue = (typeof SourceKind)[keyof typeof SourceKind]

export const SourceMode = {
  Off: 'off',
  Observe: 'observe',
  Auto: 'auto',
} as const
export type SourceModeValue = (typeof SourceMode)[keyof typeof SourceMode]

export const CronJobKind = {
  Cron: 'cron',
  At: 'at',
  Heartbeat: 'heartbeat',
} as const
export type CronJobKindValue = (typeof CronJobKind)[keyof typeof CronJobKind]

export const CronJobStatus = {
  Pending: 'pending',
  Completed: 'completed',
  Expired: 'expired',
} as const
export type CronJobStatusValue = (typeof CronJobStatus)[keyof typeof CronJobStatus]

export const AgentPaneStateValue = {
  Idle: 'idle',
  Working: 'working',
  Blocked: 'blocked',
  Done: 'done',
  Missing: 'missing',
  Unknown: 'unknown',
} as const
export type AgentPaneStateKind = (typeof AgentPaneStateValue)[keyof typeof AgentPaneStateValue]

export const EffectState = {
  Waiting: 'waiting',
  Running: 'running',
  Done: 'done',
  Dead: 'dead',
} as const
export type EffectStateValue = (typeof EffectState)[keyof typeof EffectState]

export const OutboxStatusValue = {
  Pending: 'pending',
  Sending: 'sending',
  Sent: 'sent',
  Failed: 'failed',
  Gone: 'gone',
} as const
export type OutboxStatusKind = (typeof OutboxStatusValue)[keyof typeof OutboxStatusValue]

export const DriverKindValue = {
  Claude: 'claude',
  Codex: 'codex',
  Agy: 'agy',
  Traex: 'traex',
  Pi: 'pi',
  Dsh: 'dsh',
} as const
export type DriverKindName = (typeof DriverKindValue)[keyof typeof DriverKindValue]

export const TerminalHostKind = {
  Herdr: 'herdr',
  Tmux: 'tmux',
} as const
export type TerminalHostKindValue = (typeof TerminalHostKind)[keyof typeof TerminalHostKind]

export const WebViewIdValue = {
  Board: 'board',
  Inbox: 'inbox',
  Goals: 'goals',
  Chat: 'chat',
  Terminals: 'terminals',
  Wiki: 'wiki',
  Control: 'control',
  Logs: 'logs',
} as const
export type WebViewIdKind = (typeof WebViewIdValue)[keyof typeof WebViewIdValue]

export const BuiltinSourceId = {
  Feishu: 'feishu',
  Cron: 'cron',
  Local: 'local',
  Telemetry: 'telemetry',
} as const
export type BuiltinSourceIdValue = (typeof BuiltinSourceId)[keyof typeof BuiltinSourceId]

export const DecisionKindValue = {
  DirectReply: 'direct_reply',
  Accept: 'accept',
  Stop: 'stop',
  Ignore: 'ignore',
  Unavailable: 'unavailable',
} as const
export type DecisionKindName = (typeof DecisionKindValue)[keyof typeof DecisionKindValue]

export const ApprovalModeValue = {
  Auto: 'auto',
  RequireApproval: 'require_approval',
} as const
export type ApprovalModeKind = (typeof ApprovalModeValue)[keyof typeof ApprovalModeValue]
