'use strict';

const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { basename, join } = require('node:path');

const { hcBinary } = require('./hc-cli');
const { runHerdr } = require('./herdr');
const { nameKey } = require('./sync');
const { TERMINAL_ID } = require('./tui-api');

const SOURCE_LABEL = 'herdr.tui-source';
const MIRROR_LABEL = 'herdr.tui-mirror=1';
const VIEW_SCRIPT = join(__dirname, '..', 'bin', 'tui-view.js');
const appSources = new Map();

function core(args) {
  const output = execFileSync(hcBinary(), args, { encoding: 'utf8', timeout: 8_000, stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(output);
}

function attachSource(argv = []) {
  const scriptIndex = argv.indexOf(VIEW_SCRIPT);
  if (scriptIndex > 0) return argv[scriptIndex + 1];
  const [program, terminal, attach, id] = argv.slice(-4);
  if (program && basename(program) === 'herdr' && terminal === 'terminal' && attach === 'attach' && TERMINAL_ID.test(id)) return id;
  return null;
}

function readAppMirrors(spaces, liveTerminals) {
  const owned = new Set(core(['ls', '--json', '--label', MIRROR_LABEL]).terminals.map(({ address }) => address));
  const visible = spaces.flatMap((space) => space.tabs.flatMap((tab) => tab.terminals));
  const addresses = new Set([...visible.filter((address) => liveTerminals.has(address)), ...owned]);
  for (const address of appSources.keys()) {
    if (!addresses.has(address)) appSources.delete(address);
  }
  for (const address of addresses) {
    if (appSources.has(address)) continue;
    const info = core(['get', '--json', address]);
    const source = info.labels?.[SOURCE_LABEL] || attachSource(info.argv);
    appSources.set(address, { source, owned: owned.has(address), localView: info.argv?.includes(VIEW_SCRIPT) });
  }
  return new Map([...appSources].filter(([, entry]) => TERMINAL_ID.test(entry.source ?? '')));
}

function forwardLayout(spaces, mirrors, liveTerminals) {
  return spaces.map((space) => ({
    ...space,
    tabs: space.tabs.map((tab) => {
      const terminals = tab.terminals.filter((address) => liveTerminals.has(address) && !mirrors.has(address));
      const agents = Object.fromEntries(terminals.filter((address) => tab.agents[address]).map((address) => [address, tab.agents[address]]));
      return { ...tab, terminals, agents };
    }),
  }));
}

function layoutId(prefix, id) {
  const hash = createHash('sha256').update(`herdr-tui:${id}`).digest('hex').slice(0, 32);
  return `${prefix}${hash}`;
}

// App 在 TUI 原生标签中创建窗格时，正向计划复用现有布局。
function mapMirrorLayout(tui, state, spaces) {
  const visible = new Map(spaces.map((space) => [space.spaceId, space]));
  for (const workspaceId of tui.workspaces.keys()) {
    const spaceId = layoutId('sp', workspaceId);
    if (visible.has(spaceId) && !state.spaces[spaceId]) {
      state.spaces[spaceId] = workspaceId;
      state.names[nameKey('space', spaceId)] = null;
    }
  }
  const appSpaceIds = new Map(Object.entries(state.spaces).map(([appId, tuiId]) => [tuiId, appId]));
  for (const [tuiTabId, { workspaceId }] of tui.tabs) {
    const spaceId = appSpaceIds.get(workspaceId);
    const tabId = layoutId('tb', tuiTabId);
    if (visible.get(spaceId)?.tabs.some((tab) => tab.tabId === tabId) && !state.tabs[tabId]) {
      state.tabs[tabId] = { tuiTabId, spaceId };
      state.names[nameKey('tab', tabId)] = null;
    }
  }
}

function isCoreAttach(paneId) {
  const { process_info: info } = runHerdr(['pane', 'process-info', '--pane', paneId]);
  return info.foreground_processes.some(({ argv }) =>
    ['hc', 'herdr-core'].includes(basename(argv?.[0] || '')) && argv[1] === 'attach');
}

function syncTuiToApp({ tui, state, mirrors, liveTerminals, ops, errors, dryRun = false }) {
  const ownedBySource = new Map();
  for (const [address, { source, owned, localView }] of mirrors) {
    if (!owned) continue;
    const existing = ownedBySource.get(source) || [];
    existing.push({ address, localView });
    ownedBySource.set(source, existing);
  }
  const live = new Set([...tui.panes.values()].map((pane) => pane.terminalId));
  for (const [source, existing] of ownedBySource) {
    if (live.has(source)) continue;
    for (const { address } of existing) {
      try {
        if (!dryRun) core(['kill', '--json', address]);
        ops.push({ type: 'closeAppMirror', terminal: address, source });
      } catch (error) {
        errors.push(`closeAppMirror ${address}: ${error.message}`);
      }
    }
  }
  for (const source of Object.keys(state.mirrors)) {
    if (!live.has(source)) delete state.mirrors[source];
  }

  const forwardPanes = new Set(Object.values(state.panes).map((entry) => entry.paneId));
  const appSpaceIds = new Map(Object.entries(state.spaces).map(([appId, tuiId]) => [tuiId, appId]));
  const appTabIds = new Map(Object.entries(state.tabs).map(([appId, entry]) => [entry.tuiTabId, appId]));
  const handled = new Set();
  for (const [paneId, pane] of tui.panes) {
    const source = pane.terminalId;
    if (!TERMINAL_ID.test(source ?? '') || forwardPanes.has(paneId) || handled.has(source)) continue;
    try {
      if (isCoreAttach(paneId)) continue;
      handled.add(source);
      const existing = ownedBySource.get(source) || [];
      const record = state.mirrors[source];
      if (record && !existing.length && !liveTerminals.has(record.address)) {
        const history = core(['ls', '--all', '--json', '--label', MIRROR_LABEL, '--label', `${SOURCE_LABEL}=${source}`]);
        const addressExists = history.terminals.some(({ address }) => address === record.address);
        const last = addressExists ? core(['get', '--json', record.address]) : null;
        if (last?.state === 'finished' && last.reason === 'killed' && last.labels?.[SOURCE_LABEL] === source) {
          if (!dryRun) runHerdr(['pane', 'close', paneId]);
          delete state.mirrors[source];
          ops.push({ type: 'closeTuiMirrorSource', paneId, source });
          continue;
        }
      }
      const active = existing.find((entry) => entry.localView && entry.address === record?.address)
        || existing.find((entry) => entry.localView);
      const spaceId = appSpaceIds.get(pane.workspaceId) || layoutId('sp', pane.workspaceId);
      const tabId = appTabIds.get(pane.tabId) || layoutId('tb', pane.tabId);
      let address = active?.address;
      if (!address) {
        const args = ['run', '--bg', '--json', '--no-parent',
          '--label', MIRROR_LABEL, '--label', `${SOURCE_LABEL}=${source}`,
          '--label', `herdr.space=${spaceId}`, '--label', `herdr.tab=${tabId}`];
        if (pane.cwd) args.push('--cwd', pane.cwd);
        address = dryRun ? null : core([...args, '--', process.execPath, VIEW_SCRIPT, source, paneId]).address;
        ops.push({ type: 'openAppMirror', terminal: address, source, spaceId, tabId });
      }
      if (!dryRun) state.mirrors[source] = { address };
      for (const previous of existing) {
        if (previous.address === address) continue;
        if (!dryRun) core(['kill', '--json', previous.address]);
        ops.push({ type: 'replaceAppMirror', terminal: previous.address, source });
      }
    } catch (error) {
      errors.push(`syncAppMirror ${paneId}: ${error.message}`);
    }
  }
}

module.exports = { core, readAppMirrors, forwardLayout, mapMirrorLayout, syncTuiToApp };
