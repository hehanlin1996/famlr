export type ReasonCode
  = | 'filtered_empty'
    | 'filtered_duplicate'
    | 'filtered_non_owner'
    | 'filtered_policy'
    | 'filtered_quiet_hours'
    | 'filtered_observe_only'
    | 'filtered_scope'
    | 'filtered_not_human'
    | 'filtered_not_listed'
    | 'filtered_no_mention'
    | 'filtered_admission_ignored'
    | 'inferred_cannot_reply'
    | 'stop_not_explicit'
    | 'no_rule_matched'
    | 'policy_changed'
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
