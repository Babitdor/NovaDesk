import { AttachmentMenu, type AttachmentKind } from './AttachmentMenu'
import { AttachmentChip } from './AttachmentChip'
import { SketchDialog } from './SketchDialog'
import { PersonalityPicker } from './PersonalityPicker'
import { ApprovalPicker } from './ApprovalPicker'
import { CompressionPicker } from './CompressionPicker'
import { CouncilPanel } from './CouncilPanel'
import { NovaConnectPanel } from './NovaConnect'
import type { CouncilSettings } from '../lib/council'
import type { Compression } from '../lib/compression'
import type { ApprovalMode } from '../lib/approval'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'

import type { SlashCommand } from '../lib/slash'
import { AGENTS, type AgentId, type ModelSelection, type Preferences } from '../lib/settings'
import { AgentMark } from './AgentMark'
import { ModelPicker } from './ModelPicker'
import { CREW, addressedCrew, crewTargets, type CrewMode, type CrewRole } from '../lib/crew'
import { CrewPortrait } from './CrewPortrait'
import { VOICE_SHORTCUT_LABEL, MicRecorder, voiceInstalled, voiceTranscribe, voiceTranscribeService } from '../lib/voice'
import { errorText, pickAttachments, pickAttachmentFolder } from '../lib/ipc'
import { loadDrafts, saveDraft } from '../lib/drafts'
import { attachmentPrompt, isSketch, type Attachment, type AttachmentRequest } from '../lib/attachments'

type Props = {
  chatId: string
  commands: SlashCommand[]
  busy: boolean
  disabled: boolean
  agent: AgentId
  model?: string
  effort?: string
  recentModels: ModelSelection[]
  configuredModels: Preferences['models']
  onSelectModel: (selection: ModelSelection, role?: CrewRole) => void
  crewModels: Preferences['crew']
  hasHistory: boolean
  work: string
  waiting: boolean
  obscured: boolean
  crew?: CrewMode
  onCrew: (mode?: CrewMode) => void
  onConfigureCrew: () => void
  /// Council gates a @team run behind reviewers; its panel holds the switch and the defaults.
  council: boolean
  councilSettings: CouncilSettings
  onCouncil: (on: boolean) => void
  onCouncilSettings: (patch: Partial<CouncilSettings>) => void
  usage?: { input: number; output: number }
  workspace: string | null
  workspaceRoot: string | null
  attachmentRequest: AttachmentRequest | null
  onBrowseFiles: () => void
  voice: Preferences['voice']
  onOpenVoice: () => void
  /// "Keep unsent drafts": the store is only touched while the preference is on.
  keepDrafts: boolean
  approvalMode: ApprovalMode
  onApprovalMode: (mode: ApprovalMode) => void
  compression: Compression
  onCompression: (compression: Compression) => void
  /// While a turn runs: 'live' injects text into it, 'queue' holds it until the
  /// turn ends (the harness cannot take input mid-turn), 'none' sends nothing.
  steering: 'live' | 'queue' | 'none'
  onSteer: (text: string) => Promise<boolean>
  /// Starts the prompt as a background task: it keeps running while the user
  /// works in another task. Alt+Enter, or the button beside Send.
  onSendBackground: (prompt: string) => boolean
  backgroundDisabled: boolean
  /// NovaConnect: whether paired devices follow this task.
  novaLinked: boolean
  onNovaLink: (on: boolean) => void
  onOpenConnections: () => void
  onSend: (prompt: string) => boolean
  onStop: () => void
}

export function Composer({
  chatId, commands, busy, disabled, agent, model, effort, recentModels, configuredModels, onSelectModel, crewModels,
  hasHistory, work, waiting, obscured, crew, onCrew, onConfigureCrew, council, councilSettings, onCouncil, onCouncilSettings, usage, workspace, workspaceRoot, attachmentRequest, onBrowseFiles, voice,
  onOpenVoice, keepDrafts, approvalMode, onApprovalMode, compression, onCompression, steering, onSteer, onSendBackground, backgroundDisabled, novaLinked, onNovaLink, onOpenConnections, onSend, onStop,
}: Props) {
  const composer = useRef<HTMLDivElement>(null)
  const modelButton = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const menuId = useId()
  const modelId = useId()
  const [drafts, setDrafts] = useState<Record<string, string>>(() => keepDrafts ? loadDrafts() : {})
  const draftsRef = useRef(drafts)
  const currentChat = useRef(chatId)
  useLayoutEffect(() => { currentChat.current = chatId }, [chatId])
  const [menu, setMenu] = useState<{ chat: string; kind: 'slash' | 'mention'; highlighted: number } | null>(null)
  const [modelMenu, setModelMenu] = useState<string | null>(null)
  if (modelMenu && (modelMenu !== chatId || obscured || busy)) setModelMenu(null)
  const modelOpen = modelMenu === chatId
  const backend = AGENTS[agent]?.name ?? agent
  const [teamModelRole, setTeamModelRole] = useState<CrewRole>('nova')
  const modelRole = crew === 'team' ? teamModelRole : crew
  const crewModel = modelRole ? crewModels[modelRole] : undefined
  const pickerAgent = modelRole ? crewModel?.agent ?? 'nova' : agent
  const pickerModel = modelRole ? crewModel?.model : model
  const pickerEffort = modelRole ? crewModel?.effort : effort
  const pickerName = AGENTS[pickerAgent].name
  const recipient = crew === 'team' ? 'the team' : crew ? CREW[crew].name : backend
  const draft = drafts[chatId] ?? ''
  const slash = /^\/([a-z0-9_?:-]*)$/i.exec(draft.trimStart())
  const mention = /^@([a-z]*)$/i.exec(draft.trimStart())
  const mentionMenu = menu?.kind === 'mention'
  const options = mentionMenu ? crewTargets.filter((role) => role.startsWith(mention?.[1].toLowerCase() ?? ''))
    .map((role) => ({ name: role, description: role === 'team' ? 'Coordinate all four personalities' : CREW[role].title,
      role, surface: undefined }))
    : commands.filter(({ name }) => !slash || name.startsWith(slash[1].toLowerCase()))
  const menuOpen = menu?.chat === chatId
  const highlighted = menuOpen && menu.highlighted < options.length ? menu.highlighted : -1
  const optionId = (index: number) => `${menuId}-${index}`
  /// The draft store is a mirror of this state, never its source: clearing the
  /// composer writes an empty draft, which deletes the entry.
  const setDraftFor = useCallback((target: string, text: string) => {
    if (keepDrafts) saveDraft(target, text)
    draftsRef.current = { ...draftsRef.current, [target]: text }
    setDrafts(draftsRef.current)
  }, [keepDrafts])
  const setDraft = (text: string) => setDraftFor(chatId, text)
  const appendDraft = (text: string) => {
    const current = draftsRef.current[chatId] ?? ''
    setDraftFor(chatId, current.trim() ? current.trimEnd() + ' ' + text : text)
  }
  /// Attachments live beside the draft, not inside it: the chips above the input
  /// are this list, and `attachmentPrompt` folds them back into the text at the
  /// moment it is sent. The draft store keeps text only, so a kept draft comes
  /// back without its chips.
  const [attached, setAttached] = useState<Record<string, Attachment[]>>({})
  const attachedRef = useRef(attached)
  const writeAttached = useCallback((next: Record<string, Attachment[]>) => {
    attachedRef.current = next
    setAttached(next)
  }, [])
  const addPaths = useCallback((target: string, paths: string[]) => {
    const known = attachedRef.current[target] ?? []
    const added = paths.filter((path) => !known.some((entry) => entry.path === path))
      .map((path) => ({ path, sketch: isSketch(path) }))
    if (!added.length) return
    writeAttached({ ...attachedRef.current, [target]: [...known, ...added] })
    if (currentChat.current === target) input.current?.focus()
  }, [writeAttached])
  const detach = (target: string, path: string) => writeAttached({
    ...attachedRef.current,
    [target]: (attachedRef.current[target] ?? []).filter((entry) => entry.path !== path),
  })
  const lastAttachment = useRef('')
  useEffect(() => {
    if (!attachmentRequest || lastAttachment.current === attachmentRequest.nonce) return
    lastAttachment.current = attachmentRequest.nonce
    addPaths(attachmentRequest.chatId, attachmentRequest.paths)
  }, [attachmentRequest, addPaths])
  const [attachError, setAttachError] = useState('')
  const [attaching, setAttaching] = useState(false)
  /// `edit` reopens a saved sketch for a redraw; the dialog paints it back as
  /// the underlay and attaching replaces it in the tray.
  const [sketch, setSketch] = useState<{chatId:string; root:string; edit?:string} | null>(null)
  const attach = async (kind: AttachmentKind) => {
    if (kind === 'project') { onBrowseFiles(); return }
    if (kind === 'sketch') { if (workspaceRoot) setSketch({chatId, root:workspaceRoot}); return }
    if (attaching) return
    setAttaching(true)
    setAttachError('')
    try {
      addPaths(chatId, await (kind === 'folder' ? pickAttachmentFolder() : pickAttachments()))
    } catch (err) { setAttachError(errorText(err)) }
    finally { setAttaching(false) }
  }
  const openMenu = (kind: 'slash' | 'mention' = 'slash') => setMenu({ chat: chatId, kind, highlighted: -1 })
  const closeMenu = () => setMenu(null)
  const openModels = () => {
    closeMenu()
    setModelMenu(chatId)
  }
  const closeModels = (focus = false) => {
    setModelMenu(null)
    if (focus) modelButton.current?.focus({ preventScroll: true })
  }

  // --- dictation -------------------------------------------------------
  const [voiceState, setVoiceState] = useState<'idle' | 'recording' | 'transcribing'>('idle')
  const [voiceLevel, setVoiceLevel] = useState(0)
  const [voiceError, setVoiceError] = useState('')
  const [installedVoices, setInstalledVoices] = useState<string[]>([])
  const voiceRecorder = useRef<MicRecorder | null>(null)
  const holding = useRef(false)
  // A saved service needs a key unless it is a server you run yourself, which
  // may take none; a local model has to be on this computer.
  const serviceProfile = voice.profiles.find((entry) => entry.id === voice.profileId)
  const serviceReady = Boolean(
    serviceProfile && (serviceProfile.key.trim() !== '' || serviceProfile.provider === 'custom'),
  )
  const voiceReady = voice.destination === 'service'
    ? serviceReady
    : voice.destination === 'local' && voice.model !== '' && installedVoices.includes(voice.model)

  useEffect(() => {
    void voiceInstalled().then(setInstalledVoices).catch(() => setInstalledVoices([]))
  }, [])

  // A model downloaded while this composer is mounted changes what the mic
  // button can do, and the window regaining focus is when that happens.
  useEffect(() => {
    const refresh = () => {
      void voiceInstalled().then(setInstalledVoices).catch(() => {})
    }
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [])

  const finishDictation = async (keep: boolean) => {
    const mic = voiceRecorder.current
    setVoiceLevel(0)
    if (!mic?.active) {
      setVoiceState('idle')
      return
    }
    if (!keep) {
      mic.cancel()
      setVoiceState('idle')
      return
    }
    try {
      const recording = await mic.stop()
      if (recording.duration < 0.25) {
        setVoiceError('That recording was too short to transcribe. Hold a little longer.')
        return
      }
      if (recording.peak < 0.01) {
        setVoiceError('The microphone picked up no sound. Check the input device in Settings, Voice.')
        return
      }
      setVoiceState('transcribing')
      const language = voice.language === 'all' ? undefined : voice.language
      const result = voice.destination === 'service' && serviceProfile
        ? await voiceTranscribeService({
            profile: serviceProfile,
            language,
            samples: recording.samples,
            sampleRate: recording.sampleRate,
            channels: recording.channels,
          })
        : await voiceTranscribe({
            modelId: voice.model,
            language,
            samples: recording.samples,
            sampleRate: recording.sampleRate,
            channels: recording.channels,
          })
      if (result.text) {
        appendDraft(result.text)
        input.current?.focus()
      } else {
        setVoiceError('Nothing was recognised in that recording.')
      }
    } catch (err) {
      setVoiceError(errorText(err))
    } finally {
      setVoiceState('idle')
    }
  }

  const startDictation = async () => {
    // The installed list can be stale - a model downloaded after this composer
    // mounted would otherwise send the user straight back to Settings.
    const installed = await voiceInstalled().catch(() => installedVoices)
    if (installed !== installedVoices) setInstalledVoices(installed)
    const ready = voice.destination === 'service'
      ? serviceReady
      : voice.destination === 'local' && voice.model !== '' && installed.includes(voice.model)
    if (!ready) {
      onOpenVoice()
      return
    }
    if (voiceState !== 'idle') return
    setVoiceError('')
    try {
      const mic = (voiceRecorder.current ??= new MicRecorder())
      await mic.start(voice.microphone, setVoiceLevel)
      setVoiceState('recording')
    } catch (err) {
      setVoiceState('idle')
      setVoiceError(err instanceof Error ? err.message : String(err))
    }
  }

  // The shortcut is registered on the window so it works wherever the caret is.
  // Re-registered per render because the handlers close over the live draft.
  useEffect(() => {
    if (!voiceReady) return
    const match = (event: KeyboardEvent) => event.code === 'Space' && event.ctrlKey && event.shiftKey
    const down = (event: KeyboardEvent) => {
      if (!match(event)) return
      event.preventDefault()
      if (event.repeat) return
      if (voice.shortcut === 'hold') {
        holding.current = true
        void startDictation()
      } else if (voiceState === 'recording') void finishDictation(true)
      else void startDictation()
    }
    const up = (event: KeyboardEvent) => {
      if (!holding.current || voice.shortcut !== 'hold') return
      if (match(event)) event.preventDefault()
      holding.current = false
      void finishDictation(true)
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  })

  useEffect(() => () => { voiceRecorder.current?.cancel() }, [])

  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight + el.offsetHeight - el.clientHeight, 200)}px`
  }, [draft])

  const select = ({ name }: { name: string }) => {
    setDraft(mentionMenu ? `@${name} ` : `/${name}${name.endsWith(':') ? '' : ' '}`)
    closeMenu()
    input.current?.focus()
  }

  const [steeringBusy, setSteeringBusy] = useState(false)
  /// Mid-turn guidance: the draft goes to the running turn (or its queue) and is
  /// cleared only once the harness, or the queue, has accepted it.
  const steerNow = async () => {
    const target = chatId
    const text = (draftsRef.current[target] ?? '').trim()
    if (!text || steeringBusy || steering === 'none') return
    setSteeringBusy(true)
    try {
      if (await onSteer(text) && (draftsRef.current[target] ?? '').trim() === text) setDraftFor(target, '')
    } finally { setSteeringBusy(false) }
  }

  const submit = (background = false) => {
    const text = draft.trim()
    const address = addressedCrew(text)
    if (address && !address.task) {
      if (mentionMenu && options.length) select(options.find(({ name }) => name === address.mode) ?? options[0])
      else {
        setDraft('@' + address.mode)
        openMenu('mention')
        input.current?.focus()
      }
      return
    }
    if (mention && menuOpen && mentionMenu && options.length) {
      select(options[0])
      return
    }
    if (/^\/models?$/i.test(text)) {
      if (!busy) {
        setDraft('')
        openModels()
      }
      return
    }
    if (/^\/(?:help|\?)?$/i.test(text)) {
      setDraft('/')
      openMenu()
      input.current?.focus()
      return
    }
    if (background) {
      const paths = (attachedRef.current[chatId] ?? []).map((entry) => entry.path)
      if ((!text && !paths.length) || text.startsWith('/') || busy || backgroundDisabled) return
      if (onSendBackground(attachmentPrompt(text, paths))) {
        setDraft('')
        if (paths.length) writeAttached({ ...attachedRef.current, [chatId]: [] })
        closeMenu()
      }
      return
    }
    if (busy && text && !text.startsWith('/') && steering !== 'none') {
      void steerNow()
      return
    }
    // A slash command takes no paths, so they stay in the tray for the next real
    // prompt; anything else leaves as one line of text.
    const paths = text.startsWith('/') ? [] : (attachedRef.current[chatId] ?? []).map((entry) => entry.path)
    if ((!text && !paths.length) || ((busy || disabled) && !text.startsWith('/'))) return
    if (onSend(attachmentPrompt(text, paths))) {
      setDraft('')
      if (paths.length) writeAttached({ ...attachedRef.current, [chatId]: [] })
      closeMenu()
    }
  }

  return (
    <div ref={composer} className="composer" onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) closeMenu()
    }}>
      {sketch && <SketchDialog root={sketch.root} edit={sketch.edit} onClose={() => setSketch(null)}
        onAttach={path => {
          // A redraw is a new PNG beside the old one, so the chip it replaces has
          // to go; the earlier drawing stays on disk, untouched.
          if (sketch.edit) detach(sketch.chatId, sketch.edit)
          addPaths(sketch.chatId, [path])
          setSketch(null)
        }} />}
      {(attached[chatId] ?? []).length > 0 && <ul className="composer-attachments" aria-label="Attachments">
        {(attached[chatId] ?? []).map(item => <AttachmentChip key={item.path} item={item}
          onEdit={item.sketch && workspaceRoot
            ? () => setSketch({ chatId, root: workspaceRoot, edit: item.path })
            : undefined}
          onRemove={() => detach(chatId, item.path)} />)}
      </ul>}
      {modelOpen && <ModelPicker key={modelRole ?? 'default'} id={modelId} anchor={composer} agent={pickerAgent} model={pickerModel} effort={pickerEffort}
        team={crew === 'team' ? {role:teamModelRole, onRole:setTeamModelRole} : undefined}
        recent={recentModels} configured={configuredModels} hasHistory={modelRole ? false : hasHistory}
        onSelect={selection => onSelectModel(selection, modelRole)} onClose={closeModels} />}
      {menuOpen && <div className="slash-menu">
        <ul id={menuId} role="listbox" aria-label={mentionMenu ? 'Agent mentions' : 'Slash commands'}>
          {options.map((command, index) => (
            <li key={command.name} role="presentation">
              <button type="button" id={optionId(index)} role="option" tabIndex={-1}
                aria-selected={index === highlighted}
                onMouseDown={(event) => event.preventDefault()} onClick={() => select(command)}>
                <code className={mentionMenu ? 'mention-code' : undefined}>
                  {'role' in command && command.role !== 'team' && <CrewPortrait role={command.role} />}
                  {mentionMenu ? '@' : '/'}{command.name}
                </code>
                <span>{command.description}</span>
                {command.surface === 'terminal' && <small>Nova terminal</small>}
              </button>
            </li>
          ))}
        </ul>
        {options.length === 0 && <p role="status">{mentionMenu ? 'No matching agents.' : 'No matching commands.'}</p>}
      </div>}
      <textarea ref={input} rows={1} value={draft} aria-label="Prompt"
        aria-autocomplete="list" aria-controls={menuOpen ? menuId : undefined}
        aria-activedescendant={highlighted >= 0 ? optionId(highlighted) : undefined}
        placeholder={!workspace ? 'Open a folder to begin' : busy && steering === 'live' ? `Steer ${backend} while it works · Enter sends now`
          : busy && steering === 'queue' ? 'Queue a follow-up for when this turn ends' : `Ask ${recipient} · @ for agents · / for commands`}
        onChange={(event) => {
          const text = event.target.value
          setDraft(text)
          if (/^\/[a-z0-9_?:-]*$/i.test(text.trimStart())) openMenu()
          else if (/^@[a-z]*$/i.test(text.trimStart())) openMenu('mention')
          else closeMenu()
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (menuOpen && event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            closeMenu()
          } else if (menuOpen && options.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault()
            const next = event.key === 'ArrowDown' ? (highlighted + 1) % options.length
              : highlighted <= 0 ? options.length - 1 : highlighted - 1
            setMenu({ chat: chatId, kind: mentionMenu ? 'mention' : 'slash', highlighted: next })
            document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' })
          } else if (highlighted >= 0 && (event.key === 'Tab' || event.key === 'Enter') && !event.shiftKey) {
            event.preventDefault()
            select(options[highlighted])
          } else if (event.key === 'Enter' && event.altKey && !event.shiftKey) {
            event.preventDefault()
            submit(true)
          } else if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            submit()
          }
        }} />
      {voiceError && <p className="composer-voice-error" role="status">
        {voiceError}
        <button type="button" className="ghost" onClick={() => { setVoiceError(''); onOpenVoice() }}>Voice settings</button>
      </p>}
      {attachError && <p className="composer-voice-error" role="status">{attachError}</p>}
      {busy && <div className="composer-activity" data-waiting={waiting} role="status">
        <span className="activity-meter" aria-hidden="true"><i /><i /><i /></span>
        <span>{work}</span>
      </div>}
      <div className="composer-meta">
        <span className="composer-tags">
          <button type="button" className="ghost voice-trigger" aria-label="Dictate a prompt"
            data-state={voiceState} aria-pressed={voiceState === 'recording'}
            disabled={busy && voiceState === 'idle'}
            title={voiceReady ? 'Dictate · ' + VOICE_SHORTCUT_LABEL : 'Set up on-device dictation in Settings, Voice'}
            onClick={() => {
              if (voiceState === 'recording') void finishDictation(true)
              else if (voiceState === 'idle') void startDictation()
            }}>
            <span className="voice-dot" aria-hidden="true" />
            {voiceState === 'recording' ? 'Listening' : voiceState === 'transcribing' ? 'Transcribing' : 'Dictate'}
          </button>
          {voiceState === 'recording' && (
            <span className="voice-meter" aria-hidden="true"><i style={{ width: Math.round(voiceLevel * 100) + '%' }} /></span>
          )}
          <button type="button" className="ghost slash-trigger" aria-label="Browse slash commands"
            aria-expanded={menuOpen && !mentionMenu} aria-controls={menuOpen && !mentionMenu ? menuId : undefined}
            onClick={() => {
              if (menuOpen && !mentionMenu) closeMenu()
              else {
                if (!draft) setDraft('/')
                openMenu()
                input.current?.focus()
              }
            }}>/</button>
          <button type="button" ref={modelButton} className="ghost model-trigger" disabled={busy}
            aria-label="Choose agent and model" aria-haspopup="dialog" aria-expanded={modelOpen}
            aria-controls={modelOpen ? modelId : undefined} title={(modelRole ? CREW[modelRole].name + ' · ' : '') + pickerName + ' · ' + (pickerModel ?? 'Harness default')}
            onClick={() => { if (modelOpen) closeModels(); else openModels() }}>
            <AgentMark id={pickerAgent} />
            <span className="model-trigger-agent">{crew === 'team' ? 'Team · ' + CREW[teamModelRole].name : pickerName}</span>
            {pickerModel && <span className="model-trigger-name">{pickerModel}</span>}
          </button>
          <ApprovalPicker mode={approvalMode} onChange={onApprovalMode}
            planReason={agent !== 'codex' ? 'Choose Codex to use its enforced read-only sandbox.'
              : crew ? 'Plan mode is available for a single Codex agent.'
              : busy || disabled ? 'Stop running tasks and open a folder before entering Plan mode.' : undefined} />
          <CompressionPicker value={compression} onChange={onCompression} />
          <PersonalityPicker crew={crew} onChange={onCrew} disabled={busy} />
          <NovaConnectPanel linked={novaLinked} onLink={onNovaLink} onOpenSettings={onOpenConnections} />
          <CouncilPanel on={council} settings={councilSettings} disabled={busy} onToggle={onCouncil} onSettings={onCouncilSettings} />
          {crew && <button className="ghost" type="button" disabled={busy} onClick={onConfigureCrew}>Configure</button>}
          <span className="composer-workspace" title={workspace ?? undefined}>{workspace ?? 'no folder'}</span>
          {usage && <span className="composer-workspace" title="Input / output tokens">
            {usage.input.toLocaleString()} in · {usage.output.toLocaleString()} out
          </span>}
        </span>
        <AttachmentMenu disabled={!workspace || disabled} busy={attaching} onChoose={kind => void attach(kind)} />
        {busy ? (<>
          {steering !== 'none' && draft.trim() && !draft.trimStart().startsWith('/') && (
            <button type="button" className="steer" data-mode={steering} disabled={steeringBusy}
              title={steering === 'live'
                ? 'Send this to the running turn now; the agent picks it up at its next step'
                : `${backend} cannot take input mid-turn, so this waits in the queue and starts when the turn ends`}
              onClick={() => void steerNow()}>
              {steeringBusy ? 'Sending…' : steering === 'live' ? 'Steer' : 'Queue'}
            </button>
          )}
          <button type="button" className="stop" onClick={onStop}>Stop</button>
        </>) : (
          <>
            <button type="button" className="ghost send-background" onClick={() => submit(true)}
              disabled={backgroundDisabled || !draft.trim() || draft.trimStart().startsWith('/')}
              title="Run in background (Alt+Enter): keeps running while you work in another task. Background tasks share this folder, so avoid overlapping edits."
              aria-label="Run in background">
              <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
                <rect x="5" y="2" width="9" height="8" rx="1.5" /><path d="M2 6v6.5A1.5 1.5 0 0 0 3.5 14H10" />
              </svg>
            </button>
            <button type="button" className="send" onClick={() => submit()} disabled={disabled && !draft.trimStart().startsWith('/')}>Send</button>
          </>
        )}
      </div>
    </div>
  )
}
