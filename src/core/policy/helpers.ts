import type { PolicyConfig, SourceRecord } from '../../store/policy.ts'
import type { AdmissionCellName } from '../domain/model.ts'
import type { ScopeResolution } from '../domain/ports.ts'
import { getSourceAdapter } from '../../shared/source-adapters.ts'

export const DEFAULT_ADMISSION_ROW: AdmissionRowFallback = {
  listedUnaddressed: 'inferred',
  unlistedAddressed: 'ignore',
  unlistedUnaddressed: 'ignore',
}

export type AdmissionChoice = 'explicit' | 'inferred' | 'ignore'

interface AdmissionRowFallback {
  listedUnaddressed: AdmissionChoice
  unlistedAddressed: AdmissionChoice
  unlistedUnaddressed: AdmissionChoice
}

export function resolveSourceScope(
  sources: ReadonlyMap<string, SourceRecord>,
  source: string,
  meta?: Record<string, unknown>,
): ScopeResolution {
  const rec = sources.get(source)
  if (!rec || !rec.enabled) {
    return { listened: false, observed: false, reason: 'source_disabled' }
  }
  const adapter = getSourceAdapter(source)
  if (adapter?.resolveScope) {
    return adapter.resolveScope(rec, meta)
  }
  return { listened: true, observed: true, row: 'default' }
}

export function lookupAdmissionCell(options: {
  policy: PolicyConfig
  source: string
  rowKey: string | undefined
  cell: AdmissionCellName
}): AdmissionChoice {
  const { policy, source, rowKey, cell } = options
  const admission = policy.sourcePolicies[source]?.admission
  const row = (rowKey === undefined ? undefined : admission?.[rowKey])
    ?? admission?.default
    ?? DEFAULT_ADMISSION_ROW
  return row[cell]
}
