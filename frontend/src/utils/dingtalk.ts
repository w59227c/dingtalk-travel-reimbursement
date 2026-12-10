interface AuthCodeResult {
  code: string
}

interface DingTalkCallbacks {
  corpId: string
  clientId?: string
  success?: (result: AuthCodeResult) => void
  fail?: (error: unknown) => void
}

interface DingTalkBridge {
  ready?: (callback: () => void) => void
  error?: (callback: (error: unknown) => void) => void
  requestAuthCode?: (
    input: DingTalkCallbacks,
  ) => Promise<AuthCodeResult> | AuthCodeResult | void
  downloadFile?: (
    input: NativeDownloadCallbacks,
  ) => Promise<NativeDownloadResult> | NativeDownloadResult | void
  biz?: { file?: { downloadFile?: DingTalkBridge['downloadFile'] } }
  openDocument?: (
    input: NativeOpenCallbacks,
  ) => Promise<Record<string, never>> | Record<string, never> | void
}

const AUTH_CODE_TIMEOUT_MS = 8_000
const DOCUMENT_OPEN_TIMEOUT_MS = 75_000

interface NativeDownloadResult {
  filePath?: string
}

interface NativeDownloadCallbacks {
  url: string
  header: Record<string, string>
  success?: (result: NativeDownloadResult) => void
  fail?: (error: unknown) => void
}

interface NativeOpenCallbacks {
  filePath: string
  fileType: string
  success?: (result: Record<string, never>) => void
  fail?: (error: unknown) => void
}

export interface DingTalkDocumentInput {
  url: string
  headers: Record<string, string>
  fileType: string
  signal?: AbortSignal
  isCurrent?: () => boolean
}

function readableError(error: unknown, fallback = '无法从钉钉获取免登授权码'): Error {
  if (error instanceof Error || error instanceof DOMException) return error
  if (error && typeof error === 'object') {
    const message = 'errorMessage' in error ? error.errorMessage : undefined
    if (typeof message === 'string' && message.trim()) return new Error(message)
  }
  return new Error(fallback)
}

export async function requestDingTalkAuthCode(corpId: string, clientId: string): Promise<string> {
  // Existing sessions and development Mock do not need the large DingTalk SDK.
  // Load it only when a real免登 handshake is actually required.
  return new Promise((resolve, reject) => {
    let settled = false
    let invoked = false
    const succeed = (result: AuthCodeResult) => {
      if (!settled && result?.code) {
        settled = true
        clearTimeout(timeout)
        resolve(result.code)
      }
    }
    const fail = (error: unknown) => {
      if (!settled) {
        settled = true
        clearTimeout(timeout)
        reject(readableError(error))
      }
    }
    const invoke = (bridge: DingTalkBridge) => {
      if (settled || invoked) return
      invoked = true
      const request = bridge.requestAuthCode
      if (!request) {
        fail(new Error('当前钉钉客户端不支持 dd.requestAuthCode，请升级客户端后重试'))
        return
      }
      try {
        const result = request({ corpId, clientId, success: succeed, fail })
        if (result && typeof (result as Promise<AuthCodeResult>).then === 'function') {
          void (result as Promise<AuthCodeResult>).then(succeed, fail)
        } else if (result && 'code' in result) {
          succeed(result)
        }
      } catch (error) {
        fail(error)
      }
    }

    const timeout = setTimeout(
      () => fail(new Error('钉钉免登响应超时，请从公司钉钉工作台重新打开本应用')),
      AUTH_CODE_TIMEOUT_MS,
    )
    // The same deadline includes loading the SDK, its readiness and the call.
    void import('dingtalk-jsapi').then(({ default: dd }) => {
      if (settled) return
      const bridge = dd as unknown as DingTalkBridge
      bridge.error?.(fail)
      if (settled) return
      if (typeof bridge.ready === 'function') bridge.ready(() => invoke(bridge))
      else invoke(bridge)
    }).catch(fail)
  })
}

export async function downloadAndOpenDingTalkDocument(
  input: DingTalkDocumentInput,
): Promise<void> {
  const isCancelled = () => input.signal?.aborted || input.isCurrent?.() === false
  const cancellation = () => new DOMException('已取消原报销文件预览', 'AbortError')
  if (isCancelled()) throw cancellation()
  return new Promise((resolve, reject) => {
    let settled = false
    let invoked = false
    const cleanup = () => {
      clearTimeout(timeout)
      input.signal?.removeEventListener('abort', abort)
    }
    const succeed = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(readableError(error, '钉钉文件预览失败，请升级钉钉后重试'))
    }
    const abort = () => fail(cancellation())
    const inactive = () => {
      if (settled) return true
      if (isCancelled()) { abort(); return true }
      return false
    }
    const invoke = async (bridge: DingTalkBridge) => {
      if (inactive() || invoked) return
      invoked = true
      const downloadFile = bridge.biz?.file?.downloadFile ?? bridge.downloadFile
      if (!downloadFile || !bridge.openDocument) {
        fail(new Error('当前钉钉客户端不支持文件预览，请升级钉钉后重试'))
        return
      }
      try {
        const downloaded = await invokeBridge<NativeDownloadResult>(downloadFile, {
          url: input.url,
          header: input.headers,
        })
        if (inactive()) return
        if (!downloaded.filePath) {
          throw new Error('钉钉未返回已下载文件，请升级钉钉后重试')
        }
        await invokeBridge<Record<string, never>>(bridge.openDocument, {
          filePath: downloaded.filePath,
          fileType: input.fileType,
        })
        if (!inactive()) succeed()
      } catch (error) {
        fail(error)
      }
    }
    const timeout = setTimeout(
      () => fail(new Error('钉钉文件下载超时，请检查网络后重试')),
      DOCUMENT_OPEN_TIMEOUT_MS,
    )
    input.signal?.addEventListener('abort', abort, { once: true })
    if (inactive()) return
    void import('dingtalk-jsapi').then(({ default: dd }) => {
      if (inactive()) return
      const bridge = dd as unknown as DingTalkBridge
      bridge.error?.(fail)
      if (inactive()) return
      if (typeof bridge.ready === 'function') bridge.ready(() => void invoke(bridge))
      else void invoke(bridge)
    }).catch(fail)
  })
}

function invokeBridge<T>(
  method: (input: never) => Promise<T> | T | void,
  input: Record<string, unknown>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false
    const succeed = (result: T) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
    }
    try {
      const result = method({ ...input, success: succeed, fail } as never)
      if (result && typeof (result as Promise<T>).then === 'function') {
        void (result as Promise<T>).then(succeed, fail)
      } else if (result !== undefined) {
        succeed(result as T)
      }
    } catch (error) {
      fail(error)
    }
  })
}
