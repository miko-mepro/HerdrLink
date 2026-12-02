#!/usr/bin/env node
'use strict';

const { execFile, spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { StringDecoder } = require('node:string_decoder');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { followAgent } = require('../lib/agent-stream');
const { hcBinary } = require('../lib/hc-cli');
const { herdrBinary } = require('../lib/herdr');
const { getTerminalPane, request, socketPath, TERMINAL_ID } = require('../lib/tui-api');

const [terminalId, initialPaneId] = process.argv.slice(2);
const input = process.stdin;
const output = process.stdout;
const METADATA_INTERVAL_MS = 150;
const PROGRAM_INTERVAL_MS = 1000;
const exec = promisify(execFile);
const APP_NAME = /^[A-Za-z0-9_.+-]{1,32}$/;
const AGENT_STATES = new Set(['idle', 'working', 'blocked', 'done']);
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const LOCAL_INPUT = /\x1b\[(?:<(?<button>\d{1,3});(?<column>\d{1,5});(?<row>\d{1,5})(?<edge>[Mm])|(?<page>[56])~|(?<focus>[IO])|200~)/;
const decoder = new StringDecoder('utf8');

let paneId = initialPaneId;
let previousStatus;
let previousTitle;
let usingTerminal = false;
let stopped = false;
let inputQueue = Promise.resolve();
let pendingInput = '';
let inputTimeout;
let observer;
let awaitingFullFrame = true;
let waitingForDrain = false;
let stopAgentStream;
let streamingAgent = false;
let agentStreamFailed = false;

async function getPane() {
  const current = await getTerminalPane(terminalId, paneId);
  if (current) paneId = current.pane_id;
  return current;
}

function reportAgent({ agent, agent_status: state }) {
  const report = APP_NAME.test(agent ?? '') && AGENT_STATES.has(state) ? `state=${state}:app=${agent}` : 'state=clear';
  if (report !== previousStatus) output.write(`\x1b]7501;${report}\x1b\\`);
  previousStatus = report;
}

function updateAgent(state, error) {
  if (stopped) return;
  streamingAgent = state !== null;
  if (streamingAgent) {
    agentStreamFailed = false;
    reportAgent(state);
  } else if (!agentStreamFailed && error) {
    agentStreamFailed = true;
    process.stderr.write(`Herdr Agent 状态流：${error.message}\n`);
  }
}

function reportMetadata(pane) {
  if (!streamingAgent) reportAgent(pane);
  const title = (pane.terminal_title_stripped || pane.agent || 'TUI').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
  if (title !== previousTitle) output.write(`\x1b]0;${title}\x1b\\`);
  previousTitle = title;
}

async function setLabels(address, ...labels) {
  await exec(hcBinary(), ['label', address, ...labels], { timeout: 4_000 });
}

async function sourceProgram(paneId) {
  const { process_info: info } = await request('pane.process_info', { pane_id: paneId });
  const processes = info.foreground_processes ?? [];
  const process = processes.find(({ pid }) => pid === info.foreground_process_group_id) || processes[0];
  const executable = process?.argv?.[0] || process?.argv0 || process?.name || '';
  return executable.split(/[\\/]/).at(-1).replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

async function reportProgram(address) {
  let previousProgram;
  while (!stopped) {
    const target = paneId;
    let program;
    try {
      program = await sourceProgram(target);
    } catch (error) {
      if (error.code !== 'pane_not_found') throw error;
    }
    if (stopped) return;
    if (target === paneId && program !== undefined && program !== previousProgram) {
      await setLabels(address, `herdr.tui-program=${program}`);
      previousProgram = program;
    }
    await delay(PROGRAM_INTERVAL_MS);
  }
}

function viewport() {
  return { cols: output.columns || 80, rows: output.rows || 24 };
}

function sendViewportCommand(type, params = {}) {
  if (!stopped) observer.stdin.write(JSON.stringify({ type, ...params }) + '\n');
}

function observe() {
  const { cols, rows } = viewport();
  observer = spawn(herdrBinary(), ['terminal', 'session', 'observe', terminalId,
    '--live', '--cols', String(cols), '--rows', String(rows)], {
    env: { ...process.env, HERDR_SOCKET_PATH: socketPath() },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: observer.stdout });
  lines.on('line', (line) => {
    if (stopped) return;
    try {
      const frame = JSON.parse(line);
      if (frame.type === 'terminal.closed') return;
      if (frame.type === 'terminal.mouse_capture' && typeof frame.enabled === 'boolean') {
        // 1000 保持本地滚轮，1002 同时允许用户启用右键转发。
        output.write(frame.enabled ? '\x1b[?1000l\x1b[?1002h' : '\x1b[?1002l\x1b[?1000h');
        return;
      }
      if (frame.type !== 'terminal.frame' || frame.encoding !== 'ansi' || typeof frame.bytes !== 'string') {
        throw new Error('终端观察流返回了无效画面');
      }
      const { cols, rows } = viewport();
      // 新尺寸的完整帧建立增量帧的绘制基准。
      if (frame.width !== cols || frame.height !== rows || (awaitingFullFrame && !frame.full)) return;
      awaitingFullFrame = false;
      if (!output.write(Buffer.from(frame.bytes, 'base64')) && !waitingForDrain) {
        waitingForDrain = true;
        lines.pause();
        output.once('drain', () => {
          waitingForDrain = false;
          if (!stopped) lines.resume();
        });
      }
    } catch (error) {
      fail(error);
    }
  });
  observer.once('error', fail);
  observer.stdin.on('error', (error) => {
    if (error.code !== 'EPIPE') fail(error);
  });
  observer.once('close', (code, signal) => {
    if (stopped) return;
    if (code || signal) {
      fail(new Error(`终端观察流退出：${signal || code}`));
      return;
    }
    getPane().then((pane) => {
      if (stopped) return;
      if (pane) fail(new Error('终端观察流已关闭'));
      else sourceClosed();
    }).catch(fail);
  });
}

function scrollBy(lines) {
  sendViewportCommand('terminal.scroll', { direction: lines > 0 ? 'up' : 'down', lines: Math.abs(lines) });
}

function send(text, paste = false) {
  if (!text) return;
  sendViewportCommand('terminal.follow');
  inputQueue = inputQueue.then(async () => {
    if (stopped) return;
    const method = paste ? 'pane.send_input' : 'pane.send_text';
    const target = paneId;
    try {
      await request(method, { pane_id: target, text });
    } catch (error) {
      if (error.code !== 'pane_not_found') throw error;
      const pane = await getPane();
      if (!pane) {
        sourceClosed();
        return;
      }
      if (!stopped && paneId !== target) await request(method, { pane_id: paneId, text });
      else if (!stopped) throw error;
    }
  }).catch(fail);
}

function flushInput() {
  clearTimeout(inputTimeout);
  while (pendingInput) {
    const token = LOCAL_INPUT.exec(pendingInput);
    if (!token) {
      // CSI 和 UTF-8 都可能跨过 stdin 的数据块边界。
      const incomplete = /\x1b(?:\[(?:<[0-9;]*|[0-9]*))?$/.exec(pendingInput);
      if (incomplete) {
        send(pendingInput.slice(0, incomplete.index));
        pendingInput = incomplete[0];
        inputTimeout = setTimeout(() => {
          send(pendingInput);
          pendingInput = '';
        }, 35);
        return;
      }
      send(pendingInput);
      pendingInput = '';
      return;
    }
    send(pendingInput.slice(0, token.index));
    pendingInput = pendingInput.slice(token.index);
    if (token[0] === PASTE_START) {
      const end = pendingInput.indexOf(PASTE_END, PASTE_START.length);
      if (end < 0) return;
      send(pendingInput.slice(PASTE_START.length, end), true);
      pendingInput = pendingInput.slice(end + PASTE_END.length);
      continue;
    }
    pendingInput = pendingInput.slice(token[0].length);
    const { button, column, row, edge, page, focus } = token.groups;
    if (focus) {
      // App 镜像使用 DEC 1004 上报可见窗格的尺寸控制状态。
      sendViewportCommand('terminal.focus', { focused: focus === 'I' });
    } else if (page) {
      scrollBy((page === '5' ? 1 : -1) * Math.max(1, viewport().rows - 1));
    } else {
      const mouse = Number(button);
      if ((mouse & 0b11000000) === 64 && (mouse & 3) < 2) {
        scrollBy(mouse & 1 ? -3 : 3);
      } else if ((mouse & 0b11000011) === 2) {
        const x = Number(column);
        const y = Number(row);
        const { cols, rows } = viewport();
        if (x < 1 || x > cols || y < 1 || y > rows) continue;
        // SGR 的 Shift、Ctrl、Alt 位映射到 crossterm 修饰键。
        const modifiers = ((mouse & 4) >> 2) | ((mouse & 16) >> 3) | ((mouse & 8) >> 1);
        sendViewportCommand('terminal.mouse', {
          action: edge === 'm' ? 'up' : mouse & 32 ? 'drag' : 'down',
          button: 'right', column: x - 1, row: y - 1, modifiers,
        });
      }
    }
  }
}

function restoreTerminal() {
  if (!usingTerminal) return;
  output.write('\x1b]7501;state=clear\x1b\\\x1b[?2026l\x1b[?1000l\x1b[?1002l\x1b[?1004l\x1b[?1006l\x1b[?2004l\x1b[?7h\x1b[0 q\x1b[?25h\x1b[?1049l');
  input.setRawMode(false);
  usingTerminal = false;
}

function stop() {
  if (stopped) return;
  stopped = true;
  stopAgentStream?.();
  observer?.kill();
  restoreTerminal();
  clearTimeout(inputTimeout);
  input.pause();
}

function fail(error) {
  if (stopped) return;
  stop();
  process.stderr.write(`Herdr 终端桥接：${error.message}\n`);
  process.exitCode = 1;
}

function sourceClosed() {
  stop();
  output.write('TUI 源终端已关闭。\r\n');
}

async function main() {
  if (!TERMINAL_ID.test(terminalId ?? '')) throw new Error('终端 ID 无效');
  if (!input.isTTY || !output.isTTY) throw new Error('桥接需要交互式终端');
  const address = process.env.HC_TERMINAL_ID;
  if (!address) throw new Error('桥接需要运行在 Herdr App 终端里');
  let pane = await getPane();
  if (!pane) throw new Error(`找不到终端 ${terminalId}`);
  await setLabels(address, `herdr.tui-source=${terminalId}`, 'herdr.mouse=wheel');
  process.once('exit', restoreTerminal);
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.once(signal, stop);
  input.setRawMode(true);
  usingTerminal = true;
  output.write('\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?1000h\x1b[?1004h\x1b[?1006h\x1b[?2004h');
  observe();
  output.on('resize', () => {
    awaitingFullFrame = true;
    sendViewportCommand('terminal.resize', viewport());
  });
  input.on('data', (chunk) => {
    pendingInput += decoder.write(chunk);
    flushInput();
  });
  input.once('end', stop);
  stopAgentStream = followAgent(terminalId, paneId, updateAgent);
  reportProgram(address).catch(fail);
  while (!stopped && pane) {
    reportMetadata(pane);
    await delay(METADATA_INTERVAL_MS);
    if (!stopped) pane = await getPane();
  }
  if (!stopped) sourceClosed();
}

main().catch(fail);
