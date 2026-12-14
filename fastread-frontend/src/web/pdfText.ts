// PDF text layers and extracted text may differ in ligatures, hyphenation and whitespace.
export function compactPdfText(value: string) {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u00ad-]+/g, '')
}
