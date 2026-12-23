import {
  ActivityRail,
  Alert,
  EmptyState,
  Card,
  Button,
  Checkbox,
  InspectorSection,
  PanelHeader,
  Section,
  Select,
  TextArea,
  TextField,
  Toolbar,
  ListRow,
  StatusBar,
  SegmentedControl,
} from '@fastrd/ui-react'
import { API_BASE } from './urls'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Components } from 'react-markdown'
import ReactMarkdown from './Markdown'
import {
  FileText,
  Plus,
  MessageSquare,
  StickyNote,
  ArrowLeft,
  Check,
  Network,
  BookOpen,
  Files,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Download,
  PanelRightClose,
  PanelRightOpen,
} from 'lucide-react'
import PdfReader from './PdfReader'
import PendingPaper from './PendingPaper'
import ResearchChat, { ResearchMessages } from './ResearchChat'
import { ComposerPrimitive, ThreadPrimitive } from '@assistant-ui/react'
import ReadingStudio from './ReadingStudio'
import type { Evidence, ReadingMode, RepositoryRequest } from './readingModel'
import Neighbors from './Neighbors'
import { PaperTools } from './Knowledge'
import { BulkPaperActions, CollectionSettings } from './LibraryActions'
import { ImportFields } from './BatchImport'
import { AppDialog, WorkbenchSidebar, WorkspaceTabs } from './Chrome'
type Row = Record<string, any>
const NO_SOURCES: Row[] = []
// Chat answers and saved notes are re-rendered on every workspace update; keep
// their Markdown (and KaTeX) output untouched unless the content changes.
const CitedMarkdown = memo(function CitedMarkdown({
  content,
  evidence,
  onLocate,
}: {
  content: string
  evidence?: Row
  onLocate: (ev: Row) => void
}) {
  const sources: Row[] = evidence?.sources || NO_SOURCES
  const linked = useMemo(() => {
    const find = (id: string) =>
      sources.find((r: Row, i: number) => String(r.id || `S${i + 1}`) === id || `S${i + 1}` === id)
    return content.replace(/\[(S?\d+)\]/g, (whole, value) => {
      const id = value.startsWith('S') ? value : `S${value}`
      return find(id) ? `[${value}](#citation-${id})` : whole
    })
  }, [content, sources])
  const components = useMemo<Components>(() => {
    const find = (id: string) =>
      sources.find((r: Row, i: number) => String(r.id || `S${i + 1}`) === id || `S${i + 1}` === id)
    return {
      a: ({ href, children }) => {
        const ev = href?.startsWith('#citation-') ? find(href.slice(10)) : null
        return ev ? (
          <Button
            className="inline-citation inline-flex"
            title={ev.quote || ev.exact_quote}
            onClick={() => onLocate(ev)}
            type="button"
            variant="quiet"
          >
            {children}
          </Button>
        ) : (
          <a href={href} target="_blank" rel="noreferrer" className="fastui-link break-words">
            {children}
          </a>
        )
      },
    }
  }, [sources, onLocate])
  return (
    <ReactMarkdown math gfm components={components}>
      {linked}
    </ReactMarkdown>
  )
})
export default function NotebookDesk({
  target,
  api,
  action,
  jobs,
  providerId,
  model,
  onHome,
  onExternal,
  onSearch,
  importBatch,
}: Row) {
  const scope = target.book_id ? 'book' : 'paper',
    scopeId = target.book_id || target.paper_id
  const { paper_id: targetPaperId, page: targetPage, version: targetVersion } = target
  const [sourcesOpen, setSourcesOpen] = useState(true)
  const [notesOpen, setNotesOpen] = useState(true)
  const [importTarget, setImportTarget] = useState<string>(target.book_id || '')
  const [readingView, setReadingView] = useState('source')
  const [reportHistory, setReportHistory] = useState<Row[]>([])
  const [selectedReportId, setSelectedReportId] = useState('')
  const [reportJob, setReportJob] = useState<Row | null>(null)
  const [excerpt, setExcerpt] = useState<string | null>(null)
  const [savingExcerpt, setSavingExcerpt] = useState(false)
  const mainNoteSaving = useRef(false)
  const [book, setBook] = useState<Row | null>(null),
    [sources, setSources] = useState<Row[]>([])
  const [checked, setChecked] = useState<string[]>([]),
    [filter, setFilter] = useState('')
  const [managingSources, setManagingSources] = useState(false)
  const [managedSources, setManagedSources] = useState<string[]>([])
  const [paper, setPaper] = useState<Row | null>(null),
    [page, setPage] = useState(target.page || 1),
    [version, setVersion] = useState('')
  const [summary, setSummary] = useState(''),
    [pane, setPane] = useState('chat')
  const [conversation, setConversation] = useState(''),
    [messages, setMessages] = useState<Row[]>([])
  const [quote, setQuote] = useState<Row | null>(null),
    [citation, setCitation] = useState<Row | null>(null)
  const draftKey = `desk-question:${scope}:${scopeId}`
  const [question, setQuestion] = useState(() => localStorage.getItem(draftKey) || '')
  const [notes, setNotes] = useState<Row[]>([]),
    [noteId, setNoteId] = useState(''),
    [noteTitle, setNoteTitle] = useState(''),
    [noteText, setNoteText] = useState('')
  const [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false),
    [report, setReport] = useState<Row | null>(null)
  const [adding, setAdding] = useState(false),
    [library, setLibrary] = useState<Row[]>([])
  const [allBooks, setAllBooks] = useState<Row[]>([]),
    [neighborTag, setNeighborTag] = useState(''),
    [matrix, setMatrix] = useState(false)
  const generation = useRef(0),
    initial = useRef(true),
    activePaper = useRef('')
  const revision = jobs.map((j: Row) => `${j.id}:${j.state}`).join(',')
  const messagePath =
    scope === 'book'
      ? `/knowledge-bases/${scopeId}/messages`
      : conversation
        ? `/conversations/${conversation}/messages`
        : ''
  const pending = jobs.find(
    (j: Row) =>
      (scope === 'book'
        ? j.kind === 'knowledge_chat' && j.resource_id === scopeId
        : j.kind === 'chat' && j.resource_id === conversation) &&
      ['queued', 'running'].includes(j.state)
  )
  const lastFailure = jobs.find(
    (j: Row) =>
      (scope === 'book'
        ? j.kind === 'knowledge_chat' && j.resource_id === scopeId
        : j.kind === 'chat' && j.resource_id === conversation) &&
      ['failed', 'needs_attention'].includes(j.state)
  )
  const loadNotes = useCallback(async () => {
    setNotes((await api(`/workspace-notes?scope=${scope}&scope_id=${scopeId}`)).items)
  }, [api, scope, scopeId])
  const open = useCallback(
    async (id: string, location?: Row, preloaded?: Row | null) => {
      const request = ++generation.current
      const p = preloaded && preloaded.id === id ? preloaded : await api(`/papers/${id}`)
      if (request !== generation.current) return
      if (activePaper.current !== id) {
        setReport(null)
        setReportJob(null)
        setSelectedReportId('')
      }
      activePaper.current = id
      setPaper(p)
      setSummary(localStorage.getItem(`notes:${id}`) ?? p.summary)
      localStorage.setItem(`desk-current:${scope}:${scopeId}`, id)
      const v = p.active_version
        ? location?.version_id || location?.document_version_id || p.active_version
        : ''
      setVersion(v)
      const count =
        p.versions.find((item: Row) => item.id === v)?.page_count || p.metadata.page_count || 1
      setPage(
        Math.max(
          1,
          Math.min(
            count,
            location?.page ||
              location?.page_start ||
              Number(localStorage.getItem(`desk-page:${id}`)) ||
              1
          )
        )
      )
      setCitation(
        location ? { quote: location.quote || location.exact_quote, nonce: Date.now() } : null
      )
    },
    [api, scope, scopeId]
  )
  const loadSources = useCallback(async () => {
    // Start loading the paper that will be opened in parallel with the source
    // list so opening a collection does not wait for two round trips.
    const preferred = targetPaperId || localStorage.getItem(`desk-current:${scope}:${scopeId}`)
    const preloaded =
      initial.current && scope === 'book' && preferred
        ? api(`/papers/${preferred}`).catch(() => null)
        : null
    const b = scope === 'book' ? await api(`/knowledge-bases/${scopeId}`) : null
    const list: Row[] = b ? b.papers : [await api(`/papers/${scopeId}`)]
    setBook(b)
    setSources(list)
    setManagedSources(previous => previous.filter(id => list.some(p => p.id === id)))
    const firstLoad = initial.current
    let saved: string[] | null = null
    try {
      const value = JSON.parse(localStorage.getItem(`desk-checked:${scope}:${scopeId}`) || 'null')
      if (Array.isArray(value)) saved = value
    } catch {
      /* A damaged local preference falls back to all sources. */
    }
    setChecked(previous =>
      firstLoad
        ? (saved ?? list.map((p: Row) => p.id)).filter(id => list.some((p: Row) => p.id === id))
        : previous.filter(id => list.some((p: Row) => p.id === id))
    )
    if (initial.current) {
      initial.current = false
      const chosen = list.find((p: Row) => p.id === preferred) || list[0]
      if (chosen) {
        const detail =
          scope === 'paper'
            ? list[0]
            : preloaded && preferred === chosen.id
              ? await preloaded
              : null
        await open(
          chosen.id,
          targetVersion || targetPage ? { version_id: targetVersion, page: targetPage } : undefined,
          detail
        )
      }
    } else if (!list.some(p => p.id === activePaper.current)) {
      if (list.length) await open(list[0].id)
      else {
        ++generation.current
        activePaper.current = ''
        setPaper(null)
        setVersion('')
        setQuote(null)
        setCitation(null)
      }
    }
  }, [api, scope, scopeId, targetPaperId, targetPage, targetVersion, open])
  useEffect(() => {
    void action(async () => {
      const [books, conversation] = await Promise.all([
        api('/knowledge-bases'),
        scope === 'paper' ? api(`/papers/${scopeId}/conversations`, 'POST') : null,
      ])
      setAllBooks(books.items)
      if (conversation) setConversation(conversation.id)
    })
  }, [action, api, scope, scopeId])
  useEffect(() => {
    void action(loadSources)
    void action(loadNotes)
  }, [action, loadSources, loadNotes, revision])
  useEffect(() => {
    if (!messagePath) return
    let stopped = false
    void action(async () => {
      const data = await api(messagePath)
      if (!stopped) setMessages(data.items)
    })
    return () => {
      stopped = true
    }
  }, [action, api, messagePath, revision])
  const paperId = paper?.id
  const activeVersion = version || paper?.active_version
  const attachedVersion = sources.find(source => source.id === paperId)?.active_version
  useEffect(() => {
    if (paperId && !paper?.active_version && attachedVersion) void action(() => open(paperId))
  }, [action, open, paperId, paper?.active_version, attachedVersion])
  useEffect(() => {
    if (!paperId) return
    let dead = false
    void action(async () => {
      const list = await api(`/papers/${paperId}/reports`)
      const history = list.items.filter((r: Row) => r.version_id === activeVersion)
      const r = history.find((r: Row) => r.id === selectedReportId) || history[0]
      const value = r ? await api(`/papers/${paperId}/reports/${r.id}`) : null
      if (!dead) {
        setReport(value)
        setReportHistory(history)
      }
    })
    return () => {
      dead = true
    }
  }, [action, api, revision, paperId, activeVersion, selectedReportId])
  useEffect(() => {
    localStorage.setItem(draftKey, question)
  }, [question, draftKey])
  useEffect(() => {
    if (!initial.current)
      localStorage.setItem(`desk-checked:${scope}:${scopeId}`, JSON.stringify(checked))
  }, [checked, scope, scopeId])
  useEffect(() => {
    if (paperId) localStorage.setItem(`desk-page:${paperId}`, String(page))
  }, [paperId, page])
  async function submit(path: string, body?: unknown) {
    const job = await api(path, 'POST', body, crypto.randomUUID())
    setNotice('处理中…')
    return job
  }
  const openRef = useRef(open)
  openRef.current = open
  const paperRef = useRef<Row | null>(paper)
  paperRef.current = paper
  const locate = useCallback(async (ev: Row) => {
    setReadingView('source')
    await openRef.current(ev.paper_id || paperRef.current?.id, ev)
  }, [])
  const onLocate = useCallback((ev: Row) => void action(() => locate(ev)), [action, locate])
  function references(evidence: Row = {}) {
    return evidence.sources?.map((ev: Row, i: number) => (
      <Button
        key={i}
        className="citation-chip h-auto text-left whitespace-normal"
        title={ev.quote || ev.exact_quote}
        onClick={() => void action(() => locate(ev))}
        type="button"
        variant="quiet"
      >
        [{ev.id || `S${i + 1}`}] {ev.title ? ev.title.slice(0, 32) : '原文'} · 第{' '}
        {ev.page || ev.page_start} 页
      </Button>
    ))
  }
  function markdown(content: string, evidence: Row = {}) {
    return <CitedMarkdown content={content} evidence={evidence} onLocate={onLocate} />
  }
  async function saveAnswer(m: Row) {
    await api('/workspace-notes', 'POST', {
      scope,
      scope_id: scopeId,
      source_message_id: m.id,
      title: '回答笔记 · ' + new Date().toLocaleDateString(),
    })
    await loadNotes()
    setNotice('已保存笔记')
  }
  function capture(value: Row) {
    setReadingView('source')
    setQuote({ ...value, title: paper?.title })
    if (!question.trim()) setQuestion('请解释这段内容。')
    setPane('chat')
    setChecked(ids => (ids.includes(value.paper_id) ? ids : [...ids, value.paper_id]))
    window.setTimeout(
      () => window.document.querySelector<HTMLTextAreaElement>('.desk-composer textarea')?.focus(),
      0
    )
  }
  async function send(input = question) {
    if (!messagePath || busy || pending || !checked.length) return
    if (version !== paper?.active_version) {
      setNotice('历史版本可阅读与摘录；请切换到当前文档版本后继续模型对话。')
      return
    }
    setBusy(true)
    const content = quote
      ? `${input || '请解释这段内容。'}\n\n选中的原文（${String(quote.title || paper?.title).slice(0, 160)}，第 ${quote.page} 页）：\n${String(quote.quote).slice(0, 1500)}`
      : input
    try {
      await submit(messagePath, {
        content,
        provider_id: providerId,
        model,
        ...(scope === 'book' ? { paper_ids: checked } : {}),
      })
      setQuestion('')
      setQuote(null)
      setMessages((await api(messagePath)).items)
      setNotice('')
      return true
    } finally {
      setBusy(false)
    }
  }
  const latestReportJob = jobs.find((j: Row) => j.kind === 'report' && j.resource_id === paperId)
  const currentReportJob =
    (reportJob && jobs.find((j: Row) => j.id === reportJob.id)) || reportJob || latestReportJob
  const reportPending = currentReportJob && ['queued', 'running'].includes(currentReportJob.state)
  async function generateReading(readingMode: ReadingMode, repository?: RepositoryRequest) {
    await action(async () => {
      const job = await submit(`/papers/${paperId}/reports`, {
        provider_id: providerId,
        model,
        reading_mode: readingMode,
        ...(repository ? { repository } : {}),
      })
      setReportJob(job)
      setSelectedReportId('')
    })
  }
  async function appendMainNote(content: string) {
    if (!paper) throw new Error('请先打开论文')
    if (mainNoteSaving.current) throw new Error('上一段笔记正在保存，请稍后追加。')
    const next = [summary.trim(), content.trim()].filter(Boolean).join('\n\n---\n\n')
    if (Array.from(next).length > 10000) throw new Error('主笔记已超过 10000 字，请先整理后保存。')
    mainNoteSaving.current = true
    try {
      await api(`/papers/${paper.id}/summary`, 'PUT', { content: next })
      localStorage.setItem(`notes:${paper.id}`, next)
      if (activePaper.current === paper.id) {
        setSummary(next)
        setPaper(p => (p?.id === paper.id ? { ...p, summary: next } : p))
      }
      setNotice('已追加到主笔记')
    } finally {
      mainNoteSaving.current = false
    }
  }
  function askFromReading(content: string, ev?: Evidence) {
    setNotesOpen(true)
    setReadingView('source')
    setPane('chat')
    setQuestion(content.slice(0, ev ? 3000 : 5000))
    setQuote(
      ev
        ? {
            ...ev,
            quote: ev.exact_quote || ev.quote,
            page: ev.page_start || ev.page,
            title: paper?.title,
          }
        : null
    )
    if (paperId) setChecked(ids => (ids.includes(paperId) ? ids : [...ids, paperId]))
  }
  const notebookNotes = (
    <Section className="desk-saved-notes research-section">
      <PanelHeader className="section-heading">
        <h2 className="fastui-heading m-0 text-base">
          {scope === 'book' ? '知识库笔记' : '保存的笔记'}
        </h2>
        <Button
          className="quiet"
          onClick={() => {
            setNoteId('new')
            setNoteTitle('研究笔记')
            setNoteText(localStorage.getItem(`note-draft:${scopeId}`) || '')
          }}
          type="button"
          variant="quiet"
        >
          <Plus size={14} /> 新建
        </Button>
      </PanelHeader>
      {noteId && (
        <form
          onSubmit={e => {
            e.preventDefault()
            void action(async () => {
              if (noteId === 'new')
                await api('/workspace-notes', 'POST', {
                  scope,
                  scope_id: scopeId,
                  title: noteTitle,
                  content: noteText,
                })
              else
                await api(`/workspace-notes/${noteId}`, 'PUT', {
                  title: noteTitle,
                  content: noteText,
                })
              setNoteId('')
              localStorage.removeItem(`note-draft:${scopeId}`)
              await loadNotes()
              setNotice('笔记已保存')
            })
          }}
          className="grid min-w-0 gap-3"
        >
          <TextField
            aria-label="笔记标题"
            required
            value={noteTitle}
            maxLength={120}
            onChange={e => setNoteTitle(e.target.value)}
            className="w-full"
          />
          <TextArea
            aria-label="笔记正文"
            required
            rows={6}
            value={noteText}
            maxLength={30000}
            onChange={e => {
              setNoteText(e.target.value)
              localStorage.setItem(`note-draft:${scopeId}`, e.target.value)
            }}
            className="w-full"
          />
          <Toolbar className="toolbar" label="操作">
            <Button type="submit" variant="primary">
              保存这条笔记
            </Button>
            <Button type="button" className="quiet" onClick={() => setNoteId('')} variant="quiet">
              取消
            </Button>
          </Toolbar>
        </form>
      )}
      {notes.map(n => (
        <InspectorSection className="saved-note min-w-0" key={n.id} label={n.title}>
          {markdown(n.content, n.evidence)}
          <div className="citation-list flex flex-wrap gap-2">{references(n.evidence)}</div>
          <Toolbar className="toolbar" label="操作">
            <Button
              className="quiet"
              onClick={() => {
                setNoteId(n.id)
                setNoteTitle(n.title)
                setNoteText(n.content)
              }}
              type="button"
              variant="quiet"
            >
              编辑
            </Button>
            <Button
              className="quiet"
              onClick={() => {
                if (window.confirm('删除这条笔记？'))
                  void action(async () => {
                    await api(`/workspace-notes/${n.id}`, 'DELETE')
                    await loadNotes()
                  })
              }}
              type="button"
              variant="quiet"
            >
              删除
            </Button>
          </Toolbar>
        </InspectorSection>
      ))}
      {!notes.length && (
        <p className="desk-muted m-0 text-sm leading-relaxed break-words">暂无笔记</p>
      )}
    </Section>
  )
  const chat = (
    <ResearchChat
      messages={messages}
      running={busy || !!pending}
      disabled={!providerId || !checked.length || version !== paper?.active_version}
      question={question}
      onSend={text => action(() => send(text))}
      renderMessage={m => (
        <Card
          role="article"
          className={`desk-message grid min-w-0 gap-3 p-4 break-words ${m.role}`}
          key={m.id}
        >
          <b>{m.role === 'user' ? '你' : 'FastRead'}</b>
          {markdown(m.content, m.evidence)}
          <div className="citation-list flex flex-wrap gap-2">{references(m.evidence)}</div>
          {m.role === 'assistant' && (
            <div className="reading-answer-actions">
              <Button
                variant="quiet"
                onClick={event => {
                  const selection = window.getSelection()
                  const article = event.currentTarget.closest('[role="article"]')
                  const selected = selection?.toString().trim()
                  setExcerpt(
                    selected &&
                      article?.contains(selection?.anchorNode || null) &&
                      article?.contains(selection?.focusNode || null)
                      ? selected
                      : m.content
                  )
                }}
              >
                <StickyNote size={14} />
                摘录到主笔记
              </Button>
              <Button
                className="save-answer quiet"
                onClick={() => void action(() => saveAnswer(m))}
                type="button"
                variant="quiet"
              >
                {notes.some(n => n.source_message_id === m.id) ? (
                  <>
                    <Check size={14} /> 已存入笔记
                  </>
                ) : (
                  <>
                    <StickyNote size={14} /> 保存为笔记
                  </>
                )}
              </Button>
            </div>
          )}
        </Card>
      )}
    >
      <PanelHeader className="research-panel-heading">
        <h2>对话</h2>
        <span>参考 {checked.length} 篇资料</span>
      </PanelHeader>
      <ThreadPrimitive.Viewport className="chat-history" autoScroll>
        {!messages.length && (
          <div className="chat-welcome grid gap-3">
            <p className="research-empty-copy">选择一个问题，或输入你的研究问题。</p>
            <div className="suggested-questions grid gap-2">
              {[
                '概括核心问题',
                '解释方法并引用原文',
                ...(sources.length > 1 ? ['比较所选论文'] : ['总结实验结论']),
              ].map(q => (
                <Button
                  className="quiet"
                  key={q}
                  onClick={() => setQuestion(q)}
                  type="button"
                  variant="quiet"
                >
                  {q}
                </Button>
              ))}
            </div>
          </div>
        )}
        <ResearchMessages />
        {(busy || pending) && <StatusBar>正在结合所选资料回答…</StatusBar>}
        {lastFailure && !pending && (
          <InspectorSection className="answer-failure" label="有一条回答未完成">
            <p className="m-0 leading-relaxed break-words">{lastFailure.error || '请稍后重试。'}</p>
            <Button
              className="quiet"
              onClick={() => {
                const last = [...messages].reverse().find(m => m.role === 'user')
                if (last) setQuestion(last.content)
              }}
              type="button"
              variant="quiet"
            >
              恢复问题
            </Button>
          </InspectorSection>
        )}
      </ThreadPrimitive.Viewport>
      <ComposerPrimitive.Root className="desk-composer">
        {quote && (
          <blockquote className="fastui-section m-0 max-h-48 overflow-auto p-3 break-words">
            <span>选文 · 第 {quote.page} 页</span>
            <p className="m-0 leading-relaxed break-words">{quote.quote}</p>
            <Button type="button" className="quiet" onClick={() => setQuote(null)} variant="quiet">
              移除选文
            </Button>
          </blockquote>
        )}
        <ComposerPrimitive.Input asChild submitMode="enter" unstable_insertNewlineOnTouchEnter>
          <TextArea
            aria-label="向所选资料提问"
            onChange={e => setQuestion(e.target.value)}
            placeholder={checked.length ? '输入问题，或在 PDF 上选中一段文字…' : '请先勾选左侧资料'}
            maxLength={quote ? 3000 : 5000}
            rows={3}
            className="w-full"
          />
        </ComposerPrimitive.Input>
        <div className="composer-footer flex flex-wrap items-center justify-between gap-2">
          <span>
            {version !== paper?.active_version
              ? '历史版本 · 切换当前版本后可提问'
              : `参考 ${checked.length} 篇资料`}
          </span>
          <ComposerPrimitive.Send asChild>
            <Button
              disabled={
                !providerId ||
                !checked.length ||
                busy ||
                !!pending ||
                version !== paper?.active_version ||
                (!question.trim() && !quote)
              }
              type="submit"
              variant="primary"
            >
              发送
            </Button>
          </ComposerPrimitive.Send>
        </div>
      </ComposerPrimitive.Root>
    </ResearchChat>
  )
  const readingHistory = !!reportHistory.length && (
    <label className="reading-history-label">
      阅读记录
      <Select
        aria-label="阅读记录"
        value={report?.id || ''}
        onChange={e => setSelectedReportId(e.target.value)}
      >
        {reportHistory.map((r, i) => (
          <option key={r.id} value={r.id}>
            {i === 0 ? '最新 · ' : ''}
            {r.created
              ? new Date(r.created * 1000).toLocaleString()
              : `记录 ${reportHistory.length - i}`}
          </option>
        ))}
      </Select>
    </label>
  )
  const reportPanel = (
    <Section className="desk-report research-tool">
      <PanelHeader className="research-panel-heading">
        <h2>阅读报告</h2>
        <Button
          loading={!!reportPending}
          disabled={
            version !== paper?.active_version ||
            !paper ||
            !providerId ||
            jobs.some(
              (j: Row) =>
                j.kind === 'report' &&
                j.resource_id === paper?.id &&
                ['queued', 'running'].includes(j.state)
            )
          }
          onClick={() => void action(() => generateReading('deep'))}
          type="button"
          variant="primary"
        >
          {reportPending ? '生成中…' : report ? '重新生成报告' : '生成阅读报告'}
        </Button>
      </PanelHeader>
      {readingHistory}
      {reportPending && <StatusBar>正在生成阅读报告…</StatusBar>}
      {currentReportJob?.state === 'failed' && (
        <Alert tone="danger">{currentReportJob.error || '报告生成失败，请重试。'}</Alert>
      )}
      {!report && !reportPending && (
        <EmptyState title="暂无阅读报告">生成后可查看关键问题、方法与原文依据。</EmptyState>
      )}
      {report && (
        <>
          {['key_questions', 'process', 'contributions']
            .filter(k => report.content[k]?.length)
            .map(k => (
              <div key={k}>
                <h3 className="fastui-heading m-0 text-sm">
                  {{ key_questions: '关键问题', process: '方法过程', contributions: '主要贡献' }[k]}
                </h3>
                {report.content[k]?.map((r: Row, i: number) => (
                  <Card role="article" key={i} className="research-item">
                    <b>{r.question || r.step || r.title}</b>
                    <ReactMarkdown>{r.answer || r.description || ''}</ReactMarkdown>
                    {r.evidence?.map((ev: Row, j: number) => (
                      <Button
                        key={j}
                        className="citation-chip h-auto text-left whitespace-normal"
                        title={ev.exact_quote}
                        onClick={() =>
                          void action(() => locate({ ...ev, version_id: report.version_id }))
                        }
                        type="button"
                        variant="quiet"
                      >
                        第 {ev.page_start || ev.page} 页 · 查看依据
                      </Button>
                    ))}
                  </Card>
                ))}
              </div>
            ))}
          <a
            href={`${API_BASE}/papers/${paper?.id}/export`}
            download
            className="fastui-link break-words"
          >
            导出报告
          </a>
        </>
      )}
      <Button onClick={() => setReadingView('reading')} variant="quiet">
        <BookOpen size={16} /> 打开阅读导览
      </Button>

      {paper && (
        <InspectorSection label="标签、原理与知识库归属">
          <PaperTools
            paper={paper}
            books={allBooks}
            api={api}
            action={action}
            openPaper={onExternal}
            submitJob={submit}
            providerId={providerId}
            model={model}
            revision={revision}
            onTag={tag => {
              setNeighborTag(tag)
              setPane('neighbors')
            }}
            reload={async () => {
              await loadSources()
              setPaper(await api(`/papers/${paper.id}`))
            }}
          />
        </InspectorSection>
      )}
      {paper && (
        <Toolbar label="论文操作">
          <Button
            variant="danger"
            onClick={() => {
              if (window.confirm('归档这篇论文？可在归档列表恢复。'))
                void action(async () => {
                  await api(`/papers/${paper.id}`, 'DELETE')
                  onHome()
                })
            }}
          >
            归档论文
          </Button>
        </Toolbar>
      )}
    </Section>
  )
  const paneId = `research-${scopeId}-${pane}`
  const filteredSources = sources.filter(p => p.title.toLowerCase().includes(filter.toLowerCase()))
  const sourceSelection = managingSources ? managedSources : checked
  const setSourceSelection = managingSources ? setManagedSources : setChecked
  const paneHeader = (
    <WorkspaceTabs
      equal
      label="研究工具"
      activeId={paneId}
      tabs={(
        [
          ['chat', '对话', MessageSquare],
          ['notes', '笔记', StickyNote],
          ['report', '报告', BookOpen],
          ['neighbors', '近邻', Network],
        ] as const
      ).map(([id, label, Icon]) => ({
        icon: <Icon size={15} />,
        id: `research-${scopeId}-${id}`,
        label,
        controls: `research-panel-${scopeId}`,
      }))}
      onSelect={id => setPane(id.slice(`research-${scopeId}-`.length))}
    />
  )
  const companion =
    pane === 'chat' ? (
      chat
    ) : pane === 'report' ? (
      reportPanel
    ) : paper ? (
      <Neighbors
        key={paper.id + neighborTag}
        initialTag={neighborTag}
        paper={paper}
        api={api}
        action={action}
        openPaper={onExternal}
        submitJob={submit}
        revision={revision}
        pending={jobs.some(
          (j: Row) =>
            j.kind === 'neighbors' &&
            j.resource_id === paper.id &&
            ['queued', 'running'].includes(j.state)
        )}
      />
    ) : null
  return (
    <Section className={`notebook-desk ${sourcesOpen ? '' : 'sources-collapsed'}`}>
      <WorkbenchSidebar
        id="desk-sources"
        label="阅读工作区工具"
        tools={[
          { label: '所有知识库', icon: <ArrowLeft size={20} />, onClick: onHome },
          {
            label: '资料',
            icon: <Files size={20} />,
            active: true,
            onClick: () =>
              document.querySelector<HTMLInputElement>('#desk-sources input[placeholder]')?.focus(),
          },
          { label: '查看关系矩阵', icon: <Network size={20} />, onClick: () => setMatrix(true) },
        ]}
      >
        <div className="desk-sources grid min-w-0 content-start gap-5 p-4">
          <h1 className="fastui-heading m-0 text-base">{book?.name || '论文阅读'}</h1>
          {book && (
            <CollectionSettings api={api} book={book} refresh={loadSources} onDeleted={onHome} />
          )}
          <PanelHeader className="section-heading">
            <h2 className="fastui-heading m-0 text-base">资料</h2>
            {book && (
              <Button
                variant="quiet"
                aria-pressed={managingSources}
                onClick={() => {
                  setManagedSources([])
                  setManagingSources(!managingSources)
                }}
              >
                {managingSources ? '结束管理' : '管理资料'}
              </Button>
            )}
            <Button
              className="quiet"
              onClick={() =>
                void action(async () => {
                  setAdding(true)
                  setLibrary((await api('/papers?limit=100')).items)
                })
              }
              type="button"
              variant="quiet"
            >
              <Plus size={16} /> 添加
            </Button>
          </PanelHeader>
          <TextField
            aria-label="筛选知识库资料"
            placeholder="筛选资料…"
            value={filter}
            onChange={e => setFilter(e.target.value)}
            className="w-full"
          />
          <label className="select-sources fastui-field">
            <Checkbox
              aria-label={managingSources ? '选择全部可见资料' : '选择全部问答参考'}
              checked={
                managingSources
                  ? filteredSources.length > 0 &&
                    filteredSources.every(p => managedSources.includes(p.id))
                  : !!sources.length && checked.length === sources.length
              }
              onChange={e => {
                if (managingSources)
                  setManagedSources(e.target.checked ? filteredSources.map(p => p.id) : [])
                else setChecked(e.target.checked ? sources.map(p => p.id) : [])
              }}
            />
            {managingSources ? '选择可见资料' : '选择全部问答参考'}{' '}
            <span>
              {sourceSelection.length} / {sources.length}
            </span>
          </label>
          <ActivityRail label="知识库资料" className="max-h-64 overflow-auto lg:max-h-none">
            {filteredSources.map(p => (
              <ListRow
                className="desk-source"
                aria-current={paper?.id === p.id ? 'true' : undefined}
                key={p.id}
              >
                <Checkbox
                  aria-label={`${managingSources ? '管理资料' : '问答参考'} ${p.title}`}
                  checked={sourceSelection.includes(p.id)}
                  onChange={e =>
                    setSourceSelection(ids =>
                      e.target.checked ? [...ids, p.id] : ids.filter(id => id !== p.id)
                    )
                  }
                />
                <Button
                  className="h-auto text-left whitespace-normal"
                  aria-pressed={paper?.id === p.id}
                  onClick={() => void action(() => open(p.id))}
                  type="button"
                  variant="navigation"
                >
                  <span>{p.title}</span>
                </Button>
              </ListRow>
            ))}
          </ActivityRail>
          {book && managingSources && (
            <BulkPaperActions
              api={api}
              book={book}
              items={sources.filter(p => managedSources.includes(p.id))}
              refresh={loadSources}
            />
          )}
        </div>
      </WorkbenchSidebar>
      <div className="desk-reading flex min-h-0 min-w-0 flex-col gap-5 p-4 xl:p-5">
        <div className="desk-reading-heading">
          <Button
            variant="icon"
            className="reader-sources-toggle"
            aria-label={sourcesOpen ? '收起资料列表' : '展开资料列表'}
            aria-expanded={sourcesOpen}
            onClick={() => setSourcesOpen(!sourcesOpen)}
          >
            {sourcesOpen ? <PanelLeftClose size={19} /> : <PanelLeftOpen size={19} />}
          </Button>
          <div>
            <span className="reader-breadcrumb">
              论文库 <span>/</span> {book ? book.name : '论文阅读'}
            </span>
            <h2 className="fastui-heading m-0 text-base">{paper?.title || '添加资料，开始阅读'}</h2>
          </div>
          {(!paper || !version) && (
            <Button variant="quiet" onClick={onSearch}>
              <Search size={16} />
              搜索论文
            </Button>
          )}
        </div>
        {paper && version && (
          <Toolbar label="阅读工作区视图" className="reading-view-toolbar">
            <SegmentedControl
              label="阅读视图"
              value={readingView}
              onChange={setReadingView}
              options={[
                { value: 'reading', label: '阅读导览' },
                { value: 'source', label: '原文阅读' },
              ]}
            />

            <Button variant="quiet" onClick={onSearch}>
              <Search size={16} />
              搜索论文
            </Button>
            {paper && (
              <label className="document-version-label">
                <span>文档版本</span>
                <Select
                  aria-label="文档版本"
                  value={version}
                  onChange={e => {
                    setVersion(e.target.value)
                    setReport(null)
                    setReportHistory([])
                    setSelectedReportId('')
                    setPage(1)
                    setCitation(null)
                  }}
                  className="document-version-select"
                >
                  {paper.versions.map((v: Row) => (
                    <option key={v.id} value={v.id}>
                      {new Date(v.created * 1000).toLocaleDateString()}
                      {v.id === paper.active_version ? '（当前）' : ''}
                    </option>
                  ))}
                </Select>
              </label>
            )}
            {paper && (
              <Button
                variant="icon"
                className="document-download"
                aria-label="下载当前文档"
                title="下载当前文档"
                onClick={() => {
                  const link = document.createElement('a')
                  link.href = `${API_BASE}/papers/${paper.id}/file?version=${encodeURIComponent(version)}`
                  link.download = `${paper.title}.pdf`
                  link.click()
                }}
              >
                <Download size={17} />
              </Button>
            )}
            {readingView === 'reading' && readingHistory}
            {readingView === 'source' && (
              <Button
                variant="icon"
                className="research-panel-toggle"
                aria-label={notesOpen ? '收起右侧' : '展开右侧'}
                title={notesOpen ? '收起右侧' : '展开右侧'}
                aria-expanded={notesOpen}
                onClick={() => setNotesOpen(!notesOpen)}
              >
                {notesOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
              </Button>
            )}
          </Toolbar>
        )}
        {paper && !paper.active_version ? (
          <PendingPaper
            key={paper.id}
            metadata={paper.metadata || {}}
            api={api}
            refresh={loadSources}
            upload={file => {
              const data = new FormData()
              data.set('paper_id', paper.id)
              data.set('file', file)
              return api('/imports/pdf', 'POST', data, crypto.randomUUID())
            }}
          />
        ) : paper && readingView === 'reading' ? (
          <ReadingStudio
            key={`${paper.id}:${report?.id || 'new'}`}
            paper={paper as { id: string; title: string; active_version?: string }}
            report={report as Parameters<typeof ReadingStudio>[0]['report']}
            pending={!!reportPending}
            failure={
              currentReportJob && ['failed', 'needs_attention'].includes(currentReportJob.state)
                ? currentReportJob.error || '阅读生成未完成'
                : undefined
            }
            canGenerate={!!providerId && !!paper.active_version && version === paper.active_version}
            onGenerate={generateReading}
            onLocate={ev => void action(() => locate(ev))}
            onAsk={askFromReading}
            onSave={appendMainNote}
          />
        ) : paper ? (
          <PdfReader
            key={paper.id}
            paper={paper}
            version={version}
            page={page}
            setPage={setPage}
            api={api}
            providerId={providerId}
            model={model}
            summary={summary}
            setSummary={setSummary}
            onSaved={s => setPaper(p => (p ? { ...p, summary: s } : p))}
            pane={pane}
            onPane={setPane}
            onQuote={capture}
            citation={citation}
            companion={companion}
            companionHeader={paneHeader}
            panelId={`research-panel-${scopeId}`}
            labelledBy={paneId}
            notebookNotes={notebookNotes}
            notesOpen={notesOpen}
            onNotesOpen={setNotesOpen}
          />
        ) : (
          <div className="desk-empty grid gap-4 p-6">
            <FileText size={40} />
            <h2 className="fastui-heading m-0 text-base">把论文放进来</h2>
            <p className="m-0 leading-relaxed break-words">
              {book?.description || '上传 PDF 或添加已有论文。'}
            </p>
            <Button
              onClick={() =>
                void action(async () => {
                  setAdding(true)
                  setLibrary((await api('/papers?limit=100')).items)
                })
              }
              type="button"
              variant="primary"
            >
              添加资料
            </Button>
          </div>
        )}
        {notice && (
          <StatusBar className="desk-toast">
            {notice}
            <Button className="quiet" onClick={() => setNotice('')} type="button" variant="quiet">
              关闭
            </Button>
          </StatusBar>
        )}
      </div>
      <AppDialog open={excerpt !== null} onClose={() => setExcerpt(null)} title="摘录到主笔记">
        <p>保留选中的回答片段，或编辑后追加到当前论文的主笔记。</p>
        <TextArea
          aria-label="回答摘录"
          rows={8}
          value={excerpt || ''}
          maxLength={30000}
          onChange={e => setExcerpt(e.target.value)}
        />
        <Button
          variant="primary"
          loading={savingExcerpt}
          disabled={!excerpt?.trim() || savingExcerpt}
          onClick={() =>
            void action(async () => {
              setSavingExcerpt(true)
              try {
                await appendMainNote(excerpt || '')
                setExcerpt(null)
              } finally {
                setSavingExcerpt(false)
              }
            })
          }
        >
          追加到主笔记
        </Button>
      </AppDialog>
      <AppDialog open={matrix} onClose={() => setMatrix(false)} title="关系矩阵">
        <p className="desk-muted m-0 text-sm leading-relaxed break-words">
          选择标签以限定问答范围。
        </p>
        <div
          className="matrix-scroll fastui-table-scroll"
          role="region"
          aria-label="论文与标签"
          tabIndex={0}
        >
          <table className="relation-matrix fastui-table w-full">
            <thead>
              <tr>
                <th>论文</th>
                {[...new Set<string>(sources.flatMap(p => p.tags || []))].map(t => (
                  <th key={t}>
                    <Button
                      className="tag"
                      onClick={() => {
                        setChecked(sources.filter(p => p.tags?.includes(t)).map(p => p.id))
                        setMatrix(false)
                        setPane('chat')
                      }}
                      type="button"
                      variant="quiet"
                    >
                      {t}
                    </Button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sources.map(p => (
                <tr key={p.id}>
                  <th>
                    <Button
                      className="quiet"
                      onClick={() => {
                        void action(() => open(p.id))
                        setMatrix(false)
                      }}
                      type="button"
                      variant="quiet"
                    >
                      {p.title}
                    </Button>
                  </th>
                  {[...new Set<string>(sources.flatMap(p => p.tags || []))].map(t => (
                    <td key={t}>{p.tags?.includes(t) ? '●' : '—'}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </AppDialog>
      <AppDialog open={adding} onClose={() => setAdding(false)} title="添加资料" size="md">
        <div className="import-fields">
          <label className="fastui-field">
            目标知识库
            <Select
              aria-label="添加资料目标知识库"
              value={importTarget}
              onChange={e => setImportTarget(e.target.value)}
            >
              <option value="">自动归类</option>
              {allBooks.map(b => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </Select>
          </label>
          <ImportFields batch={importBatch} target={importTarget} deskPicker />
        </div>
        {scope === 'book' && library.some(p => !sources.some(s => s.id === p.id)) && (
          <>
            <h3 className="fastui-heading m-0 text-sm">从资料库添加</h3>
            {library
              .filter(p => !sources.some(s => s.id === p.id))
              .map(p => (
                <Button
                  className="add-existing quiet"
                  key={p.id}
                  onClick={() =>
                    void action(async () => {
                      await api(`/knowledge-bases/${scopeId}/papers`, 'POST', { paper_ids: [p.id] })
                      await loadSources()
                      setChecked(ids => [...new Set([...ids, p.id])])
                      if (!paper) await open(p.id)
                      setAdding(false)
                    })
                  }
                  type="button"
                  variant="quiet"
                >
                  <Plus size={15} />
                  {p.title}
                </Button>
              ))}
          </>
        )}
      </AppDialog>
    </Section>
  )
}
