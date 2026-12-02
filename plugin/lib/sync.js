'use strict';

// Pure logic for the app <-> TUI sync: parse `herdr-app ls` (JSON) and the herdr
// TUI lists, then diff the desired layout against the recorded mapping and the
// live TUI panes into a list of ops. No I/O here.

const crypto = require('node:crypto');

const { isValidAddress } = require('./hc');

const LABEL_NUMBER_RE = /^\[\d+\]\s*/;
// Programs that run in a fresh synced pane, so herdr may label its tab after them.
const AUTO_TAB_LABELS = new Set(['hc', 'node', 'sh', 'bash', 'zsh', 'fish', 'hc-shell']);
const APP_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

class SyncParseError extends Error {}

function emptyState() {
  return { spaces: {}, tabs: {}, panes: {}, detached: {}, asked: {}, names: {}, mirrors: {} };
}

// Fills missing keys so an old or hand-edited state file still works.
function normalizeState(raw) {
  const state = emptyState();
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(state)) {
      if (raw[key] && typeof raw[key] === 'object' && !Array.isArray(raw[key])) {
        state[key] = { ...raw[key] };
      }
    }
  }
  return state;
}

// Agent of each synced terminal, from the app's view: Map address -> { agent, state }.
// herdr shows no agent in a synced pane (it runs `hc attach`), so the watcher reports it.
const PANE_AGENT_STATES = new Set(['idle', 'working', 'blocked']);
function paneAgents(spaces) {
  const out = new Map();
  for (const space of spaces) {
    for (const tab of space.tabs) {
      for (const [address, info] of Object.entries(tab.agents || {})) {
        out.set(address, { agent: info.app, state: PANE_AGENT_STATES.has(info.status) ? info.status : 'unknown' });
      }
    }
  }
  return out;
}

// Returns the local spaces from `herdr-app ls` (JSON):
// [{ spaceId, name, folder, tabs: [{ tabId, name, terminals: [address], agents: { address: { app, status } } }] }].
// Spaces on other machines are skipped: their labels live on that machine's core.
function parseAppLs(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new SyncParseError(`herdr-app ls did not return JSON: ${error.message}`);
  }
  return readAppSpaces(data, (tab) => Array.isArray(tab.terminals) ? tab.terminals : []);
}

function* savedTabTerminals(node) {
  if (node?.type === 'block' && node.content?.terminal) yield node.content;
  for (const child of node?.children || []) yield* savedTabTerminals(child);
}

function parseSavedAppLayout(document) {
  if (document === null) return [];
  return readAppSpaces(document, (tab) => savedTabTerminals(tab.root));
}

function readAppSpaces(data, readTerminals) {
  if (!data || !Array.isArray(data.spaces)) {
    throw new SyncParseError('herdr-app ls JSON has no spaces array');
  }
  const spaces = [];
  for (const space of data.spaces) {
    if (!space || !isAppId(space.id) || space.machine) {
      continue;
    }
    const tabs = [];
    for (const tab of Array.isArray(space.tabs) ? space.tabs : []) {
      if (!tab || !isAppId(tab.id)) {
        continue;
      }
      const terminals = [];
      const agents = {};
      for (const entry of readTerminals(tab)) {
        const address = entry && entry.terminal;
        if (!isValidAddress(address)) {
          continue;
        }
        terminals.push(address);
        if (entry.app) {
          agents[address] = { app: entry.app, status: stringOr(entry.status, null) };
        }
      }
      tabs.push({ tabId: tab.id, name: stringOr(tab.name, ''), terminals, agents });
    }
    spaces.push({ spaceId: space.id, name: stringOr(space.name, ''), folder: stringOr(space.folder, ''), tabs });
  }
  return spaces;
}

// Builds the TUI view from the `result` of `herdr workspace list`, `tab list` and `pane list`.
function parseTui({ workspaces, tabs, panes }) {
  const view = { workspaces: new Map(), tabs: new Map(), panes: new Map() };
  for (const ws of workspaces?.workspaces || []) {
    view.workspaces.set(ws.workspace_id, stripNumber(ws.label));
  }
  for (const tab of tabs?.tabs || []) {
    view.tabs.set(tab.tab_id, { label: stripNumber(tab.label), workspaceId: tab.workspace_id });
  }
  for (const pane of panes?.panes || []) {
    const cwd = pane.foreground_cwd || pane.cwd;
    view.panes.set(pane.pane_id, {
      tabId: pane.tab_id,
      workspaceId: pane.workspace_id,
      title: stringOr(pane.terminal_title_stripped, ''),
      ...(pane.terminal_id ? { terminalId: pane.terminal_id } : {}),
      ...(cwd ? { cwd } : {}),
    });
  }
  return view;
}

// The herdr TUI prefixes list labels with their number, for example "[3] skills".
function stripNumber(label) {
  return stringOr(label, '').replace(LABEL_NUMBER_RE, '');
}

// Diffs the app layout against the mapping and the live TUI into ordered ops:
//   forget       { terminal }                        terminal ended, pane already gone
//   closePane    { terminal, paneId }                terminal ended, close its pane
//   unmapSpace   { spaceId } / unmapTab { tabId }    the TUI workspace or tab is gone
//   reopen       { terminal }                        every synced pane vanished (TUI restart): open again, no question
//   ask          { terminals }                       the user closed synced panes: ask kill / keep / reopen
//   createWorkspace { spaceId, name, folder }
//   renameWorkspace { spaceId, workspaceId, name }  app name -> TUI
//   renameAppSpace  { spaceId, workspaceId, name }  TUI name -> app
//   createTab    { spaceId, tabId, name, folder }
//   renameTab    { tabId, tuiTabId, name }           app name -> TUI
//   renameAppTab { tabId, tuiTabId, name }           TUI name -> app
//   recordName   { key, name }                       both sides agree: remember the name
//   openPane     { spaceId, tabId, terminal }
//   healPane     { terminal, paneId, reason }        planHeal: attach not running in a live terminal's pane
// The executor runs them in order; create ops record their ids so later ops can find them.
// True when an ended-looking terminal's pane must stay: hc still lists the terminal
// as live, or its pane entry was recorded after the app snapshot was read
// (the app may not list a just-started terminal yet).
function holdPane(terminal, entry, { liveTerminals, snapshotAt } = {}) {
  if (liveTerminals && liveTerminals.has(terminal)) return true;
  return Number.isFinite(snapshotAt) && Number.isFinite(entry.recordedAt) && entry.recordedAt >= snapshotAt;
}

function planPaneChanges(spaces, tui, state, guard) {
  const ops = [];
  const desired = new Map();
  for (const space of spaces) {
    for (const tab of space.tabs) {
      for (const terminal of tab.terminals) {
        desired.set(terminal, { spaceId: space.spaceId, tabId: tab.tabId });
      }
    }
  }

  const missing = [];
  for (const [terminal, entry] of Object.entries(state.panes)) {
    const paneLive = tui.panes.has(entry.paneId);
    if (!desired.has(terminal)) {
      if (holdPane(terminal, entry, guard)) continue;
      ops.push(paneLive ? { type: 'closePane', terminal, paneId: entry.paneId } : { type: 'forget', terminal });
    } else if (!paneLive && !state.asked[terminal] && !entry.closing && !guard.holdMissing?.has(terminal)) {
      missing.push(terminal);
    }
  }
  for (const terminal of new Set([...Object.keys(state.detached), ...Object.keys(state.asked)])) {
    if (!desired.has(terminal) && !state.panes[terminal]) {
      ops.push({ type: 'forget', terminal });
    }
  }

  // Sync always: a synced pane closed in the TUI reopens while its terminal runs. No popup.
  const reopened = new Set();
  for (const terminal of missing) {
    ops.push({ type: 'reopen', terminal });
    reopened.add(terminal);
  }

  return { ops, reopened };
}

function planSync(spaces, tui, rawState, guard = {}, { appToTui = true, tuiToApp = true, appOnline = true } = {}) {
  const state = normalizeState(rawState);
  const { ops, reopened } = appToTui ? planPaneChanges(spaces, tui, state, guard) : { ops: [], reopened: new Set() };
  const spaceLive = new Map();
  for (const [spaceId, workspaceId] of Object.entries(state.spaces)) {
    const live = tui.workspaces.has(workspaceId);
    spaceLive.set(spaceId, live);
    if (!live) ops.push({ type: 'unmapSpace', spaceId });
  }
  const tabLive = new Map();
  for (const [tabId, entry] of Object.entries(state.tabs)) {
    const live = tui.tabs.has(entry.tuiTabId) && spaceLive.get(entry.spaceId) !== false;
    tabLive.set(tabId, live);
    if (!live) ops.push({ type: 'unmapTab', tabId });
  }

  const needsPane = (terminal) =>
    appToTui && (reopened.has(terminal) || (!state.panes[terminal] && !state.detached[terminal] && !state.asked[terminal]));

  for (const space of spaces) {
    const workspaceId = spaceLive.get(space.spaceId) ? state.spaces[space.spaceId] : null;
    const openTabs = space.tabs.filter((tab) => tab.terminals.some(needsPane));
    if (workspaceId && appOnline) {
      const key = nameKey('space', space.spaceId);
      const tuiName = tui.workspaces.get(workspaceId) || '';
      const direction = nameDirection(state.names[key], space.name, tuiName);
      if (appToTui && direction === 'toTui') ops.push({ type: 'renameWorkspace', spaceId: space.spaceId, workspaceId, name: space.name });
      if (tuiToApp && direction === 'toApp') ops.push({ type: 'renameAppSpace', spaceId: space.spaceId, workspaceId, name: tuiName });
      if (direction === 'record') ops.push({ type: 'recordName', key, name: space.name });
    } else if (!workspaceId && openTabs.length > 0) {
      ops.push({ type: 'createWorkspace', spaceId: space.spaceId, name: space.name, folder: space.folder });
    }
    for (const tab of space.tabs) {
      const appTabName = appTabNameOf(tab);
      const tuiTabId = tabLive.get(tab.tabId) ? state.tabs[tab.tabId].tuiTabId : null;
      const toOpen = tab.terminals.filter(needsPane);
      if (tuiTabId && appOnline) {
        const key = nameKey('tab', tab.tabId);
        const tuiName = unnumbered(tui.tabs.get(tuiTabId)?.label || '');
        // A tab label herdr made from the running program or its title changes on its own.
        // Syncing it would flap the name between both sides, so only user-set names sync.
        const paneTitles = [...tui.panes.values()].filter((pane) => pane.tabId === tuiTabId).map((pane) => pane.title);
        const isAuto = (label) => isAutoTabLabel(label, { titles: paneTitles });
        if (!isAuto(tuiName) && !isAuto(appTabName)) {
          const direction = nameDirection(state.names[key], appTabName, tuiName);
          if (appToTui && direction === 'toTui') ops.push({ type: 'renameTab', tabId: tab.tabId, tuiTabId, name: appTabName });
          if (tuiToApp && direction === 'toApp') ops.push({ type: 'renameAppTab', tabId: tab.tabId, tuiTabId, name: tuiName });
          if (direction === 'record') ops.push({ type: 'recordName', key, name: appTabName });
        }
      } else if (!tuiTabId && toOpen.length > 0) {
        ops.push({ type: 'createTab', spaceId: space.spaceId, tabId: tab.tabId, name: appTabName, folder: space.folder });
      }
      for (const terminal of toOpen) {
        ops.push({ type: 'openPane', spaceId: space.spaceId, tabId: tab.tabId, terminal });
      }
    }
  }
  return ops;
}

const HEAL_MIN_AGE_MS = 6000;
const HEAL_BROKEN_PASSES = 2;
const HEAL_MAX_TRIES = 3;
const HEAL_WINDOW_MS = 10 * 60 * 1000;

// 识别运行中的 Core 镜像，支持全路径及交互和观察模式。
function isAttachArgv(argv, terminal) {
  if (!Array.isArray(argv) || argv.length < 3) return false;
  if (!['hc', 'herdr-core'].includes(String(argv[0]).split('/').pop()) || argv[1] !== 'attach') return false;
  const args = argv.slice(2, -1);
  return argv.at(-1) === terminal && (args.length === 0 ||
    (args.length === 1 && ['--observe', '--keep-source-size'].includes(args[0])));
}

// In-memory heal bookkeeping (the watcher keeps it; a restart starts fresh).
function createHealTracker() {
  return { brokenPasses: new Map(), heals: new Map(), gaveUp: new Set() };
}

// Finds synced panes whose `hc attach` is not running, for terminals hc lists as live.
// readProcesses(paneId) returns the foreground argv lists, or null when it cannot be read.
// A pane is broken after HEAL_BROKEN_PASSES passes in a row, and never judged while
// younger than HEAL_MIN_AGE_MS. Each terminal heals at most HEAL_MAX_TRIES times per window.
// Returns { ops: [healPane { terminal, paneId, reason }], notes: [log lines] }.
function planHeal({ tracker, state, tui, liveTerminals, now, readProcesses, commit = true }) {
  const ops = [];
  const notes = [];
  if (!liveTerminals) return { ops, notes };
  const passes = commit ? tracker.brokenPasses : new Map(tracker.brokenPasses);
  for (const [terminal, entry] of Object.entries(state.panes)) {
    if (!liveTerminals.has(terminal) || !tui.panes.has(entry.paneId)) {
      passes.delete(terminal);
      continue;
    }
    if (!Number.isFinite(entry.recordedAt) || now - entry.recordedAt < HEAL_MIN_AGE_MS) continue;
    const processes = readProcesses(entry.paneId);
    if (!processes) continue;
    if (processes.some((argv) => isAttachArgv(argv, terminal))) {
      passes.delete(terminal);
      continue;
    }
    const count = (passes.get(terminal) || 0) + 1;
    passes.set(terminal, count);
    if (count < HEAL_BROKEN_PASSES) continue;
    const recent = (tracker.heals.get(terminal) || []).filter((at) => now - at < HEAL_WINDOW_MS);
    if (recent.length >= HEAL_MAX_TRIES) {
      if (commit && !tracker.gaveUp.has(terminal)) {
        tracker.gaveUp.add(terminal);
        notes.push(`healPane ${terminal}: giving up after ${HEAL_MAX_TRIES} tries in ${HEAL_WINDOW_MS / 60000} min`);
      }
      continue;
    }
    if (commit) {
      tracker.heals.set(terminal, [...recent, now]);
      tracker.gaveUp.delete(terminal);
      passes.delete(terminal);
    }
    const names = processes.map((argv) => String(argv?.[0] || '').split('/').pop()).filter(Boolean);
    ops.push({ type: 'healPane', terminal, paneId: entry.paneId, reason: `attach not running: foreground=${names.join(',') || 'none'}` });
  }
  return { ops, notes };
}

// The app lists an unnamed tab by its number ("2"). The TUI drops such a label too.
function appTabNameOf(tab) {
  return unnumbered(tab.name);
}

function unnumbered(name) {
  return /^\d+$/.test(name) ? '' : name;
}

function nameKey(kind, id) {
  return `${kind}:${id}`;
}

// Which side's name wins for one space or tab. `last` is the name both sides had at
// the last sync: a string, undefined (never recorded), or null (born in the TUI, so the
// TUI name goes to the app first). Returns 'toTui', 'toApp', 'record' or null.
// An unnamed app side ('') takes a TUI rename; the executor drops TUI labels that
// herdr made from the running program (see isAutoTabLabel).
function nameDirection(last, appName, tuiName) {
  if (appName === tuiName) return last === appName ? null : 'record';
  if (last === null) return tuiName ? 'toApp' : null;
  if (tuiName === last) return appName ? 'toTui' : null;
  if (last !== undefined && tuiName && (appName === last || appName === '')) return 'toApp';
  return appName ? 'toTui' : null;
}

// herdr labels an unnamed TUI tab after what runs in it: a process name ("node",
// "zsh") or a terminal title. Such a label is not a name to give the app tab.
function isAutoTabLabel(label, { processNames = [], titles = [] }) {
  const stripped = (value) => String(value || '').replace(/^-/, '').split('/').pop();
  if (AUTO_TAB_LABELS.has(label)) return true;
  return processNames.some((name) => stripped(name) === label) || titles.includes(label);
}

// Finds the app space and tab a TUI pane belongs to, from the mapping. Either can be null.
function appPlaceFor(state, { workspaceId, tuiTabId }) {
  const normalized = normalizeState(state);
  const spaceId = Object.keys(normalized.spaces).find((id) => normalized.spaces[id] === workspaceId) || null;
  const tabId = Object.keys(normalized.tabs).find((id) => normalized.tabs[id].tuiTabId === tuiTabId) || null;
  return { spaceId: tabId ? normalized.tabs[tabId].spaceId : spaceId, tabId };
}

function randomId(prefix) {
  return prefix + crypto.randomBytes(16).toString('hex');
}

// Picks the app space and tab for a new terminal in a TUI workspace and tab, and the
// `hc run` argv for it. Unmapped ones get new ids, recorded in state (mutated) with a
// null name, so the next sync pass names the new app space or tab after the TUI one.
function placeForPane(state, { workspaceId, tuiTabId, cwd, shell, shellArgs, newId = randomId }) {
  const place = appPlaceFor(state, { workspaceId, tuiTabId });
  const spaceId = place.spaceId || newId('sp');
  const tabId = place.tabId || newId('tb');
  if (!place.spaceId) state.names[nameKey('space', spaceId)] = null;
  if (!place.tabId) state.names[nameKey('tab', tabId)] = null;
  state.spaces[spaceId] = workspaceId;
  state.tabs[tabId] = { tuiTabId, spaceId };
  return { spaceId, tabId, argv: syncedRunArgv({ spaceId, tabId, cwd, shell, shellArgs }) };
}

// argv for `hc run` that starts a kept shell the app adopts into that space and tab.
// shellArgs, when given, replaces the plain shell (for example a shell that resumes an agent).
function syncedRunArgv({ spaceId, tabId, cwd, shell, shellArgs }) {
  if (!isAppId(spaceId) || !isAppId(tabId)) {
    throw new SyncParseError(`bad app ids: space ${spaceId}, tab ${tabId}`);
  }
  const argv = ['run', '--bg', '--keep', '--json', '--no-parent', '--label', `herdr.space=${spaceId}`, '--label', `herdr.tab=${tabId}`];
  if (cwd) argv.push('--cwd', cwd);
  argv.push('--', ...(shellArgs && shellArgs.length > 0 ? shellArgs : [shell || '/bin/sh']));
  return argv;
}

function isAppId(value) {
  return typeof value === 'string' && APP_ID_RE.test(value);
}

function stringOr(value, fallback) {
  return typeof value === 'string' ? value : fallback;
}

module.exports = {
  SyncParseError,
  emptyState,
  normalizeState,
  parseAppLs,
  parseSavedAppLayout,
  parseTui,
  stripNumber,
  holdPane,
  planSync,
  paneAgents,
  appPlaceFor,
  placeForPane,
  nameKey,
  nameDirection,
  isAutoTabLabel,
  isAttachArgv,
  createHealTracker,
  planHeal,
  syncedRunArgv,
  isAppId,
};
