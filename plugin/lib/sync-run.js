'use strict';

// I/O side of the sync: the state file and its lock, reading the app and the TUI,
// and running the ops from lib/sync.js.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { attachArgv } = require('./hc');
const { core, readAppMirrors, forwardLayout, mapMirrorLayout, syncTuiToApp } = require('./app-mirror');
const { readDirections, stateDir } = require('./bridge-config');
const { hcBinary, listTerminals, liveTerminals, readLayoutDocument } = require('./hc-cli');
const { PLUGIN_ID, runHerdr, findPaneId } = require('./herdr');
const { createHealTracker, isAutoTabLabel, nameKey, normalizeState, paneAgents, parseAppLs, parseSavedAppLayout, parseTui, planHeal, planSync } = require('./sync');

// herdr passes this to panes the plugin opens itself, so bin/hc-shell (the TUI's
// default shell) starts a plain shell there instead of a new hc terminal.
const PLAIN_ENV = ['--env', 'HC_SYNC_PLAIN=1'];
const ADDRESS_RE = /\b(t[0-9a-z]+)\b/;

const STATE_FILE = 'sync-state.json';
const LOCK_NAME = 'sync.lock';
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;

function loadState() {
  try {
    return normalizeState(JSON.parse(fs.readFileSync(path.join(stateDir(), STATE_FILE), 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return normalizeState(null);
  }
}

function saveState(state) {
  fs.mkdirSync(stateDir(), { recursive: true });
  const file = path.join(stateDir(), STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// Runs fn(state) under a directory lock, then saves the state. The watcher and the
// actions both write the mapping, so neither may lose the other's change.
function withState(fn) {
  fs.mkdirSync(stateDir(), { recursive: true });
  const lock = path.join(stateDir(), LOCK_NAME);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const age = Date.now() - fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
      if (age > LOCK_STALE_MS) {
        fs.rmdirSync(lock, { recursive: false });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`state lock busy: ${lock}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    const state = loadState();
    const result = fn(state);
    saveState(state);
    return result;
  } finally {
    fs.rmdirSync(lock);
  }
}

function appBinary() {
  return process.env.HERDR_APP_BIN_PATH || 'herdr-app';
}

// 从 App 窗口读取当前布局和 Agent 状态。
function readApp() {
  // 窗口在重连时可能关闭当前请求，重试一次。
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const stdout = execFileSync(appBinary(), ['ls'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
      return parseAppLs(stdout);
    } catch (error) {
      if (String(error.stderr || '').includes('no Herdr window at ')) return null;
      const reason = [error.code, error.signal, error.stderr || error.message].filter(Boolean).join(' ');
      process.stderr.write(`${new Date().toISOString()} hc-sync: herdr-app ls error (attempt ${attempt}): ${String(reason).trim().slice(0, 300)}\n`);
    }
  }
  return null;
}

function runApp(command, args) {
  const argv = ['do', command, JSON.stringify(args)];
  execFileSync(appBinary(), argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
}

// Runs `hc <argv>` (a `run --bg --json`) and returns the new terminal's address.
function startTerminal(argv, { timeout } = {}) {
  const stdout = execFileSync(hcBinary(), argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout });
  try {
    const data = JSON.parse(stdout);
    if (typeof data.address === 'string') return data.address;
  } catch {
    // text output: fall through
  }
  const match = stdout.match(ADDRESS_RE);
  if (!match) throw new Error(`hc run printed no address: ${stdout.trim()}`);
  return match[1];
}

function readTui() {
  return parseTui({
    workspaces: runHerdr(['workspace', 'list']),
    tabs: runHerdr(['tab', 'list']),
    panes: runHerdr(['pane', 'list']),
  });
}

function attachCommand(terminal) {
  return [hcBinary(), ...attachArgv(terminal, { keepSourceSize: true })].join(' ');
}

// Process names and terminal titles in one TUI tab, to spot herdr's automatic labels.
function tabActivity(tui, tuiTabId) {
  const processNames = [];
  const titles = [];
  for (const [paneId, pane] of tui.panes) {
    if (pane.tabId !== tuiTabId) continue;
    if (pane.title) titles.push(pane.title);
    try {
      const info = runHerdr(['pane', 'process-info', '--pane', paneId]).process_info || {};
      for (const proc of info.foreground_processes || []) processNames.push(proc.argv?.[0] || proc.name);
    } catch {
      // pane gone
    }
  }
  return { processNames, titles };
}

// A pane of this TUI tab to split from: a synced pane in it, else any pane in it.
function splitTarget(state, tui, tuiTabId) {
  for (const entry of Object.values(state.panes)) {
    const pane = tui.panes.get(entry.paneId);
    if (pane && pane.tabId === tuiTabId) return entry.paneId;
  }
  for (const [paneId, pane] of tui.panes) {
    if (pane.tabId === tuiTabId) return paneId;
  }
  return null;
}

// Runs one op and updates state and the tui view. `free` holds root panes of new tabs
// that are still empty (tabId -> paneId), so the first terminal uses that pane.
function runOp(op, ctx) {
  const { state, tui, free } = ctx;
  switch (op.type) {
    case 'forget':
      delete state.panes[op.terminal];
      delete state.detached[op.terminal];
      delete state.asked[op.terminal];
      return;
    case 'healPane':
    case 'closePane':
      try {
        runHerdr(['pane', 'close', op.paneId]);
      } catch {
        // already gone
      }
      tui.panes.delete(op.paneId);
      delete state.panes[op.terminal];
      return;
    case 'reopen':
      delete state.panes[op.terminal];
      return;
    case 'unmapSpace':
      delete state.spaces[op.spaceId];
      return;
    case 'unmapTab':
      delete state.tabs[op.tabId];
      return;
    case 'createWorkspace': {
      const args = ['workspace', 'create', '--no-focus', '--label', op.name || 'hc', ...PLAIN_ENV];
      if (op.folder && fs.existsSync(op.folder)) args.push('--cwd', op.folder);
      const result = runHerdr(args);
      const workspaceId = result.workspace?.workspace_id;
      const tuiTabId = result.tab?.tab_id;
      const rootPane = findPaneId(result);
      if (!workspaceId || !tuiTabId || !rootPane) throw new Error('herdr workspace create returned no ids');
      state.spaces[op.spaceId] = workspaceId;
      state.names[nameKey('space', op.spaceId)] = op.name || 'hc';
      tui.workspaces.set(workspaceId, op.name);
      tui.tabs.set(tuiTabId, { label: '', workspaceId });
      tui.panes.set(rootPane, { tabId: tuiTabId, workspaceId });
      // The first app tab of this space takes the workspace's first tab.
      ctx.unclaimedTab.set(op.spaceId, { tuiTabId, rootPane });
      return;
    }
    case 'renameWorkspace':
      runHerdr(['workspace', 'rename', op.workspaceId, op.name]);
      tui.workspaces.set(op.workspaceId, op.name);
      state.names[nameKey('space', op.spaceId)] = op.name;
      return;
    case 'renameAppSpace':
      runApp('space.rename', { id: op.spaceId, name: op.name });
      // Pins the TUI label, which otherwise follows the folder.
      runHerdr(['workspace', 'rename', op.workspaceId, op.name]);
      state.names[nameKey('space', op.spaceId)] = op.name;
      return;
    case 'renameAppTab':
      if (isAutoTabLabel(op.name, tabActivity(tui, op.tuiTabId))) {
        state.names[nameKey('tab', op.tabId)] = op.name;
        return;
      }
      runApp('tab.rename', { id: op.tabId, name: op.name });
      // Pins the TUI label, which otherwise follows the running program.
      runHerdr(['tab', 'rename', op.tuiTabId, op.name]);
      state.names[nameKey('tab', op.tabId)] = op.name;
      return;
    case 'recordName':
      state.names[op.key] = op.name;
      return;
    case 'createTab': {
      const workspaceId = state.spaces[op.spaceId];
      if (!workspaceId) throw new Error(`no TUI workspace for space ${op.spaceId}`);
      let claimed = ctx.unclaimedTab.get(op.spaceId);
      ctx.unclaimedTab.delete(op.spaceId);
      if (!claimed) {
        const args = ['tab', 'create', '--workspace', workspaceId, ...PLAIN_ENV];
        if (op.folder && fs.existsSync(op.folder)) args.push('--cwd', op.folder);
        const result = runHerdr(args);
        claimed = { tuiTabId: result.tab?.tab_id, rootPane: findPaneId(result) };
        if (!claimed.tuiTabId || !claimed.rootPane) throw new Error('herdr tab create returned no ids');
        tui.panes.set(claimed.rootPane, { tabId: claimed.tuiTabId, workspaceId });
      }
      if (op.name) runHerdr(['tab', 'rename', claimed.tuiTabId, op.name]);
      tui.tabs.set(claimed.tuiTabId, { label: op.name, workspaceId });
      state.tabs[op.tabId] = { tuiTabId: claimed.tuiTabId, spaceId: op.spaceId };
      state.names[nameKey('tab', op.tabId)] = op.name || '';
      free.set(op.tabId, claimed.rootPane);
      return;
    }
    case 'renameTab':
      runHerdr(['tab', 'rename', op.tuiTabId, op.name]);
      tui.tabs.get(op.tuiTabId).label = op.name;
      state.names[nameKey('tab', op.tabId)] = op.name;
      return;
    case 'openPane': {
      const tuiTabId = state.tabs[op.tabId]?.tuiTabId;
      if (!tuiTabId) throw new Error(`no TUI tab for app tab ${op.tabId}`);
      let paneId = free.get(op.tabId);
      free.delete(op.tabId);
      if (!paneId) {
        const target = splitTarget(state, tui, tuiTabId);
        if (!target) throw new Error(`no pane to split in TUI tab ${tuiTabId}`);
        const count = Object.values(state.panes).filter((entry) => tui.panes.get(entry.paneId)?.tabId === tuiTabId).length;
        paneId = findPaneId(runHerdr(['pane', 'split', target, '--direction', count % 2 ? 'down' : 'right', ...PLAIN_ENV]));
        if (!paneId) throw new Error('herdr pane split returned no pane id');
      }
      tui.panes.set(paneId, { tabId: tuiTabId, workspaceId: tui.tabs.get(tuiTabId)?.workspaceId });
      runHerdr(['pane', 'run', paneId, attachCommand(op.terminal)]);
      runHerdr(['pane', 'rename', paneId, `${op.terminal} (synced)`]);
      state.panes[op.terminal] = { paneId, tabId: op.tabId, recordedAt: Date.now() };
      return;
    }
    default:
      throw new Error(`unknown op ${op.type}`);
  }
}

// The agent last reported on each synced pane, by terminal address. Kept in the watcher only:
// a watcher restart reports again, which is harmless.
const reportedAgents = new Map();

// Makes each synced pane show the agent the app sees in its terminal. Reports on change only.
// Returns error strings; one failing pane does not stop the others.
function reportAgents(spaces, state) {
  const errors = [];
  const wanted = paneAgents(spaces);
  for (const [terminal, entry] of Object.entries(state.panes)) {
    const want = wanted.get(terminal);
    const have = reportedAgents.get(terminal);
    try {
      if (want) {
        if (have && have.paneId === entry.paneId && have.agent === want.agent && have.state === want.state) continue;
        runHerdr(['pane', 'report-agent', entry.paneId, '--source', PLUGIN_ID, '--agent', want.agent, '--state', want.state]);
        reportedAgents.set(terminal, { paneId: entry.paneId, agent: want.agent, state: want.state });
      } else if (have) {
        runHerdr(['pane', 'release-agent', have.paneId, '--source', PLUGIN_ID, '--agent', have.agent]);
        reportedAgents.delete(terminal);
      }
    } catch (error) {
      errors.push(`report-agent ${terminal}: ${error.message}`);
    }
  }
  for (const [terminal, have] of reportedAgents) {
    if (state.panes[terminal]) continue;
    reportedAgents.delete(terminal);
    try {
      runHerdr(['pane', 'release-agent', have.paneId, '--source', PLUGIN_ID, '--agent', have.agent]);
    } catch {
      // the pane is gone already
    }
  }
  return errors;
}

const healTracker = createHealTracker();

// Foreground argv lists of one pane, or null when herdr cannot say.
function readPaneProcesses(paneId) {
  try {
    const info = runHerdr(['pane', 'process-info', '--pane', paneId]).process_info || {};
    return (info.foreground_processes || []).map((proc) => proc.argv || [proc.name]);
  } catch {
    return null;
  }
}

// Panes whose attach is not running are closed here, so the plan that follows opens them again.
function healPanes(state, tui, guard, commit) {
  return planHeal({ tracker: healTracker, state, tui, liveTerminals: guard.liveTerminals, now: Date.now(), readProcesses: readPaneProcesses, commit });
}

// 只有已收到的关闭事件才允许 TUI 的关闭结束 App 源终端。
function closeAppSources(events, tui, state, snapshot, ops, errors) {
  for (const [terminal, entry] of Object.entries(state.panes)) {
    if (tui.panes.has(entry.paneId) || !snapshot.guard.liveTerminals.has(terminal)) continue;
    const mappedTab = state.tabs[entry.tabId];
    const mappedWorkspace = state.spaces[mappedTab?.spaceId];
    const closed = entry.closing || events.some(({ event, data }) =>
      (event === 'pane.closed' && data.pane_id === entry.paneId) ||
      (event === 'tab.closed' && data.tab_id === mappedTab?.tuiTabId) ||
      (event === 'workspace.closed' && data.workspace_id === mappedWorkspace));
    if (!closed) continue;
    try {
      core(['kill', '--json', terminal]);
      snapshot.guard.liveTerminals.delete(terminal);
      ops.push({ type: 'closeAppSource', terminal, paneId: entry.paneId });
    } catch (error) {
      state.panes[terminal].closing = true;
      errors.push(`closeAppSource ${terminal}: ${error.message}`);
    }
  }
}

const recentlyMissing = new Map();

function waitForCloseEvents(state, tui) {
  const hold = new Set();
  for (const terminal of recentlyMissing.keys()) {
    if (!state.panes[terminal]) recentlyMissing.delete(terminal);
  }
  for (const [terminal, entry] of Object.entries(state.panes)) {
    if (tui.panes.has(entry.paneId)) {
      recentlyMissing.delete(terminal);
    } else if (recentlyMissing.get(terminal) !== entry.paneId) {
      recentlyMissing.set(terminal, entry.paneId);
      hold.add(terminal);
    }
  }
  return hold;
}

function applyOps(planned, ctx, result, dryRun) {
  for (const op of planned) {
    if (dryRun) {
      if (op.type === 'healPane') {
        ctx.tui.panes.delete(op.paneId);
        delete ctx.state.panes[op.terminal];
      }
    } else {
      try {
        runOp(op, ctx);
      } catch (error) {
        result.errors.push(`${op.type} ${op.terminal || op.tabId || op.spaceId || ''}: ${error.message}`);
        continue;
      }
    }
    result.ops.push(op);
  }
}

function syncAppToTui(ctx, snapshot, closeEvents, result, dryRun) {
  const { state, tui } = ctx;
  const heal = healPanes(state, tui, snapshot.guard, !dryRun);
  if (!dryRun) {
    snapshot.guard.holdMissing = waitForCloseEvents(state, tui);
    closeAppSources(closeEvents, tui, state, snapshot, result.ops, result.errors);
  }
  result.notes.push(...heal.notes);
  applyOps(heal.ops, ctx, result, dryRun);
}

function syncLayout(state, snapshot, directions, closeEvents, dryRun, result) {
  const tui = readTui();
  mapMirrorLayout(tui, state, snapshot.spaces);
  const ctx = { state, tui, free: new Map(), unclaimedTab: new Map() };
  if (directions.appToTui) syncAppToTui(ctx, snapshot, closeEvents, result, dryRun);
  const spaces = forwardLayout(snapshot.spaces, snapshot.mirrors, snapshot.guard.liveTerminals);
  applyOps(planSync(spaces, tui, state, snapshot.guard, { ...directions, appOnline: snapshot.appOnline }), ctx, result, dryRun);
  if (directions.appToTui && snapshot.appOnline && !dryRun) result.errors.push(...reportAgents(spaces, state));
  if (directions.tuiToApp) {
    syncTuiToApp({ tui, state, mirrors: snapshot.mirrors, liveTerminals: snapshot.guard.liveTerminals,
      ops: result.ops, errors: result.errors, dryRun });
  }
}

let previousAppOnline;

function syncOnce({ dryRun = false, closeEvents = [] } = {}) {
  const directions = readDirections();
  const result = { ops: [], errors: [], notes: [] };
  function reconcile(state) {
    // 保留布局和活跃窗格，暂停期间的关闭记录不参与后续联动。
    if (!directions.appToTui && !dryRun) {
      recentlyMissing.clear();
      for (const entry of Object.values(state.panes)) delete entry.closing;
    }
    if (!directions.tuiToApp) state.mirrors = {};
    if (!directions.appToTui && !directions.tuiToApp) return;
    const snapshot = readSnapshot();
    if (!dryRun && snapshot.appOnline !== previousAppOnline) {
      if (!snapshot.appOnline) result.notes.push('App 窗口不可用，读取 Core 保存的布局');
      else if (previousAppOnline === false) result.notes.push('App 窗口已连接，读取当前布局');
      previousAppOnline = snapshot.appOnline;
    }
    syncLayout(state, snapshot, directions, closeEvents, dryRun, result);
  }
  if (dryRun) reconcile(loadState());
  else withState(reconcile);
  return result;
}

// 窗口未启动时，使用 Core 中的布局文档，并根据同一 Core 的存活终端同步。
function readSnapshot() {
  const snapshotAt = Date.now();
  const windowSpaces = readApp();
  const spaces = windowSpaces ?? parseSavedAppLayout(readLayoutDocument());
  const live = new Set(liveTerminals(listTerminals().terminals).map((terminal) => terminal.address));
  const mirrors = readAppMirrors(spaces, live);
  return { spaces, mirrors, appOnline: windowSpaces !== null, guard: { snapshotAt, liveTerminals: live } };
}

module.exports = { PLAIN_ENV, loadState, withState, readApp, readTui, attachCommand, startTerminal, syncOnce };
