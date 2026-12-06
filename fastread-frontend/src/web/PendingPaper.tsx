import { Alert, Section, TextField } from '@fastrd/ui-react'
import { useEffect, useState } from 'react'

type Job = { id: string; state: string; error?: string }
type Metadata = {
  authors?: string[]
  year?: string | number
  venue?: string
  doi?: string
  abstract?: string
}

export default function PendingPaper({
  metadata,
  api,
  refresh,
  upload,
}: {
  metadata: Metadata
  api: (path: string) => Promise<Job>
  refresh: () => Promise<void>
  upload: (file: File) => Promise<Job>
}) {
  const [sending, setSending] = useState(false)
  const [job, setJob] = useState<Job>()
  const [error, setError] = useState('')
  const jobId = job?.id
  const processing = job && ['queued', 'running', 'succeeded'].includes(job.state)
  const failed = job && ['failed', 'needs_attention', 'cancelled'].includes(job.state)
  useEffect(() => {
    if (!jobId || !processing) return
    const path = '/jobs/' + encodeURIComponent(jobId)
    let cancelled = false
    let timer: number
    async function check() {
      try {
        const result = await api(path)
        if (cancelled) return
        if (result.state === 'succeeded') await refresh()
        if (cancelled) return
        setError('')
        setJob(result)
        if (!['queued', 'running'].includes(result.state)) return
      } catch (err) {
        if (cancelled) return
        setError((err as Error).message)
      }
      timer = window.setTimeout(check, 2500)
    }
    void check()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [api, jobId, processing, refresh])

  return (
    <Section className="grid content-start gap-3 overflow-auto p-5" aria-label="论文题录">
      <h3 className="fastui-heading m-0 text-base">尚未上传 PDF</h3>
      <p>
        {[metadata.authors?.join(' · '), metadata.venue, metadata.year].filter(Boolean).join(' · ')}
      </p>
      {metadata.doi && <p>DOI {metadata.doi}</p>}
      {metadata.abstract && <p>{metadata.abstract}</p>}
      <label className="fastui-field">
        上传这篇论文的 PDF
        <TextField
          type="file"
          accept="application/pdf,.pdf"
          disabled={sending || processing}
          onChange={async e => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (!file) return
            setSending(true)
            setError('')
            setJob(undefined)
            try {
              setJob(await upload(file))
            } catch (err) {
              setError((err as Error).message)
            } finally {
              setSending(false)
            }
          }}
        />
      </label>
      {(sending || processing) && <p role="status">{sending ? '正在上传…' : '正在处理 PDF…'}</p>}
      {(error || failed) && (
        <Alert tone="danger">{error || job?.error || 'PDF 导入未完成，请重新选择文件。'}</Alert>
      )}
    </Section>
  )
}
