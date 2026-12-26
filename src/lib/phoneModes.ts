/// NovaConnect's mode pill, answered for NovaDesk: what one task's modes are and
/// what changing one means. The phone draws whatever is listed (the same shape
/// NovaCode answers with), so a new mode here needs no app release.
///
/// Approvals are one choice (the phone's hand button): Manual, Accept edits, Plan
/// or Auto, the same four as the composer's. Entering Plan keeps its conditions.
import type { ApprovalMode } from './approval.ts'
import { COMPRESSION_MODES, fitLevel, levelsFor, type Compression, type CompressionLevel, type CompressionMode } from './compression.ts'
import { CREW, crewRoles, type CrewMode } from './crew.ts'

type Option = { id: string; label: string; detail: string }
export type PhoneMode = {
  id: string; label: string; detail: string; scope: 'session' | 'computer'
  value: boolean | string; options?: Option[]; locked?: string
}
export type ModeState = {
  approvalMode: ApprovalMode
  compression: Compression
  crew?: CrewMode
  council: boolean
  /// The harness the task runs in: only Codex enforces a read-only sandbox.
  agent: string
  /// This task is running, and whether anything at all is.
  busy: boolean
  anyBusy: boolean
}
export type ModePatch = {
  preferences?: { approvalMode?: ApprovalMode; compression?: Compression }
  chat?: { crew?: CrewMode; council?: boolean }
}

function noPlanReason({ agent, crew, anyBusy }: ModeState): string | undefined {
  return agent !== 'codex' ? 'Plan mode needs a Codex task: only Codex enforces read-only.'
    : crew ? 'Plan mode is for a single agent. Set Agent personality to None first.'
    : anyBusy ? 'Stop the running tasks before entering Plan mode.' : undefined
}

export function phoneModes(state: ModeState): PhoneMode[] {
  const { approvalMode, compression, crew, council, busy } = state
  const plan = approvalMode === 'plan'
  const noPlan = noPlanReason(state)
  const working = busy ? 'This task is working. Change this when the turn ends.' : undefined
  const modes: PhoneMode[] = [
    { id: 'crew', label: 'Agent personality', detail: 'Who works on this task.', scope: 'session', value: crew ?? 'none', locked: working,
      options: [{ id: 'none', label: 'None', detail: 'The chosen agent and model.' },
        ...crewRoles.map((role) => ({ id: role, label: CREW[role].name, detail: CREW[role].title })),
        { id: 'team', label: 'Team', detail: 'Nova coordinates Serena, Ralph, Nora and Bambi.' }] },
    { id: 'council', label: 'Council', detail: 'Reviewers must approve the team’s work before it reports.', scope: 'session', value: council, locked: working },
    // Leaving Plan mode is always possible; entering it has conditions (changeMode).
    { id: 'approval', label: 'Permissions', detail: 'How the agent asks before it acts.', scope: 'computer', value: approvalMode,
      options: [
        { id: 'standard', label: 'Manual', detail: 'Always ask before making changes.' },
        { id: 'acceptEdits', label: 'Accept edits', detail: 'Automatically accept file edits. Commands still ask.' },
        { id: 'plan', label: 'Plan', detail: (!plan && noPlan) || 'Codex investigates read-only and edits nothing.' },
        { id: 'fullAccess', label: 'Auto', detail: 'Approve tools and plans automatically.' },
      ] },
    { id: 'lite', label: 'Lite Mode', detail: 'Shorter replies that use fewer tokens.', scope: 'computer', value: compression.mode,
      options: COMPRESSION_MODES.map(({ id, label, detail }) => ({ id, label, detail })) },
  ]
  if (compression.mode !== 'off') {
    modes.push({ id: 'strength', label: 'Lite strength', detail: 'How far Lite Mode goes.', scope: 'computer', value: compression.level,
      options: levelsFor(compression.mode).map(({ id, label, detail }) => ({ id, label, detail })) })
  }
  return modes
}

/// What setting one mode changes. Throws the reason when it may not be changed.
export function changeMode(state: ModeState, id: unknown, value: unknown): ModePatch {
  const mode = phoneModes(state).find((entry) => entry.id === id)
  if (!mode) throw new Error('That mode is not available for this task.')
  const allowed = mode.options ? mode.options.some((option) => option.id === value) : typeof value === 'boolean'
  if (!allowed) throw new Error(`${mode.label} has no such setting.`)
  if (value === mode.value) return {}
  if (mode.locked) throw new Error(mode.locked)
  if (mode.id === 'approval' && value === 'plan' && noPlanReason(state)) throw new Error(noPlanReason(state))
  // A team or a personality cannot run in Plan mode, so choosing one leaves it (as the composer does).
  const leavePlan = state.approvalMode === 'plan' ? { preferences: { approvalMode: 'standard' as const } } : {}
  switch (mode.id) {
    case 'approval': return { preferences: { approvalMode: value as ApprovalMode } }
    case 'lite': return { preferences: { compression: { mode: value as CompressionMode, level: fitLevel(value as CompressionMode, state.compression.level) } } }
    case 'strength': return { preferences: { compression: { ...state.compression, level: value as CompressionLevel } } }
    case 'crew': return value === 'none' ? { chat: { crew: undefined } } : { ...leavePlan, chat: { crew: value as CrewMode } }
    // Council needs a team to lead and review, so turning it on starts one.
    default: return value ? { ...leavePlan, chat: { council: true, crew: 'team' } } : { chat: { council: false } }
  }
}
