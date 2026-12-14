import { Button, Toolbar } from '@fastrd/ui-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { compactPdfText } from './pdfText'

export type TranslationAnchor = {
  page: number
  quote: string
  fraction: number
  occurrence: number
}
export type TranslationSegment = {
  id: number
  page: number
  source: string
  zh: string
  occurrence?: number
}
type Translation = {
  state: string
  segments?: TranslationSegment[]
  result?: { translated: number; total: number }
  error?: string
}
type Props = {
  path: string
  api: (path: string, method?: string, body?: unknown, key?: string) => Promise<Translation>
  providerId?: string
  model?: string
  anchor: TranslationAnchor
  page: number
  pageCount: number
  setPage: (page: number) => void
  onSource: (passage?: TranslationSegment) => void
}

export default function TranslationPane({
  path,
  api,
  providerId,
  model,
  anchor,
  page,
  pageCount,
  setPage,
  onSource,
}: Props) {
  const [data, setData] = useState<Translation | null>(null)
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [reload, setReload] = useState(0)
  const body = useRef<HTMLDivElement>(null)
  const initialTop = useRef(0)
  const pending = data?.state === 'running' || data?.state === 'queued'
  useEffect(() => {
    let stopped = false
    let timer: number
    async function read() {
      try {
        const next = await api(path)
        if (stopped) return
        setData(next)
        setError('')
        if (['running', 'queued'].includes(next.state)) timer = window.setTimeout(read, 1600)
      } catch (e) {
        if (!stopped) setError((e as Error).message)
      }
    }
    void read()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [api, path, reload])

  const segments = useMemo(() => {
    const seen = new Map<string, number>()
    return (data?.segments || [])
      .filter(s => s.page === page)
      .map(s => {
        const key = compactPdfText(s.source)
        const occurrence = seen.get(key) || 0
        seen.set(key, occurrence + 1)
        return { ...s, occurrence }
      })
  }, [data?.segments, page])
  const quote = page === anchor.page ? compactPdfText(anchor.quote) : ''
  const targets = useMemo(() => {
    if (!quote) return []
    const texts = segments.map(s => compactPdfText(s.source))
    const pageText = texts.join('')
    let start = pageText.indexOf(quote)
    for (let i = 0; i < anchor.occurrence && start >= 0; i++) {
      start = pageText.indexOf(quote, start + quote.length)
    }
    if (start < 0) return []
    let offset = 0
    return segments.filter((_, i) => {
      const from = offset
      offset += texts[i].length
      return offset > start && from < start + quote.length
    })
  }, [segments, quote, anchor.occurrence])
  const target = targets[0]
  useLayoutEffect(() => {
    if (!body.current) return
    if (target) {
      body.current
        .querySelector(`[data-segment="${target.id}"]`)
        ?.scrollIntoView({ block: 'nearest' })
    } else {
      body.current.scrollTop =
        page === anchor.page ? Math.max(0, anchor.fraction) * body.current.scrollHeight : 0
    }
    initialTop.current = body.current.scrollTop
  }, [page, anchor, target, segments])
  function back() {
    if (!body.current || !segments.length) return onSource()
    if (page === anchor.page && Math.abs(body.current.scrollTop - initialTop.current) < 1)
      return onSource()
    const top = body.current.getBoundingClientRect().top
    const visible = Array.from(body.current.querySelectorAll<HTMLElement>('[data-segment]')).find(
      el => el.getBoundingClientRect().bottom > top + 12
    )
    onSource(segments.find(s => s.id === Number(visible?.dataset.segment)))
  }
  async function generate() {
    setSubmitting(true)
    setError('')
    try {
      const next = await api(path, 'POST', { provider_id: providerId, model }, crypto.randomUUID())
      setData(next)
      setReload(n => n + 1)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSubmitting(false)
    }
  }
  function followSelection(segment: TranslationSegment, paragraph: HTMLElement) {
    const selected = window.getSelection()
    if (
      selected &&
      !selected.isCollapsed &&
      paragraph.contains(selected.anchorNode) &&
      paragraph.contains(selected.focusNode)
    ) {
      onSource(segment)
    }
  }
  return (
    <section
      className="translation-pane"
      aria-label="全文中文译文"
      onKeyDown={e => e.stopPropagation()}
    >
      <Toolbar label="译文阅读工具" className="shrink-0">
        <Button variant="quiet" onClick={back}>
          返回英文原文
        </Button>
        <Button variant="quiet" disabled={page <= 1} onClick={() => setPage(page - 1)}>
          上一页
        </Button>
        <span>
          第 {page} / {pageCount} 页
        </span>
        <Button variant="quiet" disabled={page >= pageCount} onClick={() => setPage(page + 1)}>
          下一页
        </Button>
      </Toolbar>
      <div className="translation-body" ref={body}>
        {error && (
          <p role="alert">
            {error}{' '}
            <Button variant="quiet" onClick={() => setReload(n => n + 1)}>
              重新加载
            </Button>
          </p>
        )}
        {!data && !error && <p role="status">正在读取译文…</p>}
        {pending && (
          <p role="status">
            正在生成全文译文…
            {data?.result && ` 已翻译 ${data.result.translated} / ${data.result.total} 段`}
          </p>
        )}
        {data && !pending && data.state !== 'succeeded' && (
          <>
            {data.error && <p role="alert">{data.error}</p>}
            <p>
              {providerId
                ? `使用 ${model} 翻译全文，完成后可在中英文段落之间定位。`
                : '请先在模型设置中配置模型。'}
            </p>
            <Button
              variant="primary"
              disabled={!providerId || submitting}
              onClick={() => void generate()}
            >
              {data.state === 'new' ? '生成全文中文译文' : '继续生成全文译文'}
            </Button>
          </>
        )}
        {data?.state === 'succeeded' && !segments.length && <p>本页没有可翻译的文字。</p>}
        {data?.state === 'succeeded' && quote && !target && (
          <p role="status">已定位到对应页，当前版面未能匹配所选原文。</p>
        )}
        {segments.map(segment => (
          <article
            key={segment.id}
            data-segment={segment.id}
            data-selected={targets.includes(segment)}
          >
            <p
              lang="zh-CN"
              onPointerUp={e => followSelection(segment, e.currentTarget)}
              onKeyUp={e => followSelection(segment, e.currentTarget)}
            >
              {segment.zh}
            </p>
            <Button variant="quiet" onClick={() => onSource(segment)}>
              定位英文原文
            </Button>
          </article>
        ))}
      </div>
    </section>
  )
}
