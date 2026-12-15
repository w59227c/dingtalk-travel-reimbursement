import { ElMessageBox } from 'element-plus'

export const PROCESS_CODE_MAX_LENGTH = 128
export const PROCESS_CODE_FORMAT_ERROR = `只能包含字母、数字、下划线和连字符，最多 ${PROCESS_CODE_MAX_LENGTH} 个字符`

export function isValidProcessCode(code: string): boolean {
  return code.length <= PROCESS_CODE_MAX_LENGTH && /^[A-Za-z0-9_-]+$/.test(code)
}

export async function confirmTemplateReload(): Promise<boolean> {
  try {
    await ElMessageBox.confirm('重新加载会替换本页尚未保存的模板配置，是否继续？', '重新加载目录', {
      type: 'warning', confirmButtonText: '重新加载', cancelButtonText: '取消',
      showClose: false, closeOnClickModal: false,
    })
    return true
  } catch {
    return false
  }
}
