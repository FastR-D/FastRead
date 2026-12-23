import { lazy, memo, Suspense } from 'react'
import type { Components } from 'react-markdown'

export type MarkdownProps = {
  children: string
  math?: boolean
  gfm?: boolean
  components?: Components
}
const Renderer = lazy(() => import('./MarkdownRenderer'))

// Memoized so unchanged content (chat history, reports, notes) is not parsed
// again whenever the surrounding workspace re-renders.
export default memo(function Markdown(props: MarkdownProps) {
  return (
    <Suspense fallback={<div className="break-words whitespace-pre-wrap">{props.children}</div>}>
      <Renderer {...props} />
    </Suspense>
  )
})
