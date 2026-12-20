import { useEffect, useRef, useState } from 'react'
import { Button, TextField } from '@fastrd/ui-react'
import type { Job } from './Organize'

type Row = Record<string, any>
export type ImportInput = { label: string; url?: string; file?: File; metadata?: Row }
type Item = ImportInput & {
  id: string
  target: string
  metadataModel: string
  origin: 'search' | 'dialog'
  requestKey: string
  job?: Job
  error?: string
}
type Submit = (path: string, body: unknown, key?: string) => Promise<Job>

function pending(job: Job) {
  return job.state === 'queued' || job.state === 'running'
}

export function importStatus(item: Item) {
  const job = item.job
  if (item.error || job?.state === 'failed' || job?.state === 'cancelled') return '失败'
  if (!job) return '正在提交'
  if (job.state === 'needs_attention') return '需要处理'
  if (job.state === 'queued') return '排队中'
  if (job.state === 'running') return '处理中'
  if (job.result?.deduplicated) return '重复跳过'
  if (job.result?.awaiting_file) return '待上传 PDF'
  return '已导入'
}

export function useBatchImport(
  submit: Submit,
  jobs: Job[],
  api: (path: string) => Promise<Job>,
  metadataModel: string
) {
  const [items, setItems] = useState<Item[]>([])
  const locks = useRef(new Set<string>())
  const session = useRef(0)

  function reset() {
    session.current++
    locks.current.clear()
    setItems([])
  }
  async function send(item: Item) {
    if (locks.current.has(item.id)) return
    locks.current.add(item.id)
    try {
      let job: Job
      const [provider_id, model = ''] = item.metadataModel.split('|')
      if (item.file) {
        const data = new FormData()
        data.set('file', item.file)
        data.set('knowledge_id', item.target)
        data.set('provider_id', provider_id)
        data.set('model', model)
        if (item.metadata?.paper_id) data.set('paper_id', item.metadata.paper_id)
        job = await submit('/imports/pdf', data, item.requestKey)
      } else {
        job = await submit(
          '/imports/url',
          {
            ...item.metadata,
            url: item.url,
            knowledge_id: item.target,
            provider_id,
            model,
            allow_metadata_only: true,
          },
          item.requestKey
        )
      }
      setItems(rows => rows.map(row => (row.id === item.id ? { ...row, job } : row)))
    } catch (error) {
      setItems(rows =>
        rows.map(row => (row.id === item.id ? { ...row, error: (error as Error).message } : row))
      )
    } finally {
      locks.current.delete(item.id)
    }
  }
  async function start(inputs: ImportInput[], target: string, origin: Item['origin']) {
    const generation = session.current
    const batch = inputs.map(input => ({
      ...input,
      target,
      origin,
      metadataModel,
      id: crypto.randomUUID(),
      requestKey: crypto.randomUUID(),
    }))
    setItems(rows => [...rows, ...batch])
    for (const item of batch) {
      if (session.current !== generation) break
      await send(item)
    }
  }
  function retry(item: Item) {
    if (locks.current.has(item.id) || importStatus(item) !== '失败') return
    const next = {
      ...item,
      error: undefined,
      job: undefined,
      // Reuse the key if the creation response was lost. A terminal job needs a new attempt.
      requestKey: item.job ? crypto.randomUUID() : item.requestKey,
    }
    setItems(rows => rows.map(row => (row.id === item.id ? next : row)))
    void send(next)
  }
  // The global poll returns only recent jobs. Batches can exceed that page.
  const missing = items
    .flatMap(({ job }) =>
      job && pending(job) && !jobs.some(remote => remote.id === job.id) ? [job.id] : []
    )
    .join(',')
  useEffect(() => {
    let active = true
    if (!missing) return
    async function poll() {
      for (const id of missing.split(',')) {
        if (!active) return
        try {
          const job = await api('/jobs/' + encodeURIComponent(id))
          if (active && !pending(job))
            setItems(rows => rows.map(row => (row.job?.id === id ? { ...row, job } : row)))
        } catch {
          /* Retry with the next poll. */
        }
      }
    }
    void poll()
    const timer = setInterval(poll, 3000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [missing, api])
  useEffect(() => {
    const finished = new Map(jobs.filter(job => !pending(job)).map(job => [job.id, job]))
    if (!finished.size) return
    setItems(rows =>
      rows.some(row => row.job && pending(row.job) && finished.has(row.job.id))
        ? rows.map(row =>
            row.job && pending(row.job) && finished.has(row.job.id)
              ? { ...row, job: finished.get(row.job.id) }
              : row
          )
        : rows
    )
  }, [jobs])
  const live = items.map(row =>
    row.job && pending(row.job)
      ? { ...row, job: jobs.find(job => row.job!.id === job.id) || row.job }
      : row
  )
  return { items: live, start, retry, reset }
}
export type Batch = ReturnType<typeof useBatchImport>

function describeLink(value: string) {
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      return '无效链接'
    const path = decodeURIComponent(url.pathname)
    if (['doi.org', 'dx.doi.org'].includes(url.hostname) && path.startsWith('/10.'))
      return 'DOI ' + path.slice(1)
    if (['arxiv.org', 'www.arxiv.org', 'export.arxiv.org'].includes(url.hostname)) {
      const match = path.match(/^\/(?:pdf|abs)\/(.+?)(?:\.pdf)?\/?$/)
      if (match) return 'arXiv ' + match[1]
    }
    return /\.pdf$/i.test(path) ? 'PDF 文件' : '论文网页 · ' + url.hostname
  } catch {
    return '无效链接'
  }
}

export function ImportProgress({ batch, origin }: { batch: Batch; origin: Item['origin'] }) {
  const items = batch.items.filter(item => item.origin === origin)
  if (!items.length) return null
  const done = items.filter(item => item.error || (item.job && !pending(item.job))).length
  return (
    <section aria-label="导入进度">
      <p role="status">
        已处理 {done} / {items.length} 篇
        {items.some(item => !item.job && !item.error) && ' · 正在提交，请保持页面打开'}
      </p>
      <ul className="grid gap-2">
        {items.map(item => (
          <li key={item.id} className="break-words">
            {item.label} · {importStatus(item)}
            {item.job?.result?.deduplicated && item.job.result.awaiting_file && '（待上传 PDF）'}
            {(item.error || item.job?.error) && <small> · {item.error || item.job?.error}</small>}
            {importStatus(item) === '失败' && (
              <Button variant="quiet" onClick={() => batch.retry(item)}>
                重试
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

export function ImportFields({
  batch,
  target,
  initialUrl = '',
  source = '',
  externalId = '',
  paperId,
  deskPicker = false,
}: {
  batch: Batch
  target: string
  initialUrl?: string
  source?: string
  externalId?: string
  paperId?: string
  deskPicker?: boolean
}) {
  const [text, setText] = useState(initialUrl)
  const [files, setFiles] = useState<File[]>([])
  const picker = useRef<HTMLInputElement>(null)
  const urls = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  function stage(incoming: File[]) {
    if (paperId) {
      if (incoming[0])
        void batch.start(
          [{ file: incoming[0], label: incoming[0].name, metadata: { paper_id: paperId } }],
          target,
          'dialog'
        )
    } else setFiles(current => [...current, ...incoming])
  }
  return (
    <>
      <label className="fastui-field">
        论文链接（每行一个）
        <textarea
          name="url"
          rows={3}
          value={text}
          onChange={e => setText(e.target.value)}
          placeholder="https://arxiv.org/abs/…"
        />
      </label>
      {urls.length > 0 && (
        <ul aria-label="链接预览" className="break-words">
          {urls.map((url, i) => (
            <li key={i}>
              {url} · {describeLink(url)}
            </li>
          ))}
        </ul>
      )}
      <label
        className="fastui-field"
        onDragOver={e => e.preventDefault()}
        onDrop={e => {
          e.preventDefault()
          if (!paperId || e.dataTransfer.files.length === 1) stage(Array.from(e.dataTransfer.files))
        }}
      >
        {paperId ? '为这篇论文补充 PDF' : '选择或拖入多个 PDF'}
        <TextField
          ref={picker}
          className={deskPicker ? 'source-file-input' : undefined}
          type="file"
          aria-label={deskPicker ? '上传资料 PDF' : '上传 PDF'}
          multiple={!paperId}
          accept=".pdf,application/pdf"
          onChange={e => {
            stage(Array.from(e.target.files || []))
            e.target.value = ''
          }}
        />
      </label>
      {deskPicker && (
        <Button variant="secondary" onClick={() => picker.current?.click()}>
          选择 PDF 文件
        </Button>
      )}
      {files.length > 0 && (
        <ul aria-label="文件预览">
          {files.map((file, i) => (
            <li key={i}>
              {file.name}{' '}
              <Button
                variant="quiet"
                onClick={() => setFiles(current => current.filter((_, index) => index !== i))}
              >
                移除
              </Button>
            </li>
          ))}
        </ul>
      )}
      <Button
        disabled={!urls.length && !files.length}
        onClick={() => {
          const inputs = [
            ...urls.map(url => ({
              label: url,
              url,
              metadata:
                url === initialUrl
                  ? {
                      source,
                      external_id: externalId,
                      ...(paperId ? { paper_id: paperId } : {}),
                    }
                  : {},
            })),
            ...files.map(file => ({ label: file.name, file })),
          ]
          void batch.start(inputs, target, 'dialog')
          setText('')
          setFiles([])
        }}
      >
        导入所列论文（{urls.length + files.length}）
      </Button>
      <ImportProgress batch={batch} origin="dialog" />
    </>
  )
}
