import adobeGb1UnicodeUrl from 'pdfjs-dist/cmaps/Adobe-GB1-UCS2.bcmap?url'
import gbkEncodingUrl from 'pdfjs-dist/cmaps/GBK-EUC-H.bcmap?url'
import uniGbEncodingUrl from 'pdfjs-dist/cmaps/UniGB-UCS2-H.bcmap?url'
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
import { ensurePromiseWithResolvers } from '@/utils/pdfRuntime'
import { checkPreviewCancelled } from './continuousPreview'

// Digital invoices can reference these maps without embedding them in the PDF.
const invoiceCharacterMaps = new Map([
  ['GBK-EUC-H', gbkEncodingUrl], ['UniGB-UCS2-H', uniGbEncodingUrl], ['Adobe-GB1-UCS2', adobeGb1UnicodeUrl],
])

type RenderTask = { promise: Promise<void>; cancel: () => void }
type PdfViewport = { width: number; height: number }
export type PdfPage = {
  getViewport: (input: { scale: number }) => PdfViewport
  render: (input: {
    canvas: HTMLCanvasElement
    canvasContext: CanvasRenderingContext2D
    viewport: PdfViewport
  }) => RenderTask
}
export type PdfDocument = {
  numPages: number
  getPage: (number: number) => Promise<PdfPage>
  destroy: () => Promise<void>
}
export type LoadingTask = { promise: Promise<PdfDocument>; destroy: () => Promise<void> }
export type CharacterMapStatus = { failed: boolean }

export async function openClientPdf(source: Blob, signal: AbortSignal, characterMaps: CharacterMapStatus): Promise<LoadingTask> {
  ensurePromiseWithResolvers()
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  checkPreviewCancelled(signal)
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl
  const data = new Uint8Array(await source.arrayBuffer())
  checkPreviewCancelled(signal)
  return pdfjs.getDocument({
    data,
    isEvalSupported: false,
    useWorkerFetch: false,
    CMapReaderFactory: class {
      async fetch({ name }: { name: string }) {
        try {
          const url = invoiceCharacterMaps.get(name)
          if (!url) throw new Error('Unsupported PDF character map')
          const response = await fetch(url)
          if (!response.ok) throw new Error('PDF character map unavailable')
          return { cMapData: new Uint8Array(await response.arrayBuffer()), isCompressed: true }
        } catch (error) {
          characterMaps.failed = true
          throw error
        }
      }
    },
  }) as unknown as LoadingTask
}
