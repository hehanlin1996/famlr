import type { ReactElement } from 'react'
import type { TranslateFunction } from '../i18n.ts'
import type { LogTarget } from '../types.ts'
import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from '../api.ts'

interface LogsViewProperties {
  t: TranslateFunction
  onToast: (message: string) => void
}

const LOG_TARGETS: LogTarget[] = ['daemon', 'feishu', 'cron']

export function LogsView(properties: Readonly<LogsViewProperties>): ReactElement {
  const { t, onToast } = properties
  const [target, setTarget] = useState<LogTarget>('daemon')
  const [content, setContent] = useState('')

  const loadLogs = useCallback(async (nextTarget: LogTarget): Promise<void> => {
    const data = await apiFetch<{ content?: string }>(`/api/logs?target=${encodeURIComponent(nextTarget)}&lines=150`)
    setContent(data.content ?? '')
  }, [])

  useEffect(() => {
    void loadLogs(target).catch((error: unknown) => {
      onToast(error instanceof Error ? error.message : String(error))
    })
  }, [target, loadLogs, onToast])

  return (
    <section className="view active" id="view-logs">
      <div className="panel logs-panel">
        <div className="panel-hdr">
          <div className="pills" id="log-target-pills">
            {LOG_TARGETS.map(item => (
              <button
                key={item}
                className={target === item ? 'pill active' : 'pill'}
                type="button"
                onClick={() => setTarget(item)}
              >
                {item}
              </button>
            ))}
          </div>
          <button
            className="btn btn-sm"
            id="logs-refresh-btn"
            type="button"
            onClick={() => { void loadLogs(target).catch((error: unknown) => onToast(error instanceof Error ? error.message : String(error))) }}
          >
            {t('logs.refresh')}
          </button>
        </div>
        <pre id="logs-pre">{content === '' ? t('logs.empty') : content}</pre>
      </div>
    </section>
  )
}
