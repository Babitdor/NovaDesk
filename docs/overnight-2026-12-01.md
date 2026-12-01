# Overnight run — 2026-12-01

Six features, each committed and pushed to `main` on its own after the frontend
build (`tsc -b && vite build`), `oxlint`, the frontend unit tests, `cargo fmt
--check`, `cargo clippy --workspace --lib --tests` and the relevant Rust tests
passed on Linux. The GUI was exercised in headless Chromium against the repo's
fake backend (`e2e/`), not in the real Tauri window: everything below that
touches WebView2, the network or a real harness needs a manual check on Windows.

| # | Feature | Status | Commit |
| - | ------- | ------ | ------ |
| 1 | Usage preview for all harnesses | Done | `feat: usage preview for all harnesses` |
| 2 | NovaConnect toggle, pairing and connection flow | Done (new backend; none existed) | `feat: NovaConnect pairing, connection flow and composer toggle` |
| 3 | Steering running harnesses | Done | `feat: steer running harnesses mid-task` |
| 4 | Run tasks in the background | Done | `feat: run tasks in the background` |
| 5 | Background subagents preview | Done (Nova + Claude Code; Codex partial) | `feat: background subagents preview` |
| 6 | ask_user question tool + Browser Pane tools | Done | `feat: ask_user question tool and a working Browser Pane tool set` |

## 1. Usage preview — done

- **What:** Settings → **Usage**. A `harness_usage` command reads each CLI's own
  local session logs for the last 24 h / 7 / 30 days: tokens in/out, cache
  read/write, reasoning, cost where recorded, sessions, last activity, and
  Codex's plan rate-limit windows (with reset times). Bounded reads (4000 files,
  256 MiB per harness; the row says "partial" when the budget is hit).
- **Sources:** Claude Code `~/.claude/projects/**.jsonl` (`CLAUDE_CONFIG_DIR`
  honoured), Codex `$CODEX_HOME/sessions/**/rollout-*.jsonl`, OpenCode
  `~/.local/share/opencode/storage/message/**.json`, Pi `~/.pi/agent/sessions`.
- **No data exposed:** Nova, CommandCode, Hermes are clearly marked "No usage
  data exposed" and show the tokens this app's own tasks recorded instead.
- **Files:** `src-tauri/src/commands/usage.rs` (+ tests), `src/components/UsageSettings.tsx`,
  `src/lib/usage.ts` (+ test), `src/components/Settings.tsx`, `SettingsRows.tsx`, `ipc.ts`, `App.tsx`, `styles.css`.
- **Gaps / manual testing:** Log formats are the documented/observed ones and
  can drift between CLI versions; verify the numbers against each CLI on a
  Windows machine with real history (especially OpenCode's path on Windows and
  Pi's `PI_CODING_AGENT_DIR`). Claude Code logs no cost, so cost shows n/a there.

## 2. NovaConnect — done (built from scratch)

There was **no NovaConnect code in the repo** (no backend in `src-tauri/src/tools/`
or elsewhere, nothing in `ConnectionsSettings.tsx`), so a minimal, contained
implementation was added.

- **Backend (`src-tauri/src/novaconnect.rs`, `novaconnect.html`,
  `commands/novaconnect.rs`):** opt-in LAN HTTP listener (default port 47820,
  configurable; off by default, remembered in `novaconnect.json` in the app data
  dir). Pairing with a single-use 6-digit code valid 5 minutes; five wrong codes
  close the window; at most 8 devices; per-device bearer tokens (never sent to
  the page); Disconnect revokes immediately; cross-origin requests refused. A
  paired device opens `http://<lan-ip>:<port>/` in any browser, a small
  self-contained page that shows the linked task's state and last reply and can
  send a message or stop the task. Nothing else (no other tasks, files, settings).
- **UI:** Settings → Connections → NovaConnect (switch, port, addresses, Pair a
  device with the code, device list with online state and Disconnect); composer
  **NovaConnect** button (link this task, status, pair, disconnect, settings).
  Device messages start a turn if the task is idle, steer it (feature 3) if the
  harness supports it, otherwise queue for when the turn ends.
- **Files:** above plus `src/components/NovaConnect.tsx`, `useNovaConnect.ts`,
  `src/lib/novaconnect.ts` (+ test), `ConnectionsSettings.tsx`, `Composer.tsx`,
  `App.tsx`, `tools/server.rs` (HTTP reader made `pub(crate)`), `lib.rs`.
- **Gaps / manual testing:** Plain HTTP on the LAN (no TLS) — the Settings copy
  says so. Windows Firewall will prompt the first time the listener binds.
  Test pairing from a phone on the same Wi-Fi, message/stop round-trips, and
  that turning the switch off frees the port. Device tokens are stored in
  plain JSON in the app data dir. If the "NovaConnect" product was meant to be
  something else (e.g. a hosted relay), this is a local-only stand-in.

## 3. Steering — done

- **What:** `steer_turn` command → the backend's existing steering channel; it
  refuses unless the live session negotiated `steering`. While a turn runs the
  composer shows **Steer** (Nova when its CLI advertises steering, Pi, Codex) or
  **Queue** for harnesses that can't take input mid-turn (message starts when
  the turn ends). Enter in a busy composer does the same. Steering text appears
  as a dashed "Steering · sent mid-turn" user message that doesn't open a turn.
- **Files:** `src-tauri/src/commands/agent.rs`, `lib.rs`, `src/App.tsx`,
  `Composer.tsx`, `ChatLog.tsx`, `src/lib/chat.ts` (+ test), `ipc.ts`, `styles.css`.
- **Gaps:** Claude Code, OpenCode, CommandCode, Hermes are Queue-only (Claude's
  stream-json mid-turn input was not enabled: unverified turn-end semantics).
  Team (`@team`) runs are not steerable from the composer.

## 4. Background tasks — done

- **What:** **Run in background** (button beside Send, or Alt+Enter) starts a
  turn that doesn't hold the foreground slot, so you can switch tasks and even
  run a normal turn meanwhile. Rust: background turns are tracked separately
  (`LiveTurn.background`), max 4, one turn per task, and Nova (single pipe
  session) never overlaps itself. The **Agents** card lists background tasks
  with status (running / waiting for approval / finished / failed / stopped),
  duration, Open, Stop and "Clear finished"; a banner reports completion when
  you're elsewhere. Approvals, steering and Stop work per task.
- **Files:** `src-tauri/src/commands/agent.rs`, `agent/teams.rs` (+ test),
  `lib.rs`, `src/App.tsx`, `RunningAgents.tsx`, `Composer.tsx`, `ipc.ts`,
  `styles.css`, `e2e/fake-backend.js`.
- **Gaps / manual testing:** Background tasks share the workspace — two agents
  can edit the same files (the tooltip warns). Not available for team/Council
  runs or in Plan mode. Background runs are not persisted across app restarts.
  Test with two real harnesses (e.g. Codex in background + Claude in foreground)
  and approvals arriving for a task you're not looking at.

## 5. Subagents preview — done (Codex partial)

- **What:** a **Subagents** strip above the composer for the active task's
  latest turn: each subagent's name, status, last lines of progress, and full
  stream + result on click; the Agents card shows "· N subagents".
  Claude Code's `Task`/`Agent` tool calls are now reported as subagent
  dispatches and frames with `parent_tool_use_id` become that subagent's
  preview (they previously could leak into the main reply); Nova's native
  `subagent_task`/`subagent_preview` events feed the same view. Fixed: a bare
  subagent status update renamed its row to "Subagent task".
- **Files:** `src-tauri/src/agent/cli.rs` (+ tests), `agent/protocol.rs`,
  `src/lib/subagents.ts` (+ test), `src/lib/chat.ts`, `SubagentStrip.tsx`, `App.tsx`, `styles.css`.
- **Gaps:** Codex `collabAgentToolCall` items still show as ordinary tool rows;
  Pi/OpenCode/Hermes/CommandCode expose no subagent events we parse.

## 6. Question tool + Browser Pane tools — done

- **ask_user:** new Desktop tool. Up to 8 options (single/multiple) and/or free
  text; rendered above the asking task's composer (Markdown question), "Waiting
  for your answer" status, banner when another task asks, NovaConnect shows it
  as waiting. Returns `{ answer, selected, skipped }`. Bound to the caller's own
  task scope, waits up to 30 min (the `nova-tools` shim raises its read timeout
  for this call only), auto-skipped if the task stops.
- **Browser audit — fixed:** `target=_blank`/`window.open` links did nothing
  (new windows were denied) → now open in the pane; `read_browser` text was a
  fixed 4000-char slice → paged with `offset`/`maxChars`/`nextOffset`, plus load
  state, scroll, more element kinds and their values/options/checked/disabled/
  href; no way to submit, press keys, pick options, scroll or wait for a
  navigation → new `browser_press`, `browser_select`, `browser_scroll`,
  `browser_wait`, `browser_type { submit }`; `capture_browser` only returned a
  file path → now also returns MCP image content (≤ 4 MiB). The system prompt
  lists the new tools. Tool count is now 41 (README updated).
- **Files:** `src-tauri/src/tools/{browser,dispatch,mod,server,frontend}.rs`,
  `commands/browser.rs`, `agent/mod.rs`, `shim/src/main.rs`,
  `src/components/AskUser.tsx`, `src/lib/questions.ts` (+ test), `App.tsx`, `styles.css`, `README.md`.
- **Gaps / manual testing:** All page scripts run only in WebView2 on Windows —
  test read → click a link → `browser_wait` → read, a form with
  `browser_type submit`, a `<select>`, keyboard navigation, and that
  `capture_browser` images reach Claude/Codex. Screenshots remain Windows-only.
  Some harnesses cap MCP tool-call time below 30 minutes (Codex's default tool
  timeout may be ~60 s), so a slow answer can time out on the harness side;
  check per harness. iframes are not traversed.

## Environment notes (cloud run)

- Linux build needed the Tauri GTK/WebKit dev packages, the `nova-tools` shim
  built first (`node scripts/build-tools-shim.mjs --debug`), and
  `ORT_SKIP_DOWNLOAD=1` for `cargo check` (cdn.pyke.io is blocked here). Rust
  tests linked against ONNX Runtime 1.24.2 from the PyPI wheel. Pre-existing:
  running the whole Rust test suite at once hangs on Linux (CI runs it on
  Windows); the touched modules (`tools::`, `agent::`, `commands::usage`,
  `novaconnect`) were run individually and pass.
- No version bump and no release.
