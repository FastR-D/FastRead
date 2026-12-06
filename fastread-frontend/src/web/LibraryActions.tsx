import { useState } from 'react'
import { Button, TextArea, Toolbar } from '@fastrd/ui-react'
import { AppDialog } from './Chrome'

type Row = Record<string, any>
type Api = (path: string, method?: string, body?: unknown) => Promise<any>
type Operation = 'archive' | 'restore' | 'remove' | 'delete'
const labels: Record<Operation, string> = {
  archive: '归档',
  restore: '恢复到资料库',
  remove: '移出当前知识库',
  delete: '从论文库删除',
}

export function BulkPaperActions({
  items,
  archived,
  book,
  api,
  refresh,
}: {
  items: Row[]
  archived?: boolean
  book?: Row | null
  api: Api
  refresh: () => Promise<unknown>
}) {
  const [pending, setPending] = useState<{
    operation: Operation
    items: Row[]
    bookId?: string
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const [completed, setCompleted] = useState(0)
  const [started, setStarted] = useState(false)
  const [failures, setFailures] = useState<{ item: Row; error: string }[]>([])
  const [refreshError, setRefreshError] = useState('')
  function confirm(operation: Operation) {
    setPending({ operation, items: [...items], bookId: book?.id })
    setStarted(false)
    setCompleted(0)
    setFailures([])
    setRefreshError('')
  }
  async function loadChanges() {
    try {
      await refresh()
      setRefreshError('')
    } catch (error) {
      setRefreshError((error as Error).message)
    }
  }
  async function run(remaining: Row[]) {
    if (!pending || busy) return
    setBusy(true)
    setStarted(true)
    try {
      for (const item of remaining) {
        try {
          const paper = `/papers/${item.id}`
          switch (pending.operation) {
            case 'restore':
              await api(paper + '/restore', 'POST')
              break
            case 'archive':
              await api(paper, 'DELETE')
              break
            case 'remove':
              await api(`/knowledge-bases/${pending.bookId}/papers/${item.id}`, 'DELETE')
              break
            case 'delete':
              await api(paper + '/permanent', 'DELETE')
              break
          }
          setFailures(old => old.filter(f => f.item.id !== item.id))
          setCompleted(n => n + 1)
        } catch (error) {
          setFailures(old => [
            ...old.filter(f => f.item.id !== item.id),
            { item, error: (error as Error).message },
          ])
        }
      }
      await loadChanges()
    } finally {
      setBusy(false)
    }
  }
  const collections = new Set(
    pending?.items.flatMap(item => (item.knowledge_bases || []).map((b: Row) => b.name as string))
  )
  return (
    <>
      {items.length > 0 && (
        <Toolbar label="管理所选论文" className="selection-bar">
          <Button variant="quiet" onClick={() => confirm(archived ? 'restore' : 'archive')}>
            {archived ? '恢复所选论文' : '归档所选论文'}
          </Button>
          {book && (
            <Button variant="quiet" onClick={() => confirm('remove')}>
              移出当前知识库
            </Button>
          )}
          <Button variant="danger" onClick={() => confirm('delete')}>
            从论文库删除
          </Button>
        </Toolbar>
      )}
      <AppDialog
        open={!!pending}
        title={pending ? labels[pending.operation] : ''}
        onClose={() => {
          if (!busy) setPending(null)
        }}
      >
        {pending && (
          <>
            <p>已选择 {pending.items.length} 篇论文。</p>
            {pending.operation === 'delete' && (
              <p>
                将永久删除这些论文的全部 PDF
                版本、笔记、批注、对话和报告，并移除所有知识库中的成员关系。
                {collections.size > 0 && ` 涉及知识库：${[...collections].join('、')}。`}
                此操作无法撤销。
              </p>
            )}
            {pending.operation === 'remove' && (
              <p>仅解除与「{book?.name}」的关联。论文、笔记及其他知识库中的引用均保留。</p>
            )}
            {pending.operation === 'archive' && (
              <p>所选论文将从默认列表收起，可在归档论文中恢复。</p>
            )}
            {started && (
              <p role="status">
                已完成 {completed} / {pending.items.length} 篇{busy ? '，处理中…' : ''}
              </p>
            )}
            {failures.map(f => (
              <p key={f.item.id} role="alert">
                {f.item.title}：{f.error}{' '}
                <Button variant="quiet" disabled={busy} onClick={() => void run([f.item])}>
                  重试此项
                </Button>
              </p>
            ))}
            {refreshError && (
              <p role="alert">
                列表刷新失败：{refreshError}{' '}
                <Button variant="quiet" onClick={() => void loadChanges()}>
                  刷新列表
                </Button>
              </p>
            )}
            <Toolbar label="确认批量操作">
              <Button variant="quiet" disabled={busy} onClick={() => setPending(null)}>
                {started ? '关闭' : '取消'}
              </Button>
              {!started && (
                <Button
                  variant={pending.operation === 'delete' ? 'danger' : 'primary'}
                  onClick={() => void run(pending.items)}
                >
                  确认{labels[pending.operation]}
                </Button>
              )}
              {!busy && failures.length > 1 && (
                <Button onClick={() => void run(failures.map(f => f.item))}>重试失败项</Button>
              )}
            </Toolbar>
          </>
        )}
      </AppDialog>
    </>
  )
}

export function CollectionSettings({
  book,
  api,
  refresh,
  onDeleted,
}: {
  book: Row
  api: Api
  refresh: () => Promise<unknown>
  onDeleted: () => void
}) {
  const [mode, setMode] = useState<'edit' | 'delete' | null>(null)
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  function open(next: 'edit' | 'delete') {
    setDescription(book.description || '')
    setError('')
    setMode(next)
  }
  async function submit() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      if (mode === 'delete') {
        await api(`/knowledge-bases/${book.id}`, 'DELETE')
        onDeleted()
      } else {
        await api(`/knowledge-bases/${book.id}`, 'PATCH', { description })
        await refresh()
      }
      setMode(null)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      {book.description && <p className="reading-muted">{book.description}</p>}
      <Toolbar label="知识库管理">
        <Button variant="quiet" onClick={() => open('edit')}>
          编辑描述
        </Button>
        <Button variant="quiet" onClick={() => open('delete')}>
          删除知识库
        </Button>
      </Toolbar>
      <AppDialog
        title={mode === 'delete' ? '删除知识库' : '编辑知识库描述'}
        open={!!mode}
        onClose={() => {
          if (!busy) setMode(null)
        }}
      >
        {mode === 'delete' ? (
          <p>
            将删除「{book.name}」及其 {book.member_count ?? book.papers.length}{' '}
            篇论文的成员关系，并删除本库的对话和知识库笔记。论文原文、论文笔记及其他知识库中的引用均保留。
          </p>
        ) : (
          <label className="fastui-field">
            关注的问题
            <TextArea
              maxLength={1000}
              value={description}
              onChange={e => setDescription(e.target.value)}
            />
          </label>
        )}
        {error && <p role="alert">{error}</p>}
        <Toolbar label="确认知识库操作">
          <Button variant="quiet" disabled={busy} onClick={() => setMode(null)}>
            取消
          </Button>
          <Button
            variant={mode === 'delete' ? 'danger' : 'primary'}
            disabled={busy}
            onClick={() => void submit()}
          >
            {mode === 'delete' ? '确认删除知识库' : '保存描述'}
          </Button>
        </Toolbar>
      </AppDialog>
    </>
  )
}
