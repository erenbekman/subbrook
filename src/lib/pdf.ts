import type { TextItem } from 'pdfjs-dist/types/src/display/api'
import { findHeader } from './statement'

interface Cell {
  text: string
  start: number
  end: number
}

function sameLine(a: Cell[], b: Cell[]): boolean {
  return a.length === b.length && a.every((cell, i) => cell.text === b[i].text)
}

function pageOverlap(previous: Cell[][], next: Cell[][]): number {
  for (let size = Math.min(previous.length, next.length); size >= 2; size--) {
    const tail = previous.slice(-size)
    if (tail.every((line, i) => sameLine(line, next[i]))) return size
  }
  return 0
}

function alignToHeader(lines: Cell[][]): string[][] {
  const rows = lines.map((line) => line.map((cell) => cell.text))
  const headerRow = findHeader(rows)
  if (headerRow < 0) return rows
  const header = lines[headerRow]
  const distance = (cell: Cell, column: Cell): number =>
    Math.min(
      Math.abs(cell.start - column.start),
      Math.abs(cell.end - column.end),
      Math.abs(cell.start + cell.end - column.start - column.end) / 2,
    )
  return rows.map((row, i) => {
    if (i <= headerRow) return row
    const aligned = header.map(() => '')
    for (const cell of lines[i]) {
      const distances = header.map((column) => distance(cell, column))
      const column = distances.indexOf(Math.min(...distances))
      aligned[column] = aligned[column] ? `${aligned[column]} ${cell.text}` : cell.text
    }
    return aligned
  })
}

export async function pdfRows(buffer: ArrayBuffer): Promise<string[][]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default
  const task = pdfjs.getDocument({ data: new Uint8Array(buffer) })
  const doc = await task.promise
  const pages: Cell[][][] = []
  for (let p = 1; p <= doc.numPages; p++) {
    const content = await (await doc.getPage(p)).getTextContent()
    const items = content.items.filter((i): i is TextItem => 'str' in i && i.str.trim() !== '')
    const lines: { y: number; items: TextItem[] }[] = []
    for (const item of items) {
      const y = item.transform[5]
      let line = lines.find((l) => Math.abs(l.y - y) < 2.5)
      if (!line) lines.push((line = { y, items: [] }))
      line.items.push(item)
    }
    lines.sort((a, b) => b.y - a.y)
    const page = lines.map((line) => {
      line.items.sort((a, b) => a.transform[4] - b.transform[4])
      const cells: Cell[] = []
      for (const item of line.items) {
        const start = item.transform[4]
        const end = start + item.width
        const last = cells[cells.length - 1]
        if (!last || start - last.end > 8) cells.push({ text: item.str.trim(), start, end })
        else {
          last.text += (start - last.end > 1 ? ' ' : '') + item.str.trim()
          last.end = end
        }
      }
      return cells
    })
    pages.push(page)
  }
  await task.destroy()
  const lines = pages.flatMap((page, i) => (i ? page.slice(pageOverlap(pages[i - 1], page)) : page))
  if (!lines.length) throw new Error('This PDF has no text in it (it may be a scan). Export a CSV or Excel file from your bank instead.')
  return alignToHeader(lines)
}
