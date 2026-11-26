export type ReasonCode
  = | 'filtered_empty'
    | 'filtered_duplicate'
    | 'filtered_non_owner'
    | 'filtered_policy'
    | 'filtered_quiet_hours'
    | 'filtered_observe_only'
    | 'matched_rule'
    | 'direct_reply'
    | 'accepted'
    | 'would_accept'
    | 'stopped'
    | 'ignored'
    | 'unavailable'
    | 'followup_owner'
    | 'context_only'
    | 'handback'
    | 'paused'
    | 'timeout'
    | 'other'

export interface Reason {
  code: ReasonCode
  detail?: string
  ruleId?: string
}
