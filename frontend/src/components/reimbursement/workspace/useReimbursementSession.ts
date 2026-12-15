import type { ReimbursementStep } from './useReimbursementViewport'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useReimbursementWorkspaceReader } from '@/components/reimbursement/useReimbursementWorkspaceReader'
import { useAuthStore } from '@/stores/auth'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import type { Department } from '@/types/auth'
import type { ReimbursementRelatedApprovalSelection } from '@/types/reimbursements'

export function reimbursementDepartments(departments: Department[]): Department[] {
  const names = new Set<string>()
  return departments.flatMap((department) => {
    const name = department.name.trim()
    if (!name || name.startsWith('其他') || names.has(name)) return []
    names.add(name)
    return [{ id: department.id, name }]
  })
}

/** One mounted form owns its identity generation and the workspace reads started under it. */
export function useReimbursementSession() {
  const auth = useAuthStore()
  const drafts = useReimbursementDraftStore()
  const submission = useReimbursementSubmissionStore()

  const generalScopeOptions = computed(() => drafts.reimbursementKind === 'general' ? { kind: 'general' as const } : {})
  const sessionGeneration = ref(0)
  const historyOrigin = ref<{
    draftId?: string
    mobileStep: ReimbursementStep
    pendingApproval: ReimbursementRelatedApprovalSelection | null
  } | null>(null)
  let closed = false
  const isGeneral = computed(() => (historyOrigin.value ? drafts.currentDraft?.kind : drafts.reimbursementKind) === 'general')
  const selectableDepartments = computed(() => reimbursementDepartments(auth.session?.departments ?? []))
  const trackedSubmission = computed(() => Boolean(drafts.currentDraft
    && submission.activeDraftId === drafts.currentDraft.id
    && (submission.submission || submission.submitting || submission.idempotencyKey)))
  const reimbursementSubject = computed(() => JSON.stringify([
    auth.session?.operator?.userId, auth.session?.user.userId,
  ]))
  const hasReimbursementLogin = computed(() => auth.status === 'authenticated' || auth.status === 'department_required')

  function sessionIdentity(): string {
    const user = auth.session?.user.userId
    return ['authenticated', 'department_required'].includes(auth.status) && user
      ? JSON.stringify([user, auth.session?.operator?.userId, auth.session?.csrfToken, drafts.reimbursementKind]) : ''
  }

  function sessionScope(): string {
    // In-flight writes can still settle after navigation with the same Pinia identity.
    if (closed) return ''
    const identity = sessionIdentity()
    return identity ? `${sessionGeneration.value}:${identity}` : ''
  }

  // Revisions can advance during a save. Guard the owner and the document here,
  // and let each caller check the revision promised by its particular operation.
  function isCurrentDraft(scope: string, draftId: string | undefined): boolean {
    return Boolean(scope && draftId && scope === sessionScope() && draftId === drafts.currentDraft?.id)
  }

  function historyScope(): string {
    if (closed) return ''
    const session = auth.session
    return hasReimbursementLogin.value && session ? JSON.stringify([
      sessionGeneration.value, session.operator?.userId ?? session.user.userId, session.csrfToken,
    ]) : ''
  }

  // Increment synchronously even for A -> B -> A within one tick. The asynchronous
  // view callbacks use this opaque scope, independently of store request guards.
  watch(sessionIdentity, () => { sessionGeneration.value++ }, { flush: 'sync' })
  const workspaceReader = useReimbursementWorkspaceReader({
    scope: sessionScope,
    request: () => ({ reimbursementContext: auth.session?.reimbursementContext ?? null, ...generalScopeOptions.value }),
    drafts,
  })

  function isDisposed(): boolean { return closed }
  onBeforeUnmount(() => {
    closed = true
    workspaceReader.invalidate()
  })

  return {
    sessionScope, historyScope, isCurrentDraft, isDisposed, isGeneral, reimbursementSubject, hasReimbursementLogin,
    historyOrigin, selectableDepartments, trackedSubmission, workspaceReader, generalScopeOptions,
  }
}

export type ReimbursementSession = ReturnType<typeof useReimbursementSession>
