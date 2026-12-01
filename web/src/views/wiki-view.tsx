import type { ReactElement } from 'react'
import type { TranslateFunction } from '../i18n.ts'
import { useCallback, useEffect, useState } from 'react'
import { WebWikiFileReadResponseSchema, WebWikiListResponseSchema } from '../../../src/shared/web-contract.ts'
import { apiFetch } from '../api.ts'

interface WikiViewProperties {
  t: TranslateFunction
  onToast: (message: string) => void
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function WikiFileList(properties: Readonly<{
  files: string[]
  activePath: string | null
  t: TranslateFunction
  onSelect: (filePath: string) => void
}>): ReactElement {
  const { files, activePath, t, onSelect } = properties
  return (
    <div id="wiki-list">
      {files.length === 0
        ? <div className="empty-note">{t('wiki.empty')}</div>
        : files.map(file => (
            <div
              key={file}
              className={file === activePath ? 'wiki-item active' : 'wiki-item'}
              onClick={() => onSelect(file)}
            >
              {file}
            </div>
          ))}
    </div>
  )
}

export function WikiView(properties: Readonly<WikiViewProperties>): ReactElement {
  const { t, onToast } = properties
  const [files, setFiles] = useState<string[]>([])
  const [activePath, setActivePath] = useState<string | null>(null)
  const [content, setContent] = useState('')

  const loadFile = useCallback(async (filePath: string): Promise<void> => {
    setActivePath(filePath)
    const data = await apiFetch(`/api/wiki/file?path=${encodeURIComponent(filePath)}`, undefined, WebWikiFileReadResponseSchema)
    setContent(data.content)
  }, [])

  useEffect(() => {
    void apiFetch('/api/wiki', undefined, WebWikiListResponseSchema)
      .then(async (data) => {
        const list = data.files
        setFiles(list)
        if (list.length === 0) {
          setActivePath(null)
          setContent('')
          return
        }
        const nextPath = activePath !== null && list.includes(activePath) ? activePath : list[0]
        await loadFile(nextPath)
      })
      .catch((error: unknown) => onToast(toErrorMessage(error)))
  }, [activePath, loadFile, onToast])

  const handleSave = (): void => {
    if (activePath === null || activePath === '') {
      return
    }
    void apiFetch('/api/wiki/file', {
      method: 'PUT',
      body: JSON.stringify({ path: activePath, content }),
    })
      .then(() => onToast(t('toast.wikiSaved', { path: activePath })))
      .catch((error: unknown) => onToast(toErrorMessage(error)))
  }

  return (
    <section className="view active" id="view-wiki">
      <div className="wiki-grid">
        <WikiFileList
          files={files}
          activePath={activePath}
          t={t}
          onSelect={(file) => { void loadFile(file).catch((error: unknown) => onToast(toErrorMessage(error))) }}
        />
        <div className="panel wiki-panel">
          <div className="panel-hdr">
            <strong id="wiki-name">{activePath ?? '-'}</strong>
            <button className="btn btn-terra btn-sm" id="wiki-save-btn" type="button" onClick={handleSave}>{t('wiki.save')}</button>
          </div>
          <textarea className="code-ta" id="wiki-editor" value={content} onChange={event => setContent(event.target.value)} />
        </div>
      </div>
    </section>
  )
}
