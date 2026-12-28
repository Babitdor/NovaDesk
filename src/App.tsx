import type { AttachmentRequest } from './lib/attachments'
import type { ApprovalMode } from './lib/approval'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { emitTo, listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'

import { ChatLog } from './components/ChatLog'
import { GenUIContext, type GenUIActions } from './components/genui/context'
import { Composer } from './components/Composer'
import { Interrupt } from './components/Interrupt'
import { AskUser } from './components/AskUser'
import { answerFor, parseQuestion, skipped, type Question, type QuestionAnswer } from './lib/questions'
import { RightPanel } from './components/RightPanel'
import { Settings, type Section } from './components/Settings'
import { BotsView } from './components/BotsView'
import { Sidebar } from './components/Sidebar'
import { Sky } from './components/Sky'
import { TerminalDock, type Dock } from './components/TerminalDock'
import { Playback } from './components/Playback'
import { TeamMembers } from './components/TeamMembers'
import { teamTools, type CrewControl } from './lib/teamTools'
import { nextTeamBatch } from './lib/teamSchedule'
import { TeamPipeline } from './components/TeamPipeline'
import { ViewSwitcher } from './components/ViewSwitcher'
import { RunningAgents, type BackgroundRun } from './components/RunningAgents'
import { SubagentStrip } from './components/SubagentStrip'
import { subagentsOf } from './lib/subagents'
import { appendSteer, appendUser } from './lib/chat'
import { REVIEWER_SYSTEM, migrateCouncil, runCouncil, type CouncilPorts, type CouncilSettings } from './lib/council'
import { compressedPrompt, describeCompression, parseCompression, withCompression } from './lib/compression'
import { transcriptMarkdown } from './lib/transcript'
import { tallyByAgent } from './lib/usage'
import { lastReply, notifyPhones, publishNovaConnect, type PhoneEvent } from './lib/novaconnect'
import {
  CREW, addressedCrew, crewPrompt, parseRetry, speakerName, systemPrompt, teamOrder,
  type CrewMode, type CrewRole, type CrewSpeaker, type Handoff,
  type StageStatus, type TeamRun, type TeamStage,
} from './lib/crew'
import { clamp, defaultPanelWidth, defaultRailWidth, dockMax, dockMin, panelMax, panelMin, railCollapsed, railMax, railMin } from './lib/layout'
import { withViewTransition } from './lib/motion'
import type { AgentEvent, FinishReason, InterruptReply, WorkspaceInfo } from './lib/events'
import { VIEWS, type Pane, type View } from './lib/panes'
import {
  agentCapabilities, queueMessage, steerTurn,
  beginTeam, finishTeam, cancelTurn, errorText, openNovaTerminal, pickWorkspace, prewarmNova, reportCrash, respondApproval, setApprovalMode,
  setCrashPolicy, setQuickLauncher, setWidget, setWorkspace, startTurn, type TerminalShell,
} from './lib/ipc'
import { MAX_CHATS, createChat, forkChat, startChat, load, routeEvent, save, taskModel, titleFromPrompt, type Chat, type Column } from './lib/sessions'
import { startToolBridge, type ToolHandler } from './lib/toolBridge'
import type { BrowserTarget } from './components/BrowserPane'
import { setDisabledSkills } from './lib/tools'
import { changeMode, phoneModes, type ModeState } from './lib/phoneModes'
import { taskTools } from './lib/tasks'
import { advance, dueAfterThread, dueSchedules, promptFor, withinLimit } from './lib/scheduler'
import { playbackSnapshot, subscribePlayback, turnSpeech, stopSpeaking } from './lib/speak'
import {
  AGENTS, applyAppearance, clampInterfaceSize, loadPreferences, recommendedAgent, savePreferences,
  type AgentId, type HarnessCapabilities, type ModelSelection, type Preferences, type ScheduleRun,
} from './lib/settings'
import { allNovaSlashCommands, desktopSlashCommands, novaSlashCommands } from './lib/slash'
import { mirrorVoiceForPhone } from './lib/voice'

const WORKSPACE_KEY = 'nova.desktop.workspace'
/// The one task NovaConnect devices follow, kept across restarts.
const NOVACONNECT_KEY = 'nova.novaconnect.task'
type Running = { turnId: string; chatId: string; role?: CrewRole; iteration?: number }

/// The task rows the widget and the quick launcher both report: the one turn
/// that is running, or none. It is a function rather than a hook because two
/// different effects need the same three fields.
/// " · 2 subagents" while a task's latest turn has subagents still working.
function subagentNote(chat?: Chat) {
  const count = chat ? subagentsOf(chat.items, chat.state === 'running').filter((row) => row.status === 'running').length : 0
  return count ? ` · ${count} subagent${count === 1 ? '' : 's'}` : ''
}

function activeRuns(running: Running | null, chats: Chat[], background: BackgroundRun[] = []) {
  const title = (chatId: string) => chats.find((entry) => entry.id === chatId)?.title ?? 'Task'
  return [
    ...(running ? [{
      chatId: running.chatId,
      title: title(running.chatId),
      work: (running.role ? CREW[running.role].name : 'Working') + subagentNote(chats.find((entry) => entry.id === running.chatId)),
    }] : []),
    ...background.filter((run) => run.status === 'running').map((run) => ({
      chatId: run.chatId, title: title(run.chatId),
      work: 'Background · ' + (AGENTS[run.agent]?.name ?? run.agent) + subagentNote(chats.find((entry) => entry.id === run.chatId)),
    })),
  ]
}
type InterruptRequest = Extract<AgentEvent, { type: 'approvalRequired' }> & { turnId: string; chatId: string; speaker?: CrewSpeaker }
/// A start requested by an agent rather than by the user. `needsApproval` is the
/// "Ask before agents message other threads" gate; nothing in the queue runs
/// while it is true.
type BridgeRequest = { id: string; prompt: string; agent?: AgentId; needsApproval: boolean }
type BridgeEvent = Extract<AgentEvent, { type: 'wakeupRequested' | 'threadMessage' }>

export default function App() {
  const [workspace, setFolder] = useState<WorkspaceInfo | null>(null)
  const [restoredPath] = useState(() => {
    try { return loadPreferences().restoreFolder ? localStorage.getItem(WORKSPACE_KEY) : null }
    catch { return null }
  })
  const [folderBusy, setFolderBusy] = useState(Boolean(restoredPath))
  const [chats, setChats] = useState(() => {
    const restored = load()
    return restored.length ? restored : [createChat()]
  })
  const [activeId, setActiveId] = useState(() => chats[0].id)
  const [preferences, setPreferences] = useState(loadPreferences)
  const [settings, setSettings] = useState(false)
  const [botsOpen, setBotsOpen] = useState(false)
  const [settingsPage, setSettingsPage] = useState<{ section: Section; tab: string }>({ section: 'General', tab: 'Harnesses' })
  const [bridgeQueue, setBridgeQueue] = useState<BridgeRequest[]>([])
  const [terminalCommand, setTerminalCommand] = useState<{ chatId: string; text: string } | null>(null)
  const [running, setRunning] = useState<Running | null>(null)
  /// True while a @team pipeline (not a plain turn) is driving the live turn.
  const [crewActive, setCrewActive] = useState(false)
  const live = useRef<Running | null>(null)
  /// "Run in background" turns, by turn id → task id. They never hold the
  /// foreground slot (`live`), so the user can keep working elsewhere.
  const backgroundLive = useRef(new Map<string, string>())
  const [backgroundRuns, setBackgroundRuns] = useState<BackgroundRun[]>([])
  const backgroundTurnFor = (chatId: string) => [...backgroundLive.current].find(([, id]) => id === chatId)?.[0]
  const crewRun = useRef<CrewControl | null>(null)
  /// The pipeline's open plan gate, if any: the paused run resolves its loop
  /// through this when the user approves, edits or skips the plan.
  const planGate = useRef<{ runId: string; resolve: (decision: 'approve' | 'skip' | string) => void } | null>(null)
  const teamTurns = useRef(new Map<string, Running>())
  const [attachmentRequest, setAttachmentRequest] = useState<AttachmentRequest | null>(null)
  const [appliedApproval, setAppliedApproval] = useState<ApprovalMode | null>(null)
  const lastAppliedApproval = useRef<ApprovalMode>('standard')
  const approvalUpdates = useRef(Promise.resolve())
  const automatic = useRef(preferences.approvalMode === 'fullAccess')
  const replying = useRef(false)
  /// When the last turn finished: the gate for an "after a thread finishes" run.
  const lastFinish = useRef(0)
  /// Latest `submit` and bridge handler, so the event listeners registered once
  /// at mount always call the current render's closures.
  const submitRef = useRef<(text: string) => boolean>(() => false)
  const bridgeRef = useRef<(event: BridgeEvent) => void>(() => {})
  /// What the once-registered window listeners read: the current task list and
  /// the launcher's facts, refreshed after every render.
  const chatsRef = useRef<Chat[]>([])
  // Paired phones hear when a task needs you or is done (only while this window is not in front).
  // An approval waits a moment first: one the approval mode answers itself never buzzes the phone.
  const phoneWaits = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const tellPhones = (chatId: string, event: AgentEvent, finishes = true) => {
    const chat = chatsRef.current.find((entry) => entry.id === chatId)
    const body = (chat?.title || 'NovaDesk') + (chat?.agent ? ' · ' + (AGENTS[chat.agent]?.name ?? chat.agent) : '')
    const send = (kind: PhoneEvent, payload: unknown = {}, interrupt?: string) => void notifyPhones(kind, payload, body, chatId, interrupt)
    if (event.type === 'approvalResolved') {
      clearTimeout(phoneWaits.current.get(event.interruptId))
      phoneWaits.current.delete(event.interruptId)
    } else if (event.type === 'approvalRequired') {
      const kind: PhoneEvent = event.kind === 'question' || event.kind === 'plan' ? event.kind : 'tool'
      phoneWaits.current.set(event.interruptId, setTimeout(() => {
        phoneWaits.current.delete(event.interruptId)
        send(kind, event.payload, event.interruptId)
      }, 2000))
    } else if (event.type === 'turnFinished' && finishes && event.reason !== 'cancelled') {
      send(event.reason === 'completed' ? 'done' : 'failed')
    }
  }
  const activeIdRef = useRef('')
  const launcherState = useRef<() => { workspace: string; model: string; runs: ReturnType<typeof activeRuns> }>(
    () => ({ workspace: '', model: '', runs: [] }))
  const [notice, setNotice] = useState<string | null>(() => preferences.approvalMigrationNotice
    ? 'Auto-approve was turned off: the former Tools only setting did not approve plans. The new toggle approves both tools and plans.' : null)
  const [offeredWorkspace, setOfferedWorkspace] = useState<string | null>(null)
  const [view, setView] = useState<View>('Chat')
  const [dock, setDock] = useState<Dock>('closed')
  /// Requests from a tool that has to move the UI: the file to show, the page
  /// to open, the shell to start. Each carries a nonce so asking for the same
  /// file twice still counts as a new request.
  const [fileToOpen, setFileToOpen] = useState<{ path: string; nonce: number } | null>(null)
  const [artifactToOpen, setArtifactToOpen] = useState<{ id: string; nonce: number } | null>(null)
  const [browserTarget, setBrowserTarget] = useState<BrowserTarget | null>(null)
  const browserOpening = useRef(false)
  const [shellToSpawn, setShellToSpawn] = useState<{ shell: TerminalShell; nonce: number } | null>(null)
  /// The tool handler for the current render, and the deferred send a tool
  /// asked for on a task that was not open yet.
  const toolHandler = useRef<ToolHandler>(() => {
    throw new Error('the tool bridge is not ready yet')
  })
  const deferredSend = useRef<{ chatId: string; text: string; settle: (ok: boolean) => void; root?: string } | null>(null)

  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [preferredRailWidth, setRailWidth] = useState(defaultRailWidth)
  const [preferredPanelWidth, setPanelWidth] = useState(defaultPanelWidth)
  const [preferredDockHeight, setDockHeight] = useState<number | null>(null)
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }))
  // Fit the chrome without losing the sizes chosen before the window shrank.
  const railWidth = clamp(preferredRailWidth, railMin, railMax(viewport.width))
  const panelWidth = clamp(preferredPanelWidth, panelMin, panelMax(sidebarOpen ? railWidth : railCollapsed, viewport.width))
  const dockHeight = preferredDockHeight === null ? null : clamp(preferredDockHeight, dockMin, dockMax(viewport.height))
  const [interrupts, setInterrupts] = useState<InterruptRequest[]>([])
  /// Foreground resets must not drop the approvals a background turn is waiting on.
  const clearForegroundInterrupts = () => setInterrupts((queue) => queue.filter((request) => backgroundLive.current.has(request.turnId)))
  /// ask_user questions waiting on the person, oldest first; the tool call that
  /// asked each one is parked on its resolver until it is answered or dropped.
  const [questions, setQuestions] = useState<Question[]>([])
  const questionReplies = useRef(new Map<string, (answer: QuestionAnswer) => void>())
  const settleQuestion = (id: string, answer: QuestionAnswer) => {
    questionReplies.current.get(id)?.(answer)
    questionReplies.current.delete(id)
    setQuestions((pending) => pending.filter((question) => question.id !== id))
  }
  const [linkedTask, setLinkedTask] = useState<string | null>(() => {
    try { return localStorage.getItem(NOVACONNECT_KEY) } catch { return null }
  })
  const linkTask = (chatId: string | null) => {
    setLinkedTask(chatId)
    try {
      if (chatId) localStorage.setItem(NOVACONNECT_KEY, chatId)
      else localStorage.removeItem(NOVACONNECT_KEY)
    } catch { /* the link still holds for this session */ }
  }
  const [replyPending, setReplyPending] = useState(false)
  // Chat is the transcript with no panel, so one state answers both questions the
  // shell used to keep in two: which pane is showing, and whether it is open.
  const panelOpen = view !== 'Chat'
  const pane: Pane = view === 'Chat' ? 'Files' : view
  const active = chats.find((chat) => chat.id === activeId) ?? chats[0]
  const agent = active.agent ?? recommendedAgent(preferences, workspace?.root)
  const backendName = AGENTS[agent]?.name ?? agent
  const commands = agent === 'nova' ? allNovaSlashCommands : desktopSlashCommands
  const wrongFolder = Boolean(active.workspace && workspace?.root !== active.workspace)
  const lastItem = active.items.at(-1)
  const lastPrompt = active.items.at(-2)
  const needsWorkspaceApproval = workspace && active.workspace === workspace.root && active.agent === 'nova'
    && lastPrompt?.kind === 'user' && lastItem?.kind === 'error'
    && (lastItem.errorKind === 'workspaceNotApproved'
      // Existing tasks may have saved the startup failure before it had a kind.
      || lastItem.text.startsWith('PermissionError: Workspace is not approved.'))
  const offerWorkspaceApproval = workspace && workspace.root === offeredWorkspace
    && !preferences.trustedWorkspaces.includes(workspace.root)

  useEffect(() => {
    const resize = () => setViewport({ width: window.innerWidth, height: window.innerHeight })
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])

  const update = useCallback((patch: Partial<Preferences>) => {
    setPreferences((current) => ({ ...current, ...patch }))
  }, [])

  useEffect(() => {
    const color = matchMedia('(prefers-color-scheme: light)')
    const paint = () => applyAppearance(preferences, color.matches)
    paint()
    color.addEventListener('change', paint)
    // The launcher and the widget wear this theme too. They re-read it whenever
    // they are focused; this reaches the one that is already on screen.
    for (const label of ['launcher', 'widget']) {
      void emitTo(label, 'nova:appearance').catch(() => {})
    }
    void Promise.resolve().then(() => savePreferences(preferences))
      .catch((err) => setNotice('Could not save settings: ' + errorText(err)))
    return () => color.removeEventListener('change', paint)
  }, [preferences])

  /// One activity entry. The log is a convenience, not a journal: fifty rows and
  /// nothing older, so a long-running schedule cannot grow storage forever.
  const record = useCallback((scheduleId: string, status: ScheduleRun['status'], detail: string) => {
    setPreferences((current) => ({
      ...current,
      scheduleActivity: [{ id: crypto.randomUUID(), scheduleId, at: Date.now(), status,
        detail: detail.trim().slice(0, 160) || 'Scheduled run' }, ...current.scheduleActivity].slice(0, 50),
    }))
  }, [])

  // The three native settings are written on load as well as on change: the
  // recovery policy has to be on disk before a crash can read it, and a shortcut
  // has to be registered again after a restart.
  useEffect(() => {
    void setCrashPolicy(preferences.restartAfterCrash, preferences.crashReports).catch(() => {})
  }, [preferences.restartAfterCrash, preferences.crashReports])

  // A phone's voice is heard by the model or service chosen here.
  useEffect(() => {
    void mirrorVoiceForPhone(preferences.voice)
  }, [preferences.voice])

  useEffect(() => {
    void setQuickLauncher(preferences.quickLauncher, preferences.quickLauncherShortcut).catch((err) => {
      // Another application may already own the chord: say so and stop claiming the
      // launcher is on, rather than leaving a toggle that does nothing.
      setNotice('The global shortcut could not be registered: ' + errorText(err))
      setPreferences((current) => ({ ...current, quickLauncher: false }))
    })
  }, [preferences.quickLauncher, preferences.quickLauncherShortcut])

  useEffect(() => {
    void setWidget(preferences.widgetEnabled, preferences.widgetPinned).catch(() => {})
  }, [preferences.widgetEnabled, preferences.widgetPinned])

  // The skill switches are honoured by Rust, so it needs the list at startup
  // and not only once Settings has been opened.
  useEffect(() => {
    void setDisabledSkills(preferences.disabledSkills).catch(() => {})
  }, [preferences.disabledSkills])

  /// Page errors are reported once per ten seconds: a render loop would
  /// otherwise fill the crash folder with the same stack.
  useEffect(() => {
    if (!preferences.crashReports) return
    let last = 0
    const report = (message: string, location: string) => {
      const now = Date.now()
      if (now - last < 10_000) return
      last = now
      void reportCrash(message.slice(0, 4000) || 'Unknown error', location.slice(0, 400)).catch(() => {})
    }
    const onError = (event: ErrorEvent) => report(event.message || 'Uncaught error',
      event.filename + ':' + event.lineno + ':' + event.colno)
    const onRejection = (event: PromiseRejectionEvent) => {
      const reason: unknown = event.reason
      const text = typeof reason === 'string' ? reason
        : (reason as { message?: string } | null)?.message ?? 'Unhandled rejection'
      report(text, typeof reason === 'object' && reason
        ? ((reason as { stack?: string }).stack ?? '').slice(0, 400) : '')
    }
    window.addEventListener('error', onError)
    window.addEventListener('unhandledrejection', onRejection)
    return () => {
      window.removeEventListener('error', onError)
      window.removeEventListener('unhandledrejection', onRejection)
    }
  }, [preferences.crashReports])

  /// The two auxiliary windows talk back through events only — the capability
  /// gives them no commands — so these listeners are the whole receiving side.
  useEffect(() => {
    const quick = listen<{ prompt?: string }>('nova:quick-task', (event) => {
      const prompt = String(event.payload?.prompt ?? '').slice(0, 12000)
      if (!prompt.trim()) return
      void getCurrentWindow().setFocus().catch(() => {})
      submitRef.current(prompt)
    })
    const focusChat = listen<{ chatId?: string }>('nova:focus-chat', (event) => {
      const chatId = String(event.payload?.chatId ?? '')
      if (chatsRef.current.some((chat) => chat.id === chatId)) {
        withViewTransition(() => { setActiveId(chatId); setView('Chat') })
      }
      void getCurrentWindow().setFocus().catch(() => {})
    })
    // The widget's × is a request to stop showing it, not a note that it
    // vanished: turning the preference off is what keeps it closed after a
    // restart, and the effect above then closes the window itself.
    const dismiss = listen('nova:widget-dismiss', () => {
      setPreferences((current) => ({ ...current, widgetEnabled: false }))
    })
    // Tools act on the window through these: opening a file, a page or a shell
    // is a UI decision (which pane, how it is sized), so Rust asks and the page
    // does it rather than growing a second opinion about the layout.
    const openFile = listen<{ path?: string }>('nova:open-file', (event) => {
      const path = String(event.payload?.path ?? '')
      if (!path) return
      setFileToOpen({ path, nonce: Date.now() })
      setView('Files')
    })
    const openTerminal = listen<{ shell?: string }>('nova:open-terminal', (event) => {
      const shell = String(event.payload?.shell ?? 'powershell')
      if (shell !== 'powershell' && shell !== 'cmd' && shell !== 'gitbash') return
      setShellToSpawn({ shell, nonce: Date.now() })
      setDock('open')
    })
    return () => {
      void quick.then((off) => off()).catch(() => {})
      void focusChat.then((off) => off()).catch(() => {})
      void dismiss.then((off) => off()).catch(() => {})
      void openFile.then((off) => off()).catch(() => {})
      void openTerminal.then((off) => off()).catch(() => {})
    }
    // Registered once: `chats` changes on every streamed delta, and a listener that
    // re-subscribes per delta is asynchronous too, so an event emitted in the gap
    // between the old unsubscribe and the new subscribe would be lost.
  }, [])

  /// What the widget shows. Sent on every change rather than polled inside the
  /// widget, so the companion window holds no state of its own.
  useEffect(() => {
    if (!preferences.widgetEnabled) return
    void emitTo('widget', 'nova:widget-state', {
      runs: activeRuns(running, chats, backgroundRuns),
      paused: preferences.pauseSchedules,
    }).catch(() => {})
  }, [preferences.widgetEnabled, preferences.pauseSchedules, running, chats, backgroundRuns])

  /// Answers the launcher with what to draw: the folder, the model and the task
  /// that is running. Registered with its facts as dependencies, so a palette
  /// raised an hour later gets the current render rather than a copy taken at
  /// mount.
  useLayoutEffect(() => {
    chatsRef.current = chats
    activeIdRef.current = active.id
    launcherState.current = () => ({
      workspace: workspace?.name ?? '',
      model: taskModel(active, preferences.models[agent]) ?? '',
      runs: activeRuns(running, chats, backgroundRuns),
    })
  })
  useEffect(() => {
    const ready = listen('nova:launcher-ready', () => {
      void emitTo('launcher', 'nova:launcher-state', launcherState.current()).catch(() => {})
    })
    return () => { void ready.then((off) => off()).catch(() => {}) }
  }, [])


  useEffect(() => {
    if (!restoredPath) return
    void setWorkspace(restoredPath).then(setFolder)
      .catch((err) => setNotice(errorText(err))).finally(() => setFolderBusy(false))
  }, [restoredPath])

  /// A trusted folder gets a warm Nova session while the user is still typing,
  /// so the first turn streams instead of booting a CLI process.
  const workspaceRoot = workspace?.root
  const workspaceTrusted = Boolean(workspaceRoot && preferences.trustedWorkspaces.includes(workspaceRoot))
  const warmModel = taskModel(active, preferences.models[agent])
  useEffect(() => {
    if (workspaceRoot && workspaceTrusted && !running && !crewActive) void prewarmNova(active.id, agent, warmModel, active.effort, active.session).catch(() => {})
  }, [workspaceRoot, workspaceTrusted, active.id, active.effort, active.session, agent, warmModel, running, crewActive])

  useEffect(() => {
    const timer = setTimeout(() => save(chats), 400)
    const flush = () => save(chats)
    window.addEventListener('pagehide', flush)
    return () => { clearTimeout(timer); window.removeEventListener('pagehide', flush) }
  }, [chats])

  /// One entry point for every way a view changes — the switcher, the number row
  /// and a card that opens its task — so the crossfade and the width rule cannot
  /// drift apart between them.
  const selectView = useCallback((next: View) => withViewTransition(() => {
    setView(next)
    // Three columns of cards want the width: a narrower panel is widened rather
    // than left with clipped columns, and a wider one is left where it was.
    if (next === 'Board') {
      setPanelWidth((width) => Math.max(width, Math.min(panelMax(sidebarOpen ? railWidth : railCollapsed), 560)))
    }
  }), [railWidth, sidebarOpen])

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('dialog:modal')) return
      if ((event.ctrlKey || event.metaKey) && event.key === ',') {
        event.preventDefault()
        setSettings((open) => !open)
      } else if (event.ctrlKey && !event.altKey && event.code === 'Backquote') {
        event.preventDefault()
        setSettings(false)
        setDock((current) => current === 'closed' ? 'open' : 'closed')
      } else if (event.ctrlKey && !event.altKey && /^[1-5]$/.test(event.key)) {
        event.preventDefault()
        setSettings(false)
        selectView(VIEWS[Number(event.key) - 1])
      } else if ((event.ctrlKey || event.metaKey) && !event.altKey
          && (event.key === '=' || event.key === '+' || event.key === '-' || event.key === '0')) {
        // Same clamp the General pane uses, so the keyboard and the buttons can
        // never disagree about the range.
        event.preventDefault()
        const delta = event.key === '0' ? 0 : event.key === '-' ? -10 : 10
        setPreferences((current) => ({
          ...current,
          interfaceSize: delta === 0 ? 100 : clampInterfaceSize(current.interfaceSize + delta),
        }))
      } else if (event.key === 'Escape') {
        setSettings(false)
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [selectView])

  /// Opens a folder (the picker without `path`); resolves to the folder now open, or null.
  const openFolder = async (path?: string): Promise<string | null> => {
    if (live.current || crewRun.current || folderBusy) return null
    const allowed = await new Promise<boolean>((resolve) => {
      const request = new CustomEvent('nova:before-workspace-change', { cancelable:true, detail:resolve })
      if (window.dispatchEvent(request)) resolve(true)
    })
    if (!allowed || live.current || crewRun.current) return null
    setFolderBusy(true)
    try {
      const picked = await (path ? setWorkspace(path) : pickWorkspace())
      if (!picked) return null
      setFolder(picked)
      setOfferedWorkspace(picked.root)
      setNotice(null)
      localStorage.setItem(WORKSPACE_KEY, picked.root)
      // Projects is a recency list, newest first, capped: removing an entry
      // forgets the folder and nothing else.
      update({ projects: [{ root: picked.root, name: picked.name, openedAt: Date.now() },
        ...preferences.projects.filter((project) => project.root !== picked.root)].slice(0, 12) })
      if (active.workspace && active.workspace !== picked.root && !path) {
        const chat = startChat(preferences.team.council.startNew)
        setChats((previous) => [chat, ...previous].slice(0, MAX_CHATS))
        setActiveId(chat.id)
      }
      return picked.root
    } catch (err) {
      setNotice(errorText(err))
      return null
    } finally { setFolderBusy(false) }
  }

  const addTasks = (drafts: Chat[]) => {
    setChats((previous) => {
      const protectedTask = previous.find(({ id }) => id === live.current?.chatId)
      const next = [...drafts, ...previous.filter(({ id }) => id !== protectedTask?.id)]
      return protectedTask ? [...next.slice(0, MAX_CHATS - 1), protectedTask] : next.slice(0, MAX_CHATS)
    })
    setActiveId(drafts[0].id)
  }

  /// A fork is a new task that starts from one reply: it keeps the folder, the
  /// harness and the backend session, so the branch inherits the conversation it
  /// split from. A running turn is refused for the same reason deleting one is.
  const forkFrom = (itemId: string) => {
    if (live.current || crewRun.current) {
      setNotice('Stop the running turn before forking this task.')
      return
    }
    addTasks([forkChat(active, itemId)])
  }

  const approveWorkspace = (root: string) => {
    setOfferedWorkspace(null)
    if (!preferences.trustedWorkspaces.includes(root)) {
      update({ trustedWorkspaces: [...preferences.trustedWorkspaces, root] })
    }
  }

  useEffect(() => {
    let stale = false
    // Keep rapid policy changes in order, including pending approval delivery.
    const request = approvalUpdates.current.then(() => setApprovalMode(preferences.approvalMode))
    approvalUpdates.current = request.catch(() => {})
    void request.then(() => {
      lastAppliedApproval.current = preferences.approvalMode
      if (!stale) {
        setAppliedApproval(preferences.approvalMode)
        automatic.current = preferences.approvalMode === 'fullAccess'
        if (automatic.current) planGate.current?.resolve('approve')
      }
    }).catch((error) => {
      if (stale) return
      setNotice(errorText(error))
      setPreferences(previous => ({ ...previous, approvalMode: lastAppliedApproval.current }))
    })
    return () => { stale = true }
  }, [preferences.approvalMode])

  useEffect(() => {
    if (!preferences.approvalMigrationNotice) return
    queueMicrotask(() => update({ approvalMigrationNotice: false }))
  }, [preferences.approvalMigrationNotice, update])

  const send = useCallback((prompt: string, chat: Chat, mode?: 'scheduled' | 'approveWorkspace') => {
    if (appliedApproval !== preferences.approvalMode || live.current || crewRun.current || folderBusy || !workspace || (chat.workspace && chat.workspace !== workspace.root)) return false
    if ([...backgroundLive.current.values()].includes(chat.id)) return false
    const fresh = mode === 'scheduled'
    const approvingWorkspace = mode === 'approveWorkspace'
    const backend = chat.agent ?? recommendedAgent(preferences, workspace.root)
    const model = taskModel(chat, preferences.models[backend])
    const chatId = chat.id
    const turnId = crypto.randomUUID()
    live.current = { turnId, chatId }
    // A new turn ends whatever the last one was still saying.
    stopSpeaking()
    setRunning(live.current)
    clearForegroundInterrupts()
    setNotice(null)
    const styled = compressedPrompt(prompt, preferences.compression, chat.compressionSent, !chat.session)
    const started: Chat = {
      ...chat,
      compressionSent: styled.sent,
      title: chat.title === 'New task' ? titleFromPrompt(prompt) : chat.title,
      agent: backend, workspace: workspace.root, model: model ?? null,
      items: approvingWorkspace ? chat.items.slice(0, -1) : appendUser(chat.items, prompt),
      state: 'running',
    }
    setChats((previous) => fresh ? [started, ...previous].slice(0, MAX_CHATS)
      : previous.map((item) => item.id === chatId ? started : item))
    if (fresh) setActiveId(chatId)

    const finish = () => {
      if (live.current?.turnId !== turnId) return
      live.current = null
      lastFinish.current = Date.now()
      setRunning(null)
      clearForegroundInterrupts()
      replying.current = false
      setReplyPending(false)
    }
    const speech = turnSpeech(turnId, preferences, setNotice)
    let awaitingWorkspaceApproval = false
    void startTurn({ turnId, chatId: chat.connectionId ?? chatId, prompt: styled.prompt, backend, model,
      effort: chat.effort, session: chat.session,
      readOnly: preferences.approvalMode === 'plan',
      check: preferences.approvalMode === 'plan' ? undefined : preferences.checks[workspace.root],
      trustWorkspace: approvingWorkspace || preferences.trustedWorkspaces.includes(workspace.root),
    }, (event) => {
      if (event.type === 'turnFinished') {
        finish()
        if (event.reason === 'failed' && !awaitingWorkspaceApproval) {
          setNotice((message) => message ?? 'The turn failed. Check the task for details.')
        }
      } else if (event.type === 'turnError') {
        awaitingWorkspaceApproval = event.kind === 'workspaceNotApproved'
      } else if (event.type === 'approvalRequired') {
        // Before the queue: an auto-approved request must never render a card,
        // not even for one frame.
        setInterrupts((queue) => [...queue, { ...event, turnId, chatId }])
      } else if (event.type === 'approvalResolved') {
        setInterrupts((queue) => queue.filter((request) => request.turnId !== turnId || request.interruptId !== event.interruptId))
      } else if (event.type === 'notice') {
        setNotice(event.message)

      } else if (event.type === 'wakeupRequested' || event.type === 'threadMessage') {
        bridgeRef.current(event)
      }
      speech.accept(event)
      tellPhones(chatId, event)
      if (event.type !== 'notice') setChats((previous) => routeEvent(previous, chatId, event))
    }).catch((err) => {
      finish()
      setChats((previous) => routeEvent(previous, chatId, { type: 'turnError', message: errorText(err) }))
    })
    return true
  }, [appliedApproval, folderBusy, preferences, workspace])

  /// Starts a turn that runs beside whatever the user does next. It shares the
  /// event plumbing with `send` (the transcript, approvals, wakeups) but never
  /// takes the foreground slot, plays speech or clears the global banner.
  const sendBackground = useCallback((prompt: string, chat: Chat) => {
    if (appliedApproval !== preferences.approvalMode || preferences.approvalMode === 'plan' || folderBusy || !workspace
      || (chat.workspace && chat.workspace !== workspace.root) || chat.crew || chat.state === 'running'
      || live.current?.chatId === chat.id || [...backgroundLive.current.values()].includes(chat.id)) return false
    const backend = chat.agent ?? recommendedAgent(preferences, workspace.root)
    const model = taskModel(chat, preferences.models[backend])
    const chatId = chat.id
    const turnId = crypto.randomUUID()
    backgroundLive.current.set(turnId, chatId)
    setBackgroundRuns((runs) => [{ turnId, chatId, agent: backend, startedAt: Date.now(), status: 'running' as const },
      ...runs.filter((run) => run.chatId !== chatId)].slice(0, 20))
    const styled = compressedPrompt(prompt, preferences.compression, chat.compressionSent, !chat.session)
    setChats((previous) => previous.map((item) => item.id === chatId ? {
      ...item, compressionSent: styled.sent,
      title: item.title === 'New task' ? titleFromPrompt(prompt) : item.title,
      agent: backend, workspace: workspace.root, model: model ?? null,
      items: appendUser(item.items, prompt), state: 'running' as const,
    } : item))
    const settle = (status: BackgroundRun['status']) => {
      if (!backgroundLive.current.delete(turnId)) return
      setInterrupts((queue) => queue.filter((request) => request.turnId !== turnId))
      setBackgroundRuns((runs) => runs.map((run) => run.turnId === turnId ? { ...run, status, finishedAt: Date.now() } : run))
      if (activeIdRef.current !== chatId) {
        const title = chatsRef.current.find((entry) => entry.id === chatId)?.title ?? 'A background task'
        setNotice(`Background task “${title}” ${status === 'completed' ? 'finished' : status === 'cancelled' ? 'was stopped' : 'failed'}.`)
      }
    }
    void startTurn({ turnId, chatId: chat.connectionId ?? chatId, prompt: styled.prompt, backend, model,
      effort: chat.effort, session: chat.session, background: true,
      check: preferences.checks[workspace.root],
      trustWorkspace: preferences.trustedWorkspaces.includes(workspace.root),
    }, (event) => {
      if (event.type === 'turnFinished') settle(event.reason)
      else if (event.type === 'approvalRequired') setInterrupts((queue) => [...queue, { ...event, turnId, chatId }])
      else if (event.type === 'approvalResolved') {
        setInterrupts((queue) => queue.filter((request) => request.turnId !== turnId || request.interruptId !== event.interruptId))
      } else if (event.type === 'wakeupRequested' || event.type === 'threadMessage') bridgeRef.current(event)
      tellPhones(chatId, event)
      setChats((previous) => routeEvent(previous, chatId, event))
    }).catch((err) => {
      settle('failed')
      setChats((previous) => routeEvent(previous, chatId, { type: 'turnError', message: errorText(err) }))
    })
    return true
  }, [appliedApproval, folderBusy, preferences, workspace])

  /// The schedule engine owns the decisions; this effect only starts turns and
  /// records what happened. The entry is advanced *before* the turn starts, so a
  /// slow backend can never let the same run fire twice.
  useEffect(() => {
    if (!workspace) return
    const root = workspace.root
    const tick = () => {
      if (appliedApproval !== preferences.approvalMode || live.current || crewRun.current || preferences.pauseSchedules) return
      const now = Date.now()
      const due = dueSchedules(preferences.schedules, root, now)
      const afterThread = dueAfterThread(preferences.schedules, root, lastFinish.current)
      const schedule = due[0] ?? afterThread[0]
      if (!schedule) return
      const prompt = promptFor(schedule)
      if (!prompt.trim()) {
        update({ schedules: preferences.schedules.filter((entry) => entry.id !== schedule.id) })
        record(schedule.id, 'failed', 'Empty prompt, so the schedule was removed.')
        return
      }
      if (schedule.origin !== 'user' && !withinLimit(0, bridgeQueue.length, preferences.agentLimit)) {
        record(schedule.id, 'skipped', 'Agent limit reached: ' + prompt)
        return
      }
      const next = advance(schedule, now)
      update({ schedules: next
        ? preferences.schedules.map((entry) => entry.id === schedule.id ? { ...entry, ...next } : entry)
        : preferences.schedules.filter((entry) => entry.id !== schedule.id) })
      const chat = { ...createChat(), agent: schedule.agent, workspace: root }
      if (send(prompt, chat, 'scheduled')) record(schedule.id, 'started', prompt)
      else record(schedule.id, 'failed', 'The task could not start: ' + prompt)
    }
    const timer = setInterval(tick, 5000)
    return () => clearInterval(timer)
  }, [appliedApproval, workspace, preferences, send, update, record, bridgeQueue.length])

  /// Cross-thread starts approved by the user run here, one at a time, always
  /// behind the task the user is already in.
  useEffect(() => {
    // `send` refuses while the approval policy is still being applied; waiting here
    // keeps an approved request queued instead of dropping it as "could not start".
    if (running || crewActive || folderBusy || !workspace || appliedApproval !== preferences.approvalMode) return
    const next = bridgeQueue.find((request) => !request.needsApproval)
    if (!next) return
    const chat = { ...createChat(), agent: next.agent ?? recommendedAgent(preferences, workspace.root),
      workspace: workspace.root }
    // Starting the run is the external action; the queue update follows it, so a
    // start that fails is recorded instead of looking like a lost request.
    void Promise.resolve().then(() => {
      const started = send(next.prompt, chat, 'scheduled')
      record('bridge', started ? 'started' : 'failed',
        (started ? '' : 'Could not start: ') + next.prompt)
      setBridgeQueue((queue) => queue.filter(({ id }) => id !== next.id))
    })
  }, [running, crewActive, folderBusy, workspace, bridgeQueue, send, record, preferences, appliedApproval])

  /// The receiving end of the request file: the only non-user way a turn starts.
  /// Assigned from an effect so the ref never changes during render; without a
  /// dependency array it always points at the newest render's closures.
  useEffect(() => {
    bridgeRef.current = (event) => {
      const prompt = (event.type === 'wakeupRequested' ? event.prompt : event.text).trim().slice(0, 12000)
      if (!prompt) return
      if (!preferences.agentsMaySchedule) {
        setNotice('An agent asked to start another task, but agent scheduling is off.')
        record('bridge', 'denied', prompt)
        return
      }
      if (!withinLimit(running ? 1 : 0, bridgeQueue.length, preferences.agentLimit)) {
        setNotice('The agent limit for this task is reached, so the request was dropped.')
        record('bridge', 'skipped', prompt)
        return
      }
      const agent = event.type === 'wakeupRequested' && event.agent && event.agent in AGENTS
        ? event.agent as AgentId : undefined
      const request: BridgeRequest = { id: crypto.randomUUID(), prompt, agent,
        needsApproval: preferences.askBeforeCrossThread }
      setBridgeQueue((queue) => [...queue, request].slice(0, 20))
      record('bridge', request.needsApproval ? 'queued' : 'approved',
        (request.needsApproval ? 'Approval needed: ' : 'Queued: ') + prompt)
    }
  })

  const answer = async (reply: InterruptReply, request = interrupts[0]) => {
    const turn = request && { turnId: request.turnId }
    if (!request || !turn || replying.current) return
    replying.current = true
    setReplyPending(true)
    try {
      await respondApproval(turn.turnId, request.interruptId, reply)
      setInterrupts((queue) => queue.filter(({ interruptId }) => interruptId !== request.interruptId))
    } catch (err) {
      setNotice(errorText(err))
    } finally {
      replying.current = false
      setReplyPending(false)
    }
  }

  const closeSettings = () => {
    setSettings(false)
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.rail-settings')?.focus())
  }

  const openSettings = (section: Section = 'General', tab = 'Harnesses') => {
    setSettingsPage({ section, tab })
    setSettings(true)
  }
  const stopTurn = () => {
    if (crewRun.current) crewRun.current.cancelled = true
    planGate.current?.resolve('skip')
    stopSpeaking()
    for (const turnId of teamTurns.current.keys()) void cancelTurn(turnId).catch((error) => setNotice(errorText(error)))
    if (live.current) void cancelTurn(live.current.turnId).catch((error) => setNotice(errorText(error)))
  }
  /// Patch the active chat's team run in place. The run is the pipeline strip's
  /// only input, so every stage transition lands here.
  const patchTeamRun = (chatId: string, patch: (run: TeamRun) => TeamRun) => {
    const control = crewRun.current
    const current = control?.chatId === chatId ? patch(control.team) : undefined
    if (control && current) control.team = current
    setChats((previous) => previous.map((chat) => chat.id === chatId && chat.teamRun
      ? { ...chat, teamRun:current ?? patch(chat.teamRun) } : chat))
  }
  const reviewTeamPlan = async (run: CrewControl) => {
    if (!preferences.team.planApproval || automatic.current || run.team.planApproved) {
      patchTeamRun(run.chatId, (team) => ({ ...team, planApproved:true }))
      return
    }
    patchTeamRun(run.chatId, (team) => ({ ...team, awaitingPlan:1 }))
    const decision = await new Promise<string>((resolve) => { planGate.current = { runId:run.id, resolve } })
    planGate.current = null
    if (decision !== 'approve' && decision !== 'skip' && decision.trim()) {
      run.notes.push({ from:'user', text:'User steering after reviewing the plan: ' + decision.trim().slice(0,2000) })
    }
    patchTeamRun(run.chatId, (team) => ({ ...team, awaitingPlan:null, planApproved:!run.cancelled,
      handoffs:run.notes.map((note) => ({ ...note, text:note.text.slice(0,2000) })) }))
  }

  /// Roles for a team run: the configured pipeline workers, then the reporter.
  /// Nova plans and reports, so it is never dropped.
  const teamRoles = (): readonly CrewRole[] => [
    ...teamOrder.slice(0, -1).filter((role) => role === 'nova' || preferences.team.roles[role] !== false),
    'nova',
  ]

  /// Drives one pipeline stage: ralph's iteration loop, the inactivity watchdog,
  /// stage bookkeeping and the handoff the next stage inherits. Shared by the
  /// first run and the retry-failed-stages path.
  const executeStage = async (options: {
    chatId: string; task: string; mode: CrewMode; roles: readonly CrewRole[]
    index: number; role: CrewRole; final: boolean; notes: Handoff[]; run: CrewControl
    history: string
    /// Council stages bring their own prompt, and keep their replies out of the handoffs.
    prompt?: string; record?: boolean
  }): Promise<{ reply: string; ok: boolean }> => {
    const { chatId, task, mode, roles, index, role, final, notes, run, history } = options
    let outcome = { reply: '', ok: false }
    const configuration = preferences.crew[role]
    const stage = run.team.stages[index]
    const backend = (stage.harness as AgentId | undefined) ?? configuration?.agent ?? 'nova'
    const maxIterations = Math.max(1, preferences.team.ralphIterations)
    const timeoutMs = Math.max(1, preferences.team.stageTimeoutMin) * 60_000
    for (const iteration of Array.from({ length:role === 'ralph' ? maxIterations : 1 }, (_, at) => at + 1)) {
      if (run.cancelled) break
      const turnId = crypto.randomUUID()
      const speaker = { role, harness:backend, to: roles[index + 1], stage: turnId, scope: mode, label: stage.label }
      const activeTurn = { turnId, chatId, role, iteration }
      teamTurns.current.set(turnId, activeTurn)
      live.current = teamTurns.current.values().next().value ?? null
      setRunning(live.current)
      setReplyPending(false)
      replying.current = false
      patchTeamRun(chatId, (teamRun) => ({ ...teamRun, stages: teamRun.stages.map(
        (stage, at) => at === index
          ? { ...stage, status: 'running', iteration, stageId: turnId, startedAt: stage.startedAt ?? Date.now() }
          : stage,
      ) }))
      const speech = final ? turnSpeech(turnId, preferences, setNotice) : null
      let reply = ''
      const waiting = new Set<string>()
      let timedOut = false
      let watchdog: number | undefined
      const arm = () => {
        clearTimeout(watchdog)
        if (waiting.size) return
        watchdog = window.setTimeout(() => {
          timedOut = true
          void cancelTurn(turnId).catch(() => {})
        }, timeoutMs)
      }
      const reason: FinishReason = await new Promise<FinishReason>((resolve) => {
        void startTurn({
          turnId, chatId: run.team.stages[index].assignmentId ?? turnId, teamId: run.id, readOnly:run.team.stages[index].readOnly, backend, model: stage.model?.trim() || configuration?.model?.trim() || undefined,
          effort: !stage.harness || stage.harness === configuration?.agent ? configuration?.effort : undefined,
          personality: { role, systemPrompt: stage.systemPrompt?.trim() || configuration?.systemPrompt?.trim() || systemPrompt(role) },
          prompt: withCompression(options.prompt ?? crewPrompt(role, run.team.stages[index].task ?? task, history, notes, mode === 'team', final), preferences.compression),
          trustWorkspace: true, check: final && role !== 'ralph' && role !== 'serena' && role !== 'nora'
            ? preferences.checks[workspace?.root ?? ''] : undefined,
        }, (event) => {
          if (index === run.team.stages.length - 1) speech?.accept(event.type === 'messageFinal' && event.author?.toLowerCase() === role ? { ...event, author:null } : event)
          if (event.type === 'turnStarted' && run.cancelled) void cancelTurn(turnId).catch(() => {})
          if (event.type === 'approvalRequired') {
            waiting.add(event.interruptId)
            clearTimeout(watchdog)
            setInterrupts((queue) => [...queue, { ...event, turnId, chatId, speaker }])
          }
          if (event.type === 'approvalResolved') {
            waiting.delete(event.interruptId)
            setInterrupts((queue) => queue.filter((request) => request.turnId !== turnId || request.interruptId !== event.interruptId))
          }
          if (event.type === 'usage') {
            patchTeamRun(chatId, (teamRun) => ({ ...teamRun, usage: {
              input: teamRun.usage.input + event.input, output: teamRun.usage.output + event.output,
            } }))
          }
          if (event.type === 'messageDelta' || (event.type === 'messageFinal' && !event.plain)) {
            const separator = reply && event.type === 'messageFinal' ? '\n\n' : ''
            reply = (reply + separator + event.text).slice(-8000)
          }
          if (event.type !== 'notice' || event.level !== 'info') {
            setChats((previous) => routeEvent(previous, chatId, event, speaker))
          }
          tellPhones(chatId, event, false)
          if (event.type !== 'turnFinished' && event.type !== 'approvalRequired') arm()
          if (event.type === 'turnFinished') resolve(event.reason)
        }).catch((error) => {
          setChats((previous) => routeEvent(previous, chatId, { type: 'turnError', message: errorText(error) }, speaker))
          resolve('failed')
        })
      }).finally(() => clearTimeout(watchdog))
      teamTurns.current.delete(turnId)
      live.current = teamTurns.current.values().next().value ?? null
      setRunning(live.current)
      setInterrupts((queue) => queue.filter((request) => request.turnId !== turnId))
      // A user stop ends the run; the backend reporting a stage as cancelled on
      // its own must not — it only loses that stage's work.
      if (run.cancelled) break
      if (timedOut) {
        setChats((previous) => routeEvent(previous, chatId, {
          type: 'turnError', message: `${CREW[role].name} was silent for ${preferences.team.stageTimeoutMin} minutes — the stage was cancelled.`,
        }, speaker))
      } else if (reason === 'cancelled') {
        setNotice(CREW[role].name + ' was interrupted before finishing — the team continues without that stage.')
      }
      const parsed = parseRetry(reply)
      const retry = role === 'ralph' && reason === 'completed' && parsed.retry
      const again = retry && iteration < maxIterations
      const status: StageStatus = reason === 'completed' && !timedOut && !retry ? 'done' : 'failed'
      outcome = { reply, ok: status === 'done' }
      if (options.record !== false) notes.push({ from: role, harness:backend, assignmentId:run.team.stages[index].assignmentId, text: retry ? 'Checks failed: ' + parsed.clean : status === 'done'
        ? parsed.clean || 'No written handoff was returned.'
        : 'This stage failed. See the transcript for details and do not treat this work as verified.' })
      patchTeamRun(chatId, (teamRun) => ({
        ...teamRun,
        stages: teamRun.stages.map((stage, at) => at === index
          ? { ...stage, status: again ? 'running' : status, iteration, finishedAt: again ? undefined : Date.now() }
          : stage),
        handoffs: notes.map((note) => ({ ...note, text:note.text.slice(0, 2000) })),
      }))
      if (!retry || iteration >= maxIterations) {
        if (retry) setNotice(`${CREW[role].name} reached the ${maxIterations}-iteration limit. A check still needs attention.`)
        break
      }
    }
    return outcome
  }

  /// Convenes the council in front of the reporting stage. The reporter cannot start
  /// until this resolves, and it resolves approved only from scores `runCouncil`
  /// parsed itself, so the gate is here and not in a prompt the lead could ignore.
  /// Its stages are inserted before the reporter, so the pipeline strip shows them.
  const convene = async (run: CrewControl, chatId: string, task: string, mode: CrewMode, notes: Handoff[], history: string) => {
    const settings = preferences.team.council
    const reviewerHarness = preferences.crew.nora?.agent ?? 'nova'
    const insert = (stages: TeamStage[]) => {
      const at = run.team.stages.length - 1
      patchTeamRun(chatId, (team) => ({ ...team, stages: [...team.stages.slice(0, at), ...stages, ...team.stages.slice(at)] }))
      return stages.map((_, offset) => at + offset)
    }
    const stage = (role: CrewRole, label: string, extra: Partial<TeamStage> = {}): TeamStage => ({
      role, label, harness: preferences.crew[role]?.agent ?? 'nova', model: preferences.crew[role]?.model,
      status: 'pending', iteration: 1, assignmentId: crypto.randomUUID(), ...extra,
    })
    const exec = (index: number, prompt: string, record: boolean) => executeStage({
      // No roles: a council stage hands nothing to the stage after it, so it is not "To Nova".
      chatId, task, mode, roles: [], index, role: run.team.stages[index].role,
      final: false, notes, run, history, prompt, record,
    })
    const ports: CouncilPorts = {
      settings, task,
      context: () => notes.map(({ from, text }) => `${from === 'user' ? 'User' : CREW[from].name}: ${text.slice(0, 1500)}`).join('\n\n'),
      lead: async (kind, prompt) => {
        const [index] = insert([stage('nova', kind === 'convene' ? 'Council · convening' : 'Nova · revising')])
        const turn = await exec(index, prompt, kind === 'revise')
        // Work the lead handed to teammates while fixing runs now, in front of the reporter,
        // so the next round reviews it instead of it slipping in after approval.
        for (;;) {
          const batch = nextTeamBatch(run.team.stages, preferences.agentLimit)
          if (!batch.length || run.cancelled || batch.includes(run.team.stages.length - 1)) break
          await Promise.all(batch.map((at) => executeStage({
            chatId, task, mode, roles: run.team.stages.map(({ role }) => role), index: at,
            role: run.team.stages[at].role, final: false, notes, run, history,
          })))
        }
        return turn
      },
      review: async (jobs) => {
        const results: { ok: boolean; reply: string }[] = []
        // Reviewers only read, so they run together, within the limit that bounds other investigations.
        const size = Math.max(1, preferences.agentLimit - 1)
        for (let from = 0; from < jobs.length; from += size) {
          const chunk = jobs.slice(from, from + size)
          const indices = insert(chunk.map((job) => stage('nora', 'Council · ' + job.lens.split(/[:.]/)[0].slice(0, 40).trim(), {
            harness: reviewerHarness, model: preferences.crew.nora?.model, readOnly: reviewerHarness === 'codex', systemPrompt: REVIEWER_SYSTEM,
          })))
          results.push(...await Promise.all(indices.map((index, at) => exec(index, chunk[at].prompt, false))))
        }
        return results
      },
      cancelled: () => run.cancelled,
      progress: (state) => patchTeamRun(chatId, (team) => ({ ...team, council: state })),
    }
    const outcome = await runCouncil(ports)
    if (outcome.cancelled) return outcome
    const verdict = outcome.approved
      ? `The council approved the work in round ${outcome.rounds} (lowest score ${outcome.lowest}/10, target ${settings.targetScore}).`
      : `The council did NOT approve the work: the lowest score was ${outcome.lowest}/10 after ${outcome.rounds} round${outcome.rounds === 1 ? '' : 's'} (target ${settings.targetScore}). Report it as unfinished, list the unresolved problems below, and do not claim the task is complete.\n\n`
        + outcome.flagged.map(({ lens, score, issues }) => `${lens} (${score}/10): ${issues.slice(0, 1200)}`).join('\n\n')
    notes.push({ from: 'nova', text: verdict })
    patchTeamRun(chatId, (team) => ({ ...team, handoffs: notes.map((entry) => ({ ...entry, text: entry.text.slice(0, 2000) })) }))
    const message = outcome.approved ? `Council approved in round ${outcome.rounds}.`
      : `Council did not approve after ${outcome.rounds} round${outcome.rounds === 1 ? '' : 's'}: lowest ${outcome.lowest}/10, target ${settings.targetScore}.`
    setChats((previous) => routeEvent(previous, chatId, { type: 'notice', level: outcome.approved ? 'info' : 'warning', message }))
    return outcome
  }

  const sendCrew = (task: string, mode: CrewMode) => {
    if (live.current || crewRun.current || !workspace || folderBusy || wrongFolder) return false
    if (!preferences.trustedWorkspaces.includes(workspace.root)) {
      setOfferedWorkspace(workspace.root)
      return false
    }
    stopSpeaking()
    const chatId = active.id
    const roles = mode === 'team' ? teamRoles() : [mode]
    const history = active.items.flatMap((item) => {
      if (item.kind === 'user' && item.recipient === mode) {
        return ['User: ' + item.text.slice(0, 2000)]
      }
      if (item.kind === 'assistant' && !item.provisional && item.speaker &&
        (item.speaker.scope ?? (item.speaker.to ? 'team' : item.speaker.role)) === mode) {
        return [speakerName(item.speaker) + ': ' + item.text.slice(0, 2000)]
      }
      return []
    }).slice(-8).join('\n\n')
    const notes: Handoff[] = []
    const stages: TeamStage[] = roles.map((role) => ({ role, status:'pending', iteration:1, assignmentId:crypto.randomUUID(),
      harness:preferences.crew[role]?.agent ?? 'nova', model:preferences.crew[role]?.model, systemPrompt:preferences.crew[role]?.systemPrompt, readOnly:role === 'nora' && preferences.crew[role]?.agent === 'codex' }))
    const team: TeamRun = { id:crypto.randomUUID(), task, stages, startedAt:Date.now(), usage:{ input:0, output:0 }, handoffs:[], awaitingPlan:null }
    const run: CrewControl = { cancelled:false, id:team.id, chatId, team, notes, delegated:false }
    crewRun.current = run
    setCrewActive(true)
    setNotice(null)
    setChats((previous) => previous.map((chat) => chat.id === chatId ? {
      ...chat, workspace: workspace.root, state: 'running', items: appendUser(chat.items, task, mode),
      title: chat.title === 'New task' ? titleFromPrompt(task) : chat.title,
      teamRun: team,
    } : chat))

    const councilOn = mode === 'team' && Boolean(active.council)
    let councilRan = false
    void (async () => {
      await beginTeam(run.id, preferences.agentLimit)
      for (;;) {
        const batch = nextTeamBatch(run.team.stages, preferences.agentLimit)
        if (!batch.length || run.cancelled) break
        // The reporter is the last stage and starts only when the work before it is done:
        // with Council on, that is the moment the reviewers must be heard first.
        if (councilOn && !councilRan && batch.includes(run.team.stages.length - 1)) {
          councilRan = true
          await convene(run, chatId, task, mode, notes, history)
          continue
        }
        const currentRoles = run.team.stages.map(({ role }) => role)
        await Promise.all(batch.map((index) => executeStage({ chatId, task, mode, roles:currentRoles, index,
          role:currentRoles[index], final:index === currentRoles.length - 1, notes, run, history })))
        const index = batch[0]
        if (run.cancelled) break
        if (mode === 'team' && index === 0 && notes.length) {
          if (run.team.stages[0].status === 'failed' && preferences.team.planApproval && !automatic.current) break
          await reviewTeamPlan(run)
        }
        if (run.cancelled) break
      }
    })().finally(() => {
      void finishTeam(run.id).catch((error) => setNotice(errorText(error)))
      crewRun.current = null
      planGate.current = null
      setCrewActive(false)
      live.current = null
      setRunning(null)
      clearForegroundInterrupts()
      setReplyPending(false)
      replying.current = false
      setChats((previous) => previous.map((chat) => chat.id === chatId ? {
        ...chat, state: 'idle',
        teamRun: chat.teamRun ? {
          ...chat.teamRun, finishedAt: Date.now(),
          stages: chat.teamRun.stages.map((stage) => (stage.status === 'running' || stage.status === 'pending')
            ? { ...stage, status: 'failed' as StageStatus, finishedAt: Date.now() } : stage),
        } : undefined,
      } : chat))
    }).catch((error) => setNotice(errorText(error)))
    return true
  }
  /// Re-runs only the failed stages of the last team run, replaying the recorded
  /// handoffs so the retry picks up where the run stopped.
  const retryTeamStages = () => {
    const run = active.teamRun ? structuredClone(active.teamRun) : undefined
    if (!run || live.current || !workspace || folderBusy || wrongFolder) return
    if (!preferences.trustedWorkspaces.includes(workspace.root)) {
      setOfferedWorkspace(workspace.root)
      return
    }
    const failed = run.stages
      .map((stage, index) => ({ stage, index }))
      .filter(({ stage }) => stage.status === 'failed')
    if (!failed.length) return
    const chatId = active.id
    const cancelled: CrewControl = { cancelled:false, id:run.id, chatId, team:run, notes:run.handoffs.slice(), delegated:true }
    crewRun.current = cancelled
    setCrewActive(true)
    setNotice(null)
    const notes = cancelled.notes
    const history = active.items.flatMap((item) => {
      if (item.kind === 'user' && item.recipient === 'team') return ['User: ' + item.text.slice(0, 2000)]
      if (item.kind === 'assistant' && !item.provisional && item.speaker &&
        (item.speaker.scope ?? 'team') === 'team') {
        return [speakerName(item.speaker) + ': ' + item.text.slice(0, 2000)]
      }
      return []
    }).slice(-8).join('\n\n')
    patchTeamRun(chatId, (teamRun) => ({
      ...teamRun, finishedAt: undefined, interrupted:false, planApproved:failed.some(({ index }) => index === 0) ? false : teamRun.planApproved, handoffs: notes,
      stages: teamRun.stages.map((stage, index) =>
        failed.some(({ index: at }) => at === index)
          ? { ...stage, status: 'pending', startedAt: undefined, finishedAt: undefined } : stage),
    }))
    void (async () => {
      await beginTeam(run.id, preferences.agentLimit)
      if (run.stages.length > 1 && run.stages[0].role === 'nova' && run.stages[0].status === 'done') await reviewTeamPlan(cancelled)
      const reporter = run.stages.length - 1
      for (const { index: failedIndex } of failed) {
        // The council's stages sit in front of the reporter, so its index moves.
        if (failedIndex === reporter && active.council && !cancelled.cancelled) {
          await convene(cancelled, chatId, run.task, 'team', notes, history)
          if (cancelled.cancelled) break
        }
        const index = failedIndex === reporter ? cancelled.team.stages.length - 1 : failedIndex
        const role = cancelled.team.stages[index].role
        await executeStage({
          chatId, task: run.task, mode: 'team', roles: cancelled.team.stages.map(({ role }) => role),
          index, role, final: failedIndex === reporter, notes, run: cancelled, history,
        })
        if (cancelled.cancelled) break
        if (index === 0 && role === 'nova' && run.stages.length > 1) {
          if (cancelled.team.stages[0].status === 'failed' && preferences.team.planApproval && !automatic.current) break
          await reviewTeamPlan(cancelled)
        }
      }
    })().finally(() => {
      void finishTeam(run.id).catch((error) => setNotice(errorText(error)))
      crewRun.current = null
      setCrewActive(false)
      live.current = null
      setRunning(null)
      clearForegroundInterrupts()
      setReplyPending(false)
      replying.current = false
      setChats((previous) => previous.map((chat) => chat.id === chatId ? {
        ...chat, state: 'idle',
        teamRun: chat.teamRun ? { ...chat.teamRun, finishedAt: Date.now() } : undefined,
      } : chat))
    }).catch((error) => setNotice(errorText(error)))
  }
  const launchTerminal = () => void openNovaTerminal().catch((error) => setNotice(errorText(error)))
  /// What a generated component may do, always on the user's click. Its
  /// messages skip slash commands: a button must not be able to run one.
  const genUI: GenUIActions = {
    send: (text) => { if (active.crew) sendCrew(text, active.crew); else send(text, active) },
    openArtifact: (id) => { setArtifactToOpen({ id, nonce: Date.now() }); setView('Artifacts') },
    openFile: (path) => { setFileToOpen({ path, nonce: Date.now() }); setView('Files') },
  }
  const submit = (text: string) => {
    const address = addressedCrew(text)
    if (address) return Boolean(address.task) && sendCrew(address.task, address.mode)
    const match = /^\/([\w?:-]+)(?:\s+([\s\S]+))?$/.exec(text)
    if (!match) return active.crew ? sendCrew(text, active.crew) : send(text, active)
    const name = match[1].toLowerCase()
    const args = match[2]
    const desktop = desktopSlashCommands.find((command) => command.name === name)
    if (desktop?.canonical === 'compress') {
      const next = parseCompression(args, preferences.compression)
      if (!next) setNotice('Use /compress caveman or ponytail, then lite, full or ultra. /compress off turns it off.')
      else { update({ compression: next }); setNotice(describeCompression(next)) }
      return true
    }
    if (desktop?.canonical === 'transcript') {
      void navigator.clipboard.writeText(transcriptMarkdown(active.title, active.items, backendName))
        .then(() => setNotice('Transcript copied as Markdown.'), (error) => setNotice(errorText(error)))
      return true
    }
    if (desktop && !args) {
      switch (desktop.canonical) {
        case 'new': addTasks([startChat(preferences.team.council.startNew)]); return true
        case 'stop':
          if (running) stopTurn()
          else setNotice('No turn is running.')
          return true
        case 'settings':
        case 'theme': openSettings(); return true
        case 'auth': openSettings('Agents', 'Providers'); return true
        case 'mcp': openSettings('Connections'); return true
        case 'terminal':
          if (!workspace || folderBusy || wrongFolder) {
            setNotice('Open the task folder to use its terminal.')
            return false
          }
          setDock('open')
          return true
      }
    }
    if (agent !== 'nova') return send(text, active)
    const command = novaSlashCommands.find((entry) => entry.name === name || entry.name === name.replaceAll('_', '-'))
    if (command?.surface === 'terminal' || (!args && name === 'restore') || desktop?.canonical === 'mcp'
        || desktop?.canonical === 'model' || desktop?.canonical === 'auth') {
      if (!workspace || folderBusy || wrongFolder) {
        setNotice('Open the task folder to continue in Nova’s terminal.')
        return false
      }
      setNotice(null)
      setTerminalCommand({ chatId: active.id, text })
      return true
    }
    setTerminalCommand(null)
    return send(command ? `/${command.canonical}${args ? ` ${args}` : ''}` : text, active)
  }

  // The listeners registered at mount call through these refs, so a launcher
  // keystroke always uses the current render's state. Assigned from an effect
  // because a ref must not change during render.
  useEffect(() => { submitRef.current = submit })

  /// Runs a prompt in one task, whether or not it is open. A tool that asked for
  /// another task switches to it and settles when the composer's own path has
  /// run, so the answer it returns is the real outcome rather than a guess.
  /// Starts a prompt in a task from a remote caller (a harness tool or a phone).
  /// A task bound to a folder that is not open, or given one (`folder`), opens
  /// that folder first, so a phone can start work while NovaDesk shows another
  /// folder or none.
  const startIn = (chatId: string, text: string, folder?: string) => new Promise<boolean>((resolve) => {
    const chat = chats.find(({ id }) => id === chatId)
    if (live.current || crewRun.current || deferredSend.current || !chat) {
      resolve(false)
      return
    }
    if (folder && !chat.workspace) {
      setChats((previous) => previous.map((entry) => entry.id === chatId ? { ...entry, workspace: folder } : entry))
    }
    const root = chat.workspace ?? folder ?? workspace?.root ?? null
    if (!root) {
      resolve(false)
      return
    }
    if (chatId === active.id && workspace?.root === root && (chat.workspace || !folder)) {
      resolve(submitRef.current(text))
      return
    }
    deferredSend.current = { chatId, text, settle: resolve, root }
    setActiveId(chatId)
    if (workspace?.root !== root) {
      void openFolder(root).then((opened) => {
        // The folder change was refused (a busy editor, a running turn) or failed.
        if (deferredSend.current?.chatId === chatId && opened !== root) {
          deferredSend.current = null
          resolve(false)
        }
      })
    }
  })

  useEffect(() => {
    const request = deferredSend.current
    if (!request || request.chatId !== active.id || (request.root && workspace?.root !== request.root)) return
    deferredSend.current = null
    request.settle(submitRef.current(request.text))
  }, [active.id, active.workspace, workspace?.root])

  /// The handler the tool bridge calls. Kept in a ref updated after every
  /// render so the listener registered once still answers from current state.
  useLayoutEffect(() => {
    const tasks = taskTools({
      chats: () => chats,
      activeId: () => active.id,
      liveChat: () => live.current?.chatId ?? null,
      open: (id) => {
        setActiveId(id)
        setView('Chat')
        void getCurrentWindow().setFocus().catch(() => {})
      },
      create: (title, agent) => {
        const chat: Chat = { ...createChat(), title, ...(agent ? { agent } : {}) }
        addTasks([chat])
        return chat
      },
      update: (id, patch) => setChats((previous) => previous.map(
        (chat) => chat.id === id ? { ...chat, ...patch } : chat)),
      archive: (id) => {
        // Same rule as the rail's ×: deleting under a live turn would leave the
        // stream with nowhere to land.
        if (live.current?.chatId === id || crewRun.current?.chatId === id || backgroundTurnFor(id)) return 'Stop the running turn before deleting this task.'
        const index = chats.findIndex((chat) => chat.id === id)
        const remaining = chats.filter((chat) => chat.id !== id)
        if (!remaining.length) remaining.push(createChat())
        setChats(remaining)
        if (activeId === id) setActiveId(remaining[Math.min(index, remaining.length - 1)].id)
        return null
      },
      start: startIn,
      workspace: () => workspace?.root ?? null,
      projects: () => preferences.projects.map(({ root, name }) => ({ root, name })),
    })
    toolHandler.current = async (name, args) => {
      if (name.startsWith('team_')) return teamTools({
        preferences, run:() => crewRun.current, patch:patchTeamRun,
        message:(chatId, message) => setChats((previous) => routeEvent(previous, chatId, { type:'notice', level:'info', message })),
      })(name, args)
      if (name === 'deliver_queued_message') {
        if (typeof args.chatId !== 'string' || typeof args.text !== 'string') throw new Error('Invalid queued message')
        // The queue is keyed by the id the turn ran under, which is the
        // connection id after a harness switch; the rail knows the task id.
        const target = chats.find((chat) => chat.id === args.chatId || chat.connectionId === args.chatId)?.id ?? args.chatId
        if (await startIn(target, args.text)) return true
        const message = 'A queued message could not start and will stay in the queue.'
        setNotice(message)
        throw new Error(message)
      }
      if (name === 'ask_user') {
        // The scope names the task by the id its turn ran under; the rail may
        // know it by its own id after a harness switch.
        const asked = typeof args.chatId === 'string' ? chats.find((chat) => chat.id === args.chatId || chat.connectionId === args.chatId) : undefined
        const question = parseQuestion({ ...args, chatId: asked?.id }, live.current?.chatId ?? active.id, crypto.randomUUID())
        setQuestions((pending) => [...pending, question])
        if (question.chatId !== active.id) {
          const title = chats.find((chat) => chat.id === question.chatId)?.title ?? 'A task'
          setNotice(`“${title}” is asking you a question.`)
        }
        void notifyPhones('question', { question: question.question }, chats.find((chat) => chat.id === question.chatId)?.title || 'NovaDesk', question.chatId)
        return new Promise<QuestionAnswer>((resolve) => questionReplies.current.set(question.id, resolve))
      }
      // A paired phone reads and answers the questions waiting in a task. Rust lets
      // only a phone ask for these (and reads them itself for read_task), never an agent.
      if (name === 'phone_questions') {
        return questions.filter((question) => question.chatId === args.taskId).map((question) => ({
          id: question.id, text: question.question, options: question.options,
          multiple: question.multiple, freeText: question.allowFreeText,
        }))
      }
      // A paired phone previews an image a task read or saved: only a path one of the
      // task's tool calls named, and Rust reads and shrinks the file itself.
      if (name === 'phone_image_path') {
        const chat = chats.find((entry) => entry.id === args.taskId)
        const path = typeof args.path === 'string' ? args.path : ''
        const escaped = JSON.stringify(path).slice(1, -1)
        // A tool that read the file names it in its input; one that saved it (a screenshot), in its output.
        const names = (text = '') => text.includes(path) || text.includes(escaped)
        const read = chat?.items.some((item) => item.kind === 'tool' && (names(item.input) || names(item.output)))
        if (!path || !read) throw new Error('That image is not one this task read.')
        return { workspace: chat?.workspace ?? null }
      }
      if (name === 'answer_question') {
        const question = questions.find((entry) => entry.id === args.id && entry.chatId === args.taskId)
        if (!question) throw new Error('That question was already answered.')
        if (args.skip === true) {
          settleQuestion(question.id, skipped('The user skipped the question.'))
          return { ok: true }
        }
        const selected = Array.isArray(args.selected) ? args.selected.filter((index): index is number => Number.isInteger(index)) : []
        const answer = answerFor(question, selected, typeof args.text === 'string' ? args.text : '')
        if (!answer.answer) throw new Error('Choose an option or type an answer.')
        settleQuestion(question.id, answer)
        return { ok: true }
      }
      // NovaConnect's mode pill. Rust lets only a paired phone ask for these, never an agent.
      if (name === 'read_modes' || name === 'set_mode') {
        const chat = chats.find((entry) => entry.id === args.taskId)
        if (!chat) throw new Error('That task is gone.')
        const working = (id: string) => live.current?.chatId === id || crewRun.current?.chatId === id || Boolean(backgroundTurnFor(id))
        const state: ModeState = {
          approvalMode: preferences.approvalMode, compression: preferences.compression,
          crew: chat.crew, council: Boolean(chat.council),
          agent: chat.agent ?? recommendedAgent(preferences, workspace?.root),
          busy: working(chat.id), anyBusy: Boolean(live.current || crewRun.current || backgroundLive.current.size),
        }
        if (name === 'read_modes') return { modes: phoneModes(state) }
        const patch = changeMode(state, args.id, args.value)
        if (patch.preferences) update(patch.preferences)
        if (patch.chat) setChats((previous) => previous.map((entry) => entry.id === chat.id ? { ...entry, ...patch.chat } : entry))
        return { modes: phoneModes({ ...state, ...patch.preferences, ...patch.chat }) }
      }
      if (name !== 'open_browser') return tasks(name, args)
      if (typeof args.url !== 'string') throw new Error('url is required')
      if (settings || browserOpening.current || document.querySelector('dialog:modal, [popover]:popover-open')) throw new Error('The browser pane is busy. Close the open menu or dialog and try again.')
      browserOpening.current = true
      try {
        const url = args.url
        const opened = await new Promise<string>((settle) => {
          setBrowserTarget({ url, settle })
          setView('Preview')
        })
        return { opened }
      } finally {
        browserOpening.current = false
        setBrowserTarget(null)
      }
    }
  })

  /// One listener for the whole session: Rust emits nova:tool-call and waits on
  /// a one-shot for the answer, so a second registration would answer twice.
  useEffect(() => {
    let dispose: (() => void) | null = null
    let cancelled = false
    void startToolBridge(() => (name, args) => toolHandler.current(name, args))
      .then((off) => { if (cancelled) off(); else dispose = off })
      .catch(() => {})
    return () => {
      cancelled = true
      if (dispose) dispose()
    }
  }, [])
  /// Live steering is negotiated per session, so the composer re-reads what the
  /// running harness accepts while a turn is live; a stale "no" only means the
  /// message is queued instead of injected.
  const [capabilities, setCapabilities] = useState<Record<string, HarnessCapabilities>>({})
  const anyBackground = backgroundRuns.some((run) => run.status === 'running')
  useEffect(() => {
    if (!running && !anyBackground) return
    const read = () => void agentCapabilities().then(setCapabilities).catch(() => {})
    const first = setTimeout(read, 300)
    const timer = setInterval(read, 3000)
    return () => { clearTimeout(first); clearInterval(timer) }
  }, [running, anyBackground])
  /// Whether the turn running in a task can take guidance now. Team stages
  /// (a role on the foreground run) are never steered from the composer.
  const canSteerChat = (chatId: string) => {
    const background = backgroundRuns.find((run) => run.chatId === chatId && run.status === 'running')
    if (background) return Boolean(capabilities[background.agent]?.steering)
    if (!running || running.chatId !== chatId || running.role) return false
    const agent = chats.find((chat) => chat.id === chatId)?.agent
    return Boolean(agent && capabilities[agent]?.steering)
  }

  /// Sends guidance into the running turn when its harness can take it, and
  /// otherwise queues it to start as soon as the turn ends. Resolves whether the
  /// text was accepted either way, so the composer only clears on success.
  const steer = async (chatId: string, text: string, from = '') => {
    const backgroundTurn = backgroundTurnFor(chatId)
    const run = backgroundTurn ? { turnId: backgroundTurn, chatId } : live.current
    const chat = chats.find((entry) => entry.id === chatId)
    if (!chat || !text.trim()) return false
    if (run && run.chatId === chatId && canSteerChat(chatId)) {
      try {
        await steerTurn(run.turnId, text)
        setChats((previous) => previous.map((entry) => entry.id === chatId ? { ...entry, items: appendSteer(entry.items, text) } : entry))
        return true
      } catch (error) {
        setNotice(errorText(error))
        return false
      }
    }
    try {
      await queueMessage(chat.connectionId ?? chat.id, text)
      setChats((previous) => routeEvent(previous, chatId, { type: 'notice', level: 'info',
        message: `Queued${from}: “${text.slice(0, 120)}${text.length > 120 ? '…' : ''}” starts when this turn ends.` }))
      return true
    } catch (error) {
      setNotice(errorText(error))
      return false
    }
  }

  /// NovaConnect: paired devices read a small snapshot of the linked task.
  /// Streaming changes the chat on every delta, so publishing waits for a
  /// quiet half second instead of crossing IPC per token.
  const linkedChat = linkedTask ? chats.find((chat) => chat.id === linkedTask) : undefined
  const linkedWaiting = Boolean(linkedChat && (interrupts.some((request) => request.chatId === linkedChat.id)
    || questions.some((question) => question.chatId === linkedChat.id)))
  /// A question whose task stopped running can no longer be answered: its tool
  /// call is told so instead of waiting out the half hour.
  useEffect(() => {
    for (const question of questions) {
      const chat = chats.find((entry) => entry.id === question.chatId)
      if (!chat || chat.state !== 'running') {
        queueMicrotask(() => settleQuestion(question.id, skipped('The task stopped before the question was answered.')))
      }
    }
  })
  useEffect(() => {
    const timer = setTimeout(() => {
      void publishNovaConnect(linkedChat ? {
        taskId: linkedChat.id, title: linkedChat.title, state: linkedChat.state,
        agent: AGENTS[linkedChat.agent ?? 'nova']?.name ?? String(linkedChat.agent ?? ''),
        lastReply: lastReply(linkedChat.items), waiting: linkedWaiting,
      } : null).catch(() => {})
    }, 500)
    return () => clearTimeout(timer)
  }, [linkedChat, linkedWaiting])
  /// A linked task that was deleted unlinks itself.
  useEffect(() => {
    if (linkedTask && !chats.some((chat) => chat.id === linkedTask)) queueMicrotask(() => linkTask(null))
  })

  const novaConnectRef = useRef<(kind: 'message' | 'stop', payload: { deviceName?: string; text?: string }) => void>(() => {})
  useEffect(() => {
    novaConnectRef.current = (kind, payload) => {
      const chat = linkedTask ? chats.find((entry) => entry.id === linkedTask) : undefined
      if (!chat) return
      const from = payload.deviceName ? ` from ${payload.deviceName}` : ''
      const note = (message: string) => setChats((previous) => routeEvent(previous, chat.id, { type: 'notice', level: 'info', message }))
      if (kind === 'stop') {
        const background = backgroundTurnFor(chat.id)
        if (background) {
          note('NovaConnect: stop requested' + from + '.')
          void cancelTurn(background).catch(() => {})
        } else if (live.current?.chatId === chat.id || crewRun.current?.chatId === chat.id) {
          note('NovaConnect: stop requested' + from + '.')
          stopTurn()
        }
        return
      }
      const text = (payload.text ?? '').trim()
      if (!text) return
      const runningHere = live.current?.chatId === chat.id || crewRun.current?.chatId === chat.id || Boolean(backgroundTurnFor(chat.id))
      if (!runningHere) {
        void startIn(chat.id, text).then((started) => {
          if (!started) {
            void queueMessage(chat.connectionId ?? chat.id, text)
              .then(() => note('NovaConnect: a message' + from + ' is queued until the running task finishes.'))
              .catch((error) => setNotice(errorText(error)))
          }
        })
        return
      }
      if (live.current?.chatId === chat.id || backgroundTurnFor(chat.id)) {
        void steer(chat.id, text, ' via NovaConnect' + from)
        return
      }
      void queueMessage(chat.connectionId ?? chat.id, text)
        .then(() => note('NovaConnect: a message' + from + ' is queued for when this turn ends.'))
        .catch((error) => setNotice(errorText(error)))
    }
  })
  useEffect(() => {
    const message = listen<{ deviceName: string; text: string }>('novaconnect:message', ({ payload }) => novaConnectRef.current('message', payload))
    const stop = listen<{ deviceName: string }>('novaconnect:stop', ({ payload }) => novaConnectRef.current('stop', payload))
    return () => {
      void message.then((off) => off()).catch(() => {})
      void stop.then((off) => off()).catch(() => {})
    }
  }, [])

  const bridge = bridgeQueue.find((request) => request.needsApproval)
  /// Read only to keep the transport dock from repeating the buttons the reply
  /// row is already showing; the row itself owns pause and stop.
  const playback = useSyncExternalStore(subscribePlayback, playbackSnapshot)
  const activeBackground = backgroundRuns.find((run) => run.chatId === active.id && run.status === 'running')
  const busy = running?.chatId === active.id || (crewActive && active.state === 'running') || Boolean(activeBackground)
  const interrupt = busy ? interrupts.find((request) => request.chatId === active.id) ?? (activeBackground ? undefined : interrupts[0]) : undefined
  const activeQuestion = questions.find((question) => question.chatId === active.id)
  const work = interrupt ? 'Waiting for approval' : activeQuestion ? 'Waiting for your answer'
    : lastItem?.kind === 'tool' && lastItem.ok === undefined ? `Running ${lastItem.label}`
      : lastItem?.kind === 'assistant' ? 'Writing response' : 'Working'
  const selectModel = ({ agent: nextAgent, model, effort }: ModelSelection, role?: CrewRole) => {
    if (live.current?.chatId === active.id || crewRun.current?.chatId === active.id || backgroundTurnFor(active.id)) return
    if (role) {
      setPreferences(previous => ({ ...previous,
        crew: {...previous.crew, [role]: {...previous.crew[role], agent:nextAgent, model:model ?? undefined, effort}},
        recentModels: [{agent:nextAgent, model, effort}, ...previous.recentModels.filter(entry => entry.agent !== nextAgent || entry.model !== model)].slice(0,12),
      }))
      return
    }
    if (preferences.approvalMode === 'plan' && nextAgent !== 'codex') update({ approvalMode: 'standard' })
    const switched = nextAgent !== agent
    const connectionId = switched ? crypto.randomUUID() : active.connectionId
    setChats((previous) => previous.map((chat) => chat.id === active.id ? {
      ...chat, agent: nextAgent, model, effort, connectionId,
      session: switched ? undefined : chat.session,
      items: switched ? chat.items.map((item) => item.kind === 'assistant' && !item.author
        ? { ...item, author: backendName } : item) : chat.items,
    } : chat))
    setPreferences((previous) => ({
      ...previous,
      recentModels: [{ agent: nextAgent, model, effort }, ...previous.recentModels.filter(
        (entry) => entry.agent !== nextAgent || entry.model !== model,
      )].slice(0, 12),
    }))
  }

  /// A card opens its task, which means the transcript: the board is a way into a
  /// task, not a place to read one.
  const openChat = (id: string) => withViewTransition(() => {
    setActiveId(id)
    setView('Chat')
  })

  const moveChat = (id: string, column: Column) => setChats((previous) => previous.map(
    (chat) => chat.id === id ? { ...chat, column } : chat))

  return (
    <>
      <div className="shell" hidden={settings || botsOpen}>
        <Sidebar chats={chats} activeId={active.id} workspace={workspace}
          open={sidebarOpen} onToggle={() => setSidebarOpen((open) => !open)}
          onTeams={() => {
            const existing = chats.find((chat) => chat.crew === 'team' && chat.workspace === workspace?.root)
            if (existing) setActiveId(existing.id)
            else addTasks([{ ...createChat(), title:'Team workspace', crew:'team', workspace:workspace?.root }])
            setView('Chat')
          }}
          onBots={() => setBotsOpen(true)}
          onSelect={(id) => withViewTransition(() => setActiveId(id))}
          width={railWidth} onWidth={setRailWidth}
          onRename={(id, title) => {
            if (title.trim()) setChats((previous) => previous.map((chat) =>
              chat.id === id ? { ...chat, title: title.trim().slice(0, 120) } : chat))
          }}
          onPin={(id) => setChats((previous) => previous.map((chat) =>
            chat.id === id ? { ...chat, pinned: !chat.pinned } : chat))}
          onDelete={(id) => {
            // Deleting under a live turn would leave the stream with nowhere to
            // land, so say why instead of closing the menu on a no-op.
            if (live.current?.chatId === id || crewRun.current?.chatId === id || backgroundTurnFor(id)) {
              setNotice('Stop the running turn before deleting this task.')
              return
            }
            const index = chats.findIndex((chat) => chat.id === id)
            const remaining = chats.filter((chat) => chat.id !== id)
            if (!remaining.length) remaining.push(createChat())
            setChats(remaining)
            // The neighbour, not the top: deleting from the middle of the list
            // should not cost the reader their place.
            if (activeId === id) setActiveId(remaining[Math.min(index, remaining.length - 1)].id)
          }}
          onNew={() => addTasks([startChat(preferences.team.council.startNew)])} onOpenFolder={() => void openFolder()}
          onSettings={() => openSettings()} folderBusy={folderBusy || Boolean(running)} />

        <div className="viewbar">
          <ViewSwitcher view={view} dock={dock} onSelect={selectView}
            onToggleDock={() => setDock((current) => current === 'closed' ? 'open' : 'closed')} />
          <RunningAgents runs={activeRuns(running, chats, backgroundRuns)}
            background={backgroundRuns.map((run) => ({ ...run,
              title: chats.find((chat) => chat.id === run.chatId)?.title ?? 'Deleted task',
              waiting: run.status === 'running' && interrupts.some((request) => request.turnId === run.turnId) }))}
            onStop={(turnId) => void cancelTurn(turnId).catch((error) => setNotice(errorText(error)))}
            onClear={() => setBackgroundRuns((runs) => runs.filter((run) => run.status === 'running'))}
            onSelect={(id) => { setActiveId(id); selectView('Chat') }} />
        </div>

        <main className="main">
          {preferences.wallpaper && <Sky still={preferences.still} />}
          {active.crew === 'team' && <section className="teams-workspace" aria-label="Teams workspace">
            <header><h1>Teams</h1><span>Nova coordinates · one editor at a time</span></header>
            <details><summary>Members and run settings</summary><TeamMembers preferences={preferences} update={update} /></details>
          </section>}
          <GenUIContext value={genUI}>
            <ChatLog key={active.id} items={active.items} busy={busy}
              markdown={preferences.markdown} backend={backendName} workspaceReady={!!workspace}
              compact={preferences.compactConversation} expandTools={preferences.expandToolActivity}
              onFork={forkFrom} />
          </GenUIContext>
          {interrupt?.speaker && <small className="approval-owner">{CREW[interrupt.speaker.role].name} · {interrupt.speaker.harness ?? preferences.crew[interrupt.speaker.role]?.agent ?? 'nova'} · {interrupt.turnId.slice(0,8)}</small>}
          {activeQuestion && !interrupt && <AskUser key={activeQuestion.id} question={activeQuestion}
            agent={AGENTS[agent]?.name ?? 'The agent'}
            onAnswer={(answer) => settleQuestion(activeQuestion.id, answer ?? skipped('The user skipped the question.'))} />}
          {interrupt && <Interrupt key={interrupt.turnId + interrupt.interruptId} request={interrupt} pending={replyPending}
            onReply={(reply) => void answer(reply, interrupt)} />}
          {bridge && <div className="approval bridge-approval">
            <div className="approval-detail" role="status">
              <strong>Start another task?</strong>
              <p><code>{bridge.prompt.slice(0, 240)}</code></p>
              <span>An agent asked Nova to start this task. Nothing runs until you approve; a denial is
                written to the Schedules activity log.</span>
            </div>
            <div className="approval-actions">
              <button type="button" className="approve" onClick={() => {
                setBridgeQueue((queue) => queue.map((entry) => entry.id === bridge.id
                  ? { ...entry, needsApproval: false } : entry))
                record('bridge', 'approved', bridge.prompt)
              }}>Approve</button>
              <button type="button" className="deny" onClick={() => {
                setBridgeQueue((queue) => queue.filter(({ id }) => id !== bridge.id))
                record('bridge', 'denied', bridge.prompt)
              }}>Deny</button>
            </div>
          </div>}
          {notice && <div className="notice" role="status">
            <span>{notice}</span><button type="button" className="ghost" onClick={() => setNotice(null)} aria-label="Dismiss notice">×</button>
          </div>}
          {wrongFolder && <div className="notice">
            <span>This task belongs to a different folder.</span>
            <button type="button" className="ghost" disabled={Boolean(running) || folderBusy}
              onClick={() => void openFolder(active.workspace)}>Reopen task folder</button>
          </div>}
          {terminalCommand?.chatId === active.id && !wrongFolder && <div className="approval terminal-command">
            <span>Run <code>{terminalCommand.text}</code> in Nova’s interactive terminal.</span>
            <div className="approval-actions">
              <button type="button" onClick={() => void navigator.clipboard.writeText(terminalCommand.text)
                .then(() => setNotice('Command copied.'), (error) => setNotice(errorText(error)))}>Copy command</button>
              <button type="button" onClick={launchTerminal} disabled={!workspace || folderBusy}>Open Nova terminal</button>
              <button type="button" className="ghost" aria-label="Dismiss terminal command" onClick={() => setTerminalCommand(null)}>×</button>
            </div>
          </div>}
          {workspace && (offerWorkspaceApproval || needsWorkspaceApproval) && (
            <div className="approval">
              <div className="approval-detail" role="status">
                <strong>Trust this folder for Nova?</strong>
                <p><code>{workspace.root}</code></p>
                <span>Nova can read files and run tools in this folder. It saves your approval for future sessions.</span>
              </div>
              <div className="approval-actions">
                <button type="button" className="approve" disabled={Boolean(running) || folderBusy}
                  onClick={() => {
                    if (!needsWorkspaceApproval || send(lastPrompt.text, active, 'approveWorkspace')) {
                      approveWorkspace(workspace.root)
                    }
                  }}>{needsWorkspaceApproval ? 'Trust folder and retry' : 'Trust folder'}</button>
                {offerWorkspaceApproval && <button type="button" className="deny"
                  onClick={() => setOfferedWorkspace(null)}>Later</button>}
              </div>
            </div>
          )}
          {/* Keep this key distinct from ChatLog's: duplicate sibling keys make React
              mount a fresh chat host on every commit and stack ghost transcripts. */}
          <SubagentStrip key={`subagents-${active.id}`} rows={subagentsOf(active.items, active.state === 'running')} />
          {active.teamRun && <TeamPipeline run={active.teamRun} busy={busy && crewActive}
            onDecision={(decision) => planGate.current?.resolve(decision)}
            onRetry={retryTeamStages} onCancel={(turnId) => void cancelTurn(turnId).catch((error) => setNotice(errorText(error)))} />}
          {/* A reply that is not in this transcript (another chat, or scrolled away) keeps its
              transport reachable here; when the row is on screen its own buttons are the ones shown. */}
          {playback.id !== '' && !active.items.some((item) => 'id' in item && item.id === playback.id)
            && <div className="playback-dock"><Playback /></div>}
          <Composer chatId={active.id} commands={commands} busy={busy} disabled={appliedApproval !== preferences.approvalMode || (preferences.approvalMode === 'plan' && (agent !== 'codex' || Boolean(active.crew))) || !workspace || folderBusy || wrongFolder || Boolean(running && !busy)}
            agent={agent} model={taskModel(active, preferences.models[agent])} effort={active.effort}
            recentModels={preferences.recentModels} configuredModels={preferences.models} onSelectModel={selectModel} crewModels={preferences.crew}
            work={busy && running?.role ? CREW[running.role].name + (running.iteration && running.iteration > 1
              ? ' · iteration ' + running.iteration : '') + ' · ' + work.toLowerCase() : work}
            waiting={!!interrupt} hasHistory={active.items.length > 0} obscured={settings}
            crew={active.crew} onCrew={(crew) => {
              if (crew && preferences.approvalMode === 'plan') update({ approvalMode: 'standard' })
              setChats(previous => previous.map(chat => chat.id === active.id ? { ...chat, crew } : chat))
            }}
            onConfigureCrew={() => openSettings('Agents', 'Agent teams')}
            council={Boolean(active.council)} councilSettings={preferences.team.council}
            onCouncil={(council) => {
              // Council needs a team to lead and review, so turning it on starts one for this task.
              if (council && preferences.approvalMode === 'plan') update({ approvalMode: 'standard' })
              setChats(previous => previous.map(chat => chat.id === active.id ? { ...chat, council, ...(council ? { crew: 'team' as const } : {}) } : chat))
            }}
            onCouncilSettings={(patch: Partial<CouncilSettings>) => update({ team: { ...preferences.team, council: migrateCouncil({ ...preferences.team.council, ...patch }) } })}
            voice={preferences.voice} onOpenVoice={() => openSettings('Voice')}
            usage={active.usage} workspace={workspace?.name ?? null} workspaceRoot={workspace?.root ?? null}
            attachmentRequest={attachmentRequest} onBrowseFiles={() => selectView('Files')}
            approvalMode={preferences.approvalMode} onApprovalMode={(approvalMode) => update({ approvalMode })}
            compression={preferences.compression} onCompression={(compression) => update({ compression })}
            steering={(running?.chatId === active.id && !running.role) || activeBackground ? (canSteerChat(active.id) ? 'live' : 'queue') : 'none'}
            onSendBackground={(prompt) => {
              const started = sendBackground(prompt, active)
              if (!started) setNotice('This task cannot run in the background now: it is running, uses a team, or Plan mode is on.')
              return started
            }}
            backgroundDisabled={appliedApproval !== preferences.approvalMode || preferences.approvalMode === 'plan' || !workspace || folderBusy || wrongFolder || Boolean(active.crew)}
            onSteer={(text) => steer(active.id, text)}
            novaLinked={linkedTask === active.id} onNovaLink={(on) => linkTask(on ? active.id : null)}
            onOpenConnections={() => openSettings('Connections')}
            keepDrafts={preferences.keepDrafts} onSend={submit} onStop={() => {
              const background = backgroundTurnFor(active.id)
              if (background) void cancelTurn(background).catch((error) => setNotice(errorText(error)))
              else stopTurn()
            }} />
          <TerminalDock key={workspace?.root} dock={dock} height={dockHeight} onDock={setDock} onHeight={setDockHeight}
            workspaceReady={!!workspace} obscured={settings} spawn={shellToSpawn} />
        </main>

        <RightPanel workspace={workspace} tab={pane} open={panelOpen} obscured={settings}
          width={panelWidth} onWidth={setPanelWidth} sidebarWidth={sidebarOpen ? railWidth : railCollapsed}
          chats={chats} activeId={active.id} preferences={preferences} onOpenChat={openChat}
          onMove={moveChat} onUpdatePreferences={update} onOpenFolder={(path) => void openFolder(path)}
          fileToOpen={fileToOpen} browserTarget={browserTarget}
          artifactToOpen={artifactToOpen} onSend={genUI.send}
          onAttach={paths => {
            if (wrongFolder) { setNotice('Open this task’s folder before attaching project files.'); return }
            setAttachmentRequest({chatId:active.id, paths, nonce:crypto.randomUUID()})
          }} />
      </div>
      {botsOpen && !settings && <BotsView onClose={() => setBotsOpen(false)} onSettings={() => openSettings('Connections')} />}
      {settings && <Settings key={workspace?.root} preferences={preferences} update={update}
        initialSection={settingsPage.section} initialTab={settingsPage.tab}
        workspace={workspace} onClose={closeSettings} usageTally={tallyByAgent(chats)} />}
    </>
  )
}
