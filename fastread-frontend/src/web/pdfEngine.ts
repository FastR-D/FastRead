import { assetUrl } from './urls'
let engine: Promise<any> | undefined
export function pdfEngine() {
  const url = new URL(assetUrl('/vendor/pdfjs/pdf.js?v=4.10.38'), window.location.origin).href
  return (engine ||= import(/* @vite-ignore */ url)
    .then(pdf => {
      pdf.GlobalWorkerOptions.workerSrc = assetUrl('/vendor/pdfjs/pdf.worker.js?v=4.10.38')
      return pdf
    })
    .catch(error => {
      engine = undefined
      throw error
    }))
}

// Reopening a paper or switching between 阅读导览 and 原文阅读 remounts the
// reader. Keep the two most recent parsed documents so the PDF does not need
// to be fetched and parsed again; older entries are destroyed when evicted.
const CACHE_LIMIT = 2
const documents = new Map<string, Promise<any>>()
export function openPdfDocument(url: string, options: Record<string, unknown>, fresh = false) {
  if (fresh) {
    const previous = documents.get(url)
    documents.delete(url)
    void previous?.then(doc => doc?.destroy?.()).catch(() => {})
  }
  const cached = documents.get(url)
  if (cached) {
    documents.delete(url)
    documents.set(url, cached)
    return cached
  }
  const promise: Promise<any> = pdfEngine()
    .then(pdf => pdf.getDocument({ url, ...options }).promise)
    .catch(error => {
      if (documents.get(url) === promise) documents.delete(url)
      throw error
    })
  documents.set(url, promise)
  while (documents.size > CACHE_LIMIT) {
    const oldest = documents.keys().next().value as string
    const stale = documents.get(oldest)
    documents.delete(oldest)
    void stale?.then(doc => doc?.destroy?.()).catch(() => {})
  }
  return promise
}
