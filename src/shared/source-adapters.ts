export interface SourceScopeResolution {
  listened: boolean
  observed: boolean
  row?: string
  reason?: string
}

export interface SourcePromptContribution {
  renderPromptSummary: (source: { id: string, enabled: boolean, config: Record<string, unknown> }) => string[]
}

export interface SourcePolicyAdapter extends Partial<SourcePromptContribution> {
  sourceId: string
  resolveScope?: (
    source: { enabled: boolean, config: Record<string, unknown> },
    meta?: Record<string, unknown>,
  ) => SourceScopeResolution
  isOwner?: (
    actorId: string,
    sourceConfig: Record<string, unknown>,
    globalOwnerId: string,
  ) => boolean
}

const sourceAdapters = new Map<string, SourcePolicyAdapter>()

/**
 * Registers or replaces a source policy/prompt adapter by `sourceId`.
 */
export function registerSourceAdapter(adapter: SourcePolicyAdapter): void {
  sourceAdapters.set(adapter.sourceId, adapter)
}

/**
 * Returns the registered adapter for `sourceId`, if any.
 */
export function getSourceAdapter(sourceId: string): SourcePolicyAdapter | undefined {
  return sourceAdapters.get(sourceId)
}

/**
 * Renders prompt summary lines contributed by all enabled registered source adapters.
 */
export function renderSourcePromptSummary(
  source: { id: string, enabled: boolean, config: Record<string, unknown> },
): string[] {
  if (!source.enabled) {
    return []
  }
  return getSourceAdapter(source.id)?.renderPromptSummary?.(source) ?? []
}
