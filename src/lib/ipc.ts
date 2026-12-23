import type { ApprovalMode } from './approval'
import { Channel, invoke } from '@tauri-apps/api/core'

import { batchAgentEvents, frameOrTimeout } from './eventBatch.ts'
import type { AgentEvent, DirEntry, InterruptReply, WorkspaceInfo } from './events'
import type { CrewRole } from './crew'
import type { AgentId, AgentUpdate, HarnessCapabilities, AgentStatus, ColorTheme } from './settings'

export const pickWorkspace = () => invoke<WorkspaceInfo | null>('pick_workspace')
/// Paths, not contents: a harness reads the file itself, so the picker only has
/// to name it. Workspace-relative when a folder is open.
export const pickAttachments = () => invoke<string[]>('pick_attachments')
export const pickAttachmentFolder = () => invoke<string[]>('pick_attachment_folder')
export const saveSketch = (root: string, dataUrl: string) => invoke<string>('save_sketch', {root, dataUrl})
export const setWorkspace = (path: string) => invoke<WorkspaceInfo>('set_workspace', { path })

export const listDir = (path: string) => invoke<DirEntry[]>('list_dir', { path })

/// The Go-to-file box: filenames matching a query, walked and pruned in Rust, so
/// the pane pays one call instead of one per folder.
export const searchFiles = (query: string) => invoke<DirEntry[]>('search_files', { query })

/// The row menu's file operations. Each resolves inside the workspace through
/// `WorkspaceGuard` on the Rust side, so the pane passes the same relative paths
/// the tree already uses; `create_file` and `create_folder` answer with the new
/// path, `rename_path` with the renamed one.
export const createFile = (folder: string, name: string) => invoke<string>('create_file', { folder, name })
export const createFolder = (folder: string, name: string) => invoke<string>('create_folder', { folder, name })
export const renamePath = (path: string, name: string) => invoke<string>('rename_path', { path, name })
export const deletePath = (path: string) => invoke<void>('delete_path', { path })
/// Handed to the OS, which owns the file manager and the app registry.
export const revealPath = (path: string) => invoke<void>('reveal_path', { path })
export const openPath = (path: string) => invoke<void>('open_path', { path })

export const saveFile = (path: string, root: string, expected: string, content: string) =>
  invoke<void>('save_file', { path, root, expected, content })

export const readFile = (path: string) => invoke<string>('read_file', { path })

/// Images come back as data URLs: the app's CSP already allows `img-src data:`,
/// so a picture needs no loopback request and no extra capability.
export const readFileDataUrl = (path: string) => invoke<string>('read_file_data_url', { path })

/// Mirrors `FileStamp` in src-tauri/src/commands/workspace.rs: length and mtime
/// only, which is all the preview polls to notice an edit on disk.
export type FileStamp = { len: number; modified: number }

export const fileStamp = (path: string) => invoke<FileStamp>('file_stamp', { path })

/// The loopback URL a previewed page is framed from, so its own CSS, scripts and
/// relative images resolve; see src-tauri/src/commands/preview.rs for the rules.
export const previewOpen = (path: string) => invoke<string>('preview_open', { path })

/// The handler must be attached before the invoke, or deltas that arrive while
/// the command starts are dropped.
function channelFor(onEvent: (event: AgentEvent) => void) {
  const channel = new Channel<AgentEvent>()
  channel.onmessage = batchAgentEvents(onEvent, (flush) => frameOrTimeout(flush))
  return channel
}

export const startTurn = (
  request: { turnId: string; chatId: string; prompt: string; backend: string; model?: string; effort?: string; session?: string; check?: string[]; trustWorkspace: boolean; readOnly?: boolean; teamId?: string; background?: boolean; personality?: { role: CrewRole; systemPrompt: string } },
  onEvent: (event: AgentEvent) => void,
) => invoke<void>('start_turn', { ...request, onEvent: channelFor(onEvent) })

export const cancelTurn = (turnId: string) => invoke<boolean>('cancel_turn', { turnId })

/// Guidance for a running turn. Rejects when the harness cannot take input
/// mid-turn; callers check `agentCapabilities()[id].steering` first.
export const steerTurn = (turnId: string, text: string) => invoke<void>('steer_turn', { turnId, text })

/// What each harness's current session negotiated (steering, permissions…).
export const agentCapabilities = () => invoke<Record<string, HarnessCapabilities>>('agent_capabilities')

/// Holds a message for a task until its running turn ends; Rust starts it then.
export const queueMessage = (taskId: string, text: string) => invoke<unknown>('queue_message', { taskId, text })

/// Answers a backend that is blocked on a decision; the turn stays open until
/// this resolves.
export const respondApproval = (turnId: string, interruptId: string, reply: InterruptReply) =>
  invoke<void>('respond_approval', { turnId, interruptId, reply })

export const agentStatus = async (versions = false) => {
  const [statuses, capabilities] = await Promise.all([invoke<AgentStatus[]>('agent_status', { versions }), invoke<Record<string, HarnessCapabilities>>('agent_capabilities')])
  return statuses.map((status) => ({ ...status, capabilities:capabilities[status.id] }))
}

/// Runs the harness's own updater; the argv is fixed in Rust, the id is the
/// only thing this side chooses.
export const updateAgent = (id: AgentId) => invoke<AgentUpdate>('update_agent', { id })

/// Spawns Nova's pipe session for the open workspace in the background; the
/// first turn of a task then streams immediately instead of paying the boot.
export const prewarmNova = (chatId?: string, backend?: string, model?: string, effort?: string, session?: string) => invoke<void>('prewarm_nova', { chatId, backend, model, effort, session })
export const importTheme = () => invoke<ColorTheme[]>('import_theme')
export const installTheme = (id: string) => invoke<ColorTheme[]>('install_theme', { id })
export const addMcpServer = (name: string, endpoint: string) => invoke<void>('add_mcp_server', { name, endpoint })
export const openProviderSetup = (id: string) => invoke<void>('open_provider_setup', { id })
export const openNovaTerminal = () => invoke<void>('open_nova_terminal')
export const markdownify = (html: string) => invoke<string>('markdownify', { html })
export const openLink = (url: string) => invoke<void>('open_link', { url })

// --- about ----------------------------------------------------------
// Mirrors `AppReport` and `UpdateCheck` in src-tauri/src/commands/app.rs.
export type AppReport = {
  version: string
  identifier: string
  os: string
  arch: string
  /// Working set of the native process, in bytes; null when the query failed.
  rssBytes: number | null
  uptimeSecs: number
  agents: number
  terminals: number
  dataDir: string | null
}

export type UpdateCheck = {
  current: string
  latest: string
  url: string | null
  publishedAt: string | null
  notes: string | null
  available: boolean
}

export const appReport = () => invoke<AppReport>('app_report')
export const checkAppUpdate = () => invoke<UpdateCheck>('check_app_update')

/// Mirrors `UpdateProgress` in src-tauri/src/commands/app.rs. The plugin reports
/// each chunk's length, so `downloaded` is a total Rust summed, and `total` is
/// whatever the release server advertised — `null` on a chunked response.
export type UpdateProgress = {
  stage: 'checking' | 'downloading' | 'retrying' | 'installing'
  downloaded: number
  total: number | null
}

/// Downloads, verifies and installs the signed release, then restarts Nova into
/// it. The promise settles only when the install could not start: a working
/// install ends this process, so the page must treat `installing` as terminal.
export const installAppUpdate = (onEvent: (event: UpdateProgress) => void) => {
  const channel = new Channel<UpdateProgress>(onEvent)
  return invoke<void>('install_app_update', { onEvent: channel })
}

export const runCommand = (
  commandId: string,
  program: string,
  args: string[],
  onEvent: (event: AgentEvent) => void,
) => invoke<void>('run_command', { commandId, program, args, onEvent: channelFor(onEvent) })

export const killProcess = (commandId: string) => invoke<boolean>('kill_process', { commandId })

export type TerminalEvent =
  | { type: 'screen'; lines: string[]; row: number; column: number }
  | { type: 'error'; message: string }
  | { type: 'exit' }

export const terminalShells = {
  powershell: 'PowerShell',
  cmd: 'Command Prompt',
  gitbash: 'Git Bash',
} as const

export type TerminalShell = keyof typeof terminalShells

export const startTerminal = (id: string, shell: TerminalShell, rows: number, cols: number, onEvent: (event: TerminalEvent) => void) => {
  const channel = new Channel<TerminalEvent>(onEvent)
  return invoke<void>('start_terminal', { id, shell, rows, cols, onEvent: channel })
}

export const closeTerminal = (id: string) => invoke<void>('close_terminal', { id })
export const terminalInput = (id: string, text: string) => invoke<void>('terminal_input', { id, text })
export const terminalResize = (id: string, rows: number, cols: number) => invoke<void>('terminal_resize', { id, rows, cols })

// --- embedded browser ------------------------------------------------
// The browser tab is a native child webview: it is created, moved and hidden
// from here, and it paints above the page, so every layout change has to reach
// it or the panel looks broken.

export const browserOpen = (url: string, x: number, y: number, w: number, h: number) =>
  invoke<void>('browser_open', { url, x, y, width: w, height: h })

export const browserBounds = (x: number, y: number, w: number, h: number) =>
  invoke<void>('browser_bounds', { x, y, width: w, height: h })

export const browserVisibility = (visible: boolean) =>
  invoke<void>('browser_visibility', { visible })

export const browserReload = () => invoke<void>('browser_reload')

export const browserHistory = (direction: 'back' | 'forward') =>
  invoke<void>('browser_history', { direction })

export const browserClose = () => invoke<void>('browser_close')

// --- launcher, widget and crash recovery ------------------------------
// The two auxiliary windows are created and placed by Rust; the page only asks
// for a state. Mirrors commands::launcher and commands::recovery.

/// Registers (or clears) the global chord and remembers it in the app data dir.
/// Rejects with the platform's own message when the chord is already taken.
export const setQuickLauncher = (enabled: boolean, accelerator: string) =>
  invoke<void>('set_quick_launcher', { enabled, accelerator })

export const openLauncher = () => invoke<void>('open_launcher')

export const setWidget = (enabled: boolean, pinned: boolean) =>
  invoke<void>('set_widget', { enabled, pinned })

/// Mirrors `Mode` in src-tauri/src/background.rs.
export type BackgroundMode = { keep: boolean; login: boolean }
export const backgroundMode = () => invoke<BackgroundMode>('background_get')
export const setBackgroundMode = (keep: boolean, login: boolean) =>
  invoke<BackgroundMode>('background_set', { keep, login })

/// Mirrors `CrashReport` in src-tauri/src/recovery.rs.
export type CrashReport = {
  path: string
  at: number
  source: string
  message: string
  location: string
  backtrace: string
}

export const setCrashPolicy = (restartAfterCrash: boolean, crashReports: boolean) =>
  invoke<void>('set_crash_policy', { restartAfterCrash, crashReports })

export const crashReports = () => invoke<CrashReport[]>('crash_reports')
export const clearCrashReports = () => invoke<void>('clear_crash_reports')
export const reportCrash = (message: string, location: string, source = 'webview') =>
  invoke<void>('report_crash', { message, location, source })
export const browserLocalServers = () => invoke<string[]>('browser_local_servers')

/// Commands reject with `{ kind, message }` (see error.rs), not an `Error`, so
/// `String(err)` would print "[object Object]".
export function errorText(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'message' in err) {
    return String((err as { message: unknown }).message)
  }
  return String(err)
}

export const setApprovalMode = (mode: ApprovalMode) => invoke<void>('set_approval_mode', { mode })

export const beginTeam = (id: string, limit: number) => invoke<void>('begin_team', { id, limit })
export const finishTeam = (id: string) => invoke<void>('finish_team', { id })

// --- usage -----------------------------------------------------------
// Mirrors `UsageReport` in src-tauri/src/commands/usage.rs. Numbers come from
// each harness's own local logs; `available: false` means the harness keeps
// nothing readable, not that it used nothing.
export type UsageTokens = { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number }
export type UsageRateLimit = { label: string; usedPercent: number; windowMinutes: number | null; resetsAt: number | null }
export type HarnessUsage = {
  id: AgentId; name: string; available: boolean; source: string
  sessions: number; messages: number; total: UsageTokens; lastDay: UsageTokens
  cost: number | null; lastDayCost: number | null; rateLimits: UsageRateLimit[]
  lastActivity: number | null; truncated: boolean
}
export type UsageReport = { days: number; generatedAt: number; harnesses: HarnessUsage[] }
export const harnessUsage = (days: number) => invoke<UsageReport>('harness_usage', { days })
