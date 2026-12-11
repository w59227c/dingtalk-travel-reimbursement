export function reimbursementOptionErrorKind(code: string | null) {
  switch (code) {
    case 'REIMBURSEMENT_COMPANY_OPTION_INVALID':
    case 'REIMBURSEMENT_BUDGET_OPTION_INVALID':
    case 'REIMBURSEMENT_SUBJECT_OPTION_INVALID':
    case 'REIMBURSEMENT_SUBJECT_CATEGORY_CHANGED':
      return 'selection'
    case 'OA_GENERAL_TEMPLATE_NOT_CONFIGURED':
    case 'OA_GENERAL_TEMPLATE_CHANGED':
    case 'OA_GENERAL_TEMPLATE_INVALID':
      return 'general-template'
    case 'OA_TEMPLATE_SCHEMA_CHANGED':
    case 'OA_TEMPLATE_CONFIRMATION_REQUIRED':
      return 'travel-template-review'
    case 'OA_TEMPLATE_NOT_CONFIGURED':
      return 'travel-template-missing'
    case 'OA_TEMPLATE_CONFIGURATION_CHANGED':
      return 'travel-template-changed'
    case 'REIMBURSEMENT_DRAFT_TEMPLATE_CHANGED':
      return 'draft-template-changed'
    case 'DINGTALK_RATE_LIMITED':
    case 'DINGTALK_API_QUOTA_EXCEEDED':
      return 'rate-limit'
    default:
      return undefined
  }
}
