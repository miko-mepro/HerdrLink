'use strict';

// Background watcher (the [[startup]] hook): keeps one TUI workspace per app space,
// one TUI tab per app tab and one `hc attach` pane per app terminal.
//   node bin/sync.js            watch, one pass every HC_SYNC_MS (default 3000)
//   node bin/sync.js --once     one pass, then exit
//   node bin/sync.js --dry-run  print the ops one pass would run, change nothing

const fs = require('node:fs');
const path = require('node:path');
const { isMainThread, parentPort, Worker } = require('node:worker_threads');

const { startAgentServer } = require('../lib/agent-stream');
const { stateDir } = require('../lib/bridge-config');
const { syncOnce } = require('../lib/sync-run');
const { openApi } = require('../lib/tui-api');

const PID_FILE = 'sync.pid';
const DEFAULT_INTERVAL_MS = 3000;
const CLOSE_EVENTS = ['pane.closed', 'tab.closed', 'workspace.closed'];
const LAYOUT_EVENTS = ['pane.created', 'tab.created', 'workspace.created', ...CLOSE_EVENTS];

function log(line) {
  process.stderr.write(`${new Date().toISOString()} hc-sync: ${line}\n`);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// One watcher per state dir. Returns false when another live watcher holds the pid file.
function takePidFile() {
  fs.mkdirSync(stateDir(), { recursive: true });
  const file = path.join(stateDir(), PID_FILE);
  const holder = Number.parseInt(fs.readFileSync(file, { encoding: 'utf8', flag: 'a+' }), 10);
  if (Number.isInteger(holder) && holder !== process.pid && isAlive(holder)) return false;
  fs.writeFileSync(file, String(process.pid));
  const release = () => {
    try {
      if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.unlinkSync(file);
    } catch {
      // gone already
    }
  };
  process.once('exit', release);
  return true;
}

function pass(dryRun, closeEvents) {
  const { ops, errors, notes } = syncOnce({ dryRun, closeEvents });
  for (const error of errors) log(error);
  for (const note of notes) log(note);
  return ops;
}

function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--dry-run')) {
    process.stdout.write(JSON.stringify(pass(true), null, 2) + '\n');
    return;
  }
  if (args.has('--once')) {
    for (const op of pass(false)) log(JSON.stringify(op));
    return;
  }
  if (!takePidFile()) {
    log('another watcher is running; exiting');
    return;
  }
  const interval = Number.parseInt(process.env.HC_SYNC_MS, 10) || DEFAULT_INTERVAL_MS;
  const pidFile = path.join(stateDir(), PID_FILE);
  const closeEvents = [];
  const worker = new Worker(__filename);
  const agentServer = startAgentServer(log);
  let activeEvents;
  let rerun = false;
  let stopping = false;
  let subscription;
  let retry;
  let timer;
  const schedule = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(tick, ms);
  };
  function tick() {
    // A newer watcher took over (or the pid file is gone): leave, so two never run.
    let holder = '';
    try {
      holder = fs.readFileSync(pidFile, 'utf8');
    } catch {
      // missing: treated as lost
    }
    if (holder !== String(process.pid)) {
      log('pid file no longer ours; exiting');
      stop();
      return;
    }
    activeEvents = closeEvents.splice(0);
    worker.postMessage(activeEvents);
  }
  worker.on('message', ({ error }) => {
    if (error) {
      log(`pass failed: ${error}`);
      closeEvents.unshift(...activeEvents);
    }
    activeEvents = undefined;
    if (stopping) {
      finish();
      return;
    }
    schedule(rerun ? 100 : interval);
    rerun = false;
  });
  worker.once('error', (error) => {
    log(`布局线程：${error.message}`);
    finish(1);
  });
  worker.once('exit', (code) => {
    log(`布局线程退出：${code}`);
    finish(1);
  });

  function subscribe() {
    subscription = openApi('events.subscribe', { subscriptions: LAYOUT_EVENTS.map((type) => ({ type })) }, (message) => {
      if (CLOSE_EVENTS.includes(message.event)) closeEvents.push(message);
      if (activeEvents) rerun = true;
      else schedule(100);
    }, (error) => {
      if (stopping) return;
      log(`TUI 事件连接关闭${error ? `：${error.message}` : ''}`);
      retry = setTimeout(subscribe, interval);
    });
  }
  function finish(code = 0) {
    agentServer.close();
    process.exit(code);
  }
  function stop() {
    stopping = true;
    clearTimeout(timer);
    clearTimeout(retry);
    subscription?.destroy();
    if (!activeEvents) finish();
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
  subscribe();
  schedule(interval);
}

if (isMainThread) {
  main();
} else {
  parentPort.on('message', (closeEvents) => {
    try {
      for (const op of pass(false, closeEvents)) log(JSON.stringify(op));
      parentPort.postMessage({});
    } catch (error) {
      parentPort.postMessage({ error: error.message });
    }
  });
}
