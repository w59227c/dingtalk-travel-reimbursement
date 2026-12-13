export interface PreviewPageSize {
  width: number
  height: number
}

export type PreviewPageRenderer = (
  page: number, cssWidth: number, signal: AbortSignal, retry: boolean,
) => Promise<HTMLCanvasElement | Blob>

export class PreviewPageReadError extends Error {}

export function checkPreviewCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('已取消预览', 'AbortError')
}
