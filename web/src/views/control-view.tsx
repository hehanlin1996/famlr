import type { ReactElement } from 'react'
import type { PluginPanelDto } from '../../../src/shared/web-contract.ts'
import type { TranslateFunction } from '../i18n.ts'
import type { OverviewData, PolicyConfig, PolicyVersion, SourceInfo } from '../types.ts'
import { useEffect, useState } from 'react'
import { WebPluginPanelsResponseSchema } from '../../../src/shared/web-contract.ts'
import { apiFetch } from '../api.ts'

interface ControlViewProperties {
  overview: OverviewData
  t: TranslateFunction
  onRefresh: () => Promise<void>
  onToast: (message: string) => void
}

const WORKER_COUNTS = [1, 2, 3, 4, 6, 8]
const DRIVER_OPTIONS = ['claude', 'codex', 'agy', 'traex', 'pi', 'dsh']
const ACCEPT_MODES = ['off', 'observe', 'auto']

function PolicyPanel(properties: Readonly<{
  revision: number
  config: PolicyConfig
  previousVersion: PolicyVersion | undefined
  t: TranslateFunction
  onUpdatePolicy: (patch: Record<string, unknown>) => void
  onRollback: (revision: number) => void
}>): ReactElement {
  const { revision, config, previousVersion, t, onUpdatePolicy, onRollback } = properties
  return (
    <div className="panel">
      <div className="layer-title">{t('control.policyTitle', { rev: revision })}</div>
      <div className="setting-row">
        <span>{t('control.maxWorkers')}</span>
        <select className="select-clean" id="ctrl-max-workers" value={String(config.maxWorkers ?? 3)} onChange={event => onUpdatePolicy({ maxWorkers: Number(event.target.value) })}>
          {WORKER_COUNTS.map(n => <option key={n} value={n}>{n}</option>)}
        </select>
      </div>
      <div className="setting-row">
        <span>{t('control.mainDriver')}</span>
        <select className="select-clean" id="ctrl-main-driver" value={config.defaultMainDriver ?? 'claude'} onChange={event => onUpdatePolicy({ defaultMainDriver: event.target.value })}>
          {DRIVER_OPTIONS.map(d => <option key={d} value={d}>{d}</option>)}
        </select>
      </div>
      <div className="setting-row">
        <span>{t('control.executorDriver')}</span>
        <select className="select-clean" id="ctrl-driver" value={config.defaultExecutorDriver ?? 'claude'} onChange={event => onUpdatePolicy({ defaultExecutorDriver: event.target.value })}>
          {DRIVER_OPTIONS.map(d => <option key={d} value={d}>{d}</option>)}
        </select>
      </div>
      <div className="setting-row">
        <span>{t('control.acceptMode')}</span>
        <select className="select-clean" id="ctrl-accept-mode" value={config.acceptMode ?? 'off'} onChange={event => onUpdatePolicy({ acceptMode: event.target.value })}>
          {ACCEPT_MODES.map(m => <option key={m} value={m}>{m}</option>)}
        </select>
      </div>
      {previousVersion && (
        <div className="setting-row">
          <span>{t('control.rollback')}</span>
          <button className="btn btn-sm" id="ctrl-rollback-btn" type="button" onClick={() => onRollback(previousVersion.revision)}>
            {t('control.rollbackBtn', { rev: previousVersion.revision })}
          </button>
        </div>
      )}
    </div>
  )
}

const INK_3_VAR = 'var(--ink-3)'
const MUTED_TEXT_STYLE = { color: INK_3_VAR } as const
const INK_2_VAR = 'var(--ink-2)'

function SourcesPanel(properties: Readonly<{
  sources: SourceInfo[]
  t: TranslateFunction
  onToggleSource: (id: string) => void
}>): ReactElement {
  const { sources, t, onToggleSource } = properties
  return (
    <div className="panel">
      <div className="layer-title">{t('control.sourcesTitle')}</div>
      {sources.map(source => (
        <div key={source.id} className="setting-row">
          <span>
            <strong>{source.id}</strong>
            {' '}
            <span style={MUTED_TEXT_STYLE}>{`(${source.kind})`}</span>
          </span>
          <button className="btn btn-sm" type="button" onClick={() => onToggleSource(source.id)}>
            {t(source.enabled ? 'control.enabled' : 'control.disabled')}
          </button>
        </div>
      ))}
      {sources.every(source => source.id !== 'local') && (
        <div className="setting-row">
          <span>
            <strong>local</strong>
            {' '}
            <span style={MUTED_TEXT_STYLE}>(CLI &amp; Web)</span>
          </span>
          <span style={{ color: 'var(--sage)' }}>{t('control.builtin')}</span>
        </div>
      )}
    </div>
  )
}

function PluginPanelsSection(properties: Readonly<{
  panels: PluginPanelDto[]
}>): ReactElement | null {
  const { panels } = properties
  if (panels.length === 0) {
    return null
  }
  return (
    <>
      {panels.map(panel => (
        <div key={`${panel.pluginId}:${panel.id}`} className="panel">
          <div className="layer-title">{panel.title}</div>
          {panel.payload.kind === 'cards' && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
              {panel.payload.items.map(item => (
                <div key={item.label} style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--bg-soft)' }}>
                  <div style={{ fontSize: 11, color: INK_3_VAR }}>{item.label}</div>
                  <div style={{ fontSize: 14, fontWeight: 600 }}>{item.value}</div>
                  {item.detail !== undefined && <div style={{ fontSize: 11, color: INK_2_VAR }}>{item.detail}</div>}
                </div>
              ))}
            </div>
          )}
          {panel.payload.kind === 'list' && (
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {panel.payload.items.map(line => (
                <li key={line} style={{ fontSize: 13 }}>{line}</li>
              ))}
            </ul>
          )}
          {panel.payload.kind === 'markdown' && (
            <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 13 }}>{panel.payload.content}</pre>
          )}
        </div>
      ))}
    </>
  )
}

export function ControlView(properties: Readonly<ControlViewProperties>): ReactElement {
  const { overview, t, onRefresh, onToast } = properties
  const { policy, versions, sources } = overview
  const config = policy?.value ?? {}
  const rev = policy?.revision ?? 0
  const previousVersion = versions.policy.find(v => v.revision < rev)
  const [pluginPanels, setPluginPanels] = useState<PluginPanelDto[]>([])

  useEffect(() => {
    let isCancelled = false
    void apiFetch('/api/plugins/panels', undefined, WebPluginPanelsResponseSchema)
      .then((response) => {
        if (!isCancelled) {
          setPluginPanels(response.panels)
        }
      })
      .catch(() => {
        if (!isCancelled) {
          setPluginPanels([])
        }
      })
    return () => {
      isCancelled = true
    }
  }, [rev, sources.length])

  const postAction = (url: string, body: string, message: string): void => {
    void apiFetch(url, { method: 'POST', body })
      .then(async () => {
        onToast(message)
        await onRefresh()
      })
      .catch((error: unknown) => onToast(error instanceof Error ? error.message : String(error)))
  }

  return (
    <section className="view active" id="view-control">
      <PolicyPanel
        revision={rev}
        config={config}
        previousVersion={previousVersion}
        t={t}
        onUpdatePolicy={patch => postAction('/api/policy', JSON.stringify(patch), t('toast.policyUpdated'))}
        onRollback={revision => postAction('/api/policy/rollback', JSON.stringify({ revision }), t('toast.policyRolledBack', { rev: revision }))}
      />
      <SourcesPanel
        sources={sources}
        t={t}
        onToggleSource={id => postAction(`/api/sources/${encodeURIComponent(id)}/toggle`, '{}', t('toast.sourceToggled', { id }))}
      />
      <PluginPanelsSection panels={pluginPanels} />
    </section>
  )
}
