'use strict';

const { chmodSync, lstatSync, unlinkSync } = require('node:fs');
const { createServer } = require('node:net');
const { join } = require('node:path');
const { stateDir } = require('./bridge-config');
const { getTerminalPane, openApi, TERMINAL_ID } = require('./tui-api');

const RETRY_MS = 1000;
const SETUP_TIMEOUT_MS = 4000;
const REQUEST_LIMIT = 1024;

function agentSocketPath() {
  return join(stateDir(), 'agents.sock');
}

function watchTerminalAgent(terminalId, initialPaneId, publish, log) {
  let paneId = initialPaneId;
  let subscription;
  let retry;
  let stopped = false;
  const clear = { agent: null, agent_status: null };

  function reconnect(error) {
    if (stopped) return;
    if (error) {
      log(`Agent 订阅 ${terminalId}：${error.message}`);
      publish(null);
    }
    retry = setTimeout(connect, RETRY_MS);
  }

  async function connect() {
    try {
      const pane = await getTerminalPane(terminalId, paneId);
      if (stopped) return;
      if (!pane) {
        publish(clear);
        reconnect();
        return;
      }
      paneId = pane.pane_id;
      subscribe(paneId);
    } catch (error) {
      reconnect(error);
    }
  }

  function subscribe(target) {
    let reading = false;
    let dirty = false;
    let moved = false;

    async function refresh() {
      dirty = true;
      if (reading) return;
      reading = true;
      try {
        // 快照和事件没有共用序号。事件只触发读取，读取期间的变化合并到下一次读取。
        while (dirty && subscription === socket && !socket.destroyed) {
          dirty = false;
          const pane = await getTerminalPane(terminalId, target);
          if (subscription !== socket || socket.destroyed) return;
          if (!pane || pane.pane_id !== target) {
            if (!pane) publish(clear);
            paneId = pane?.pane_id;
            moved = true;
            socket.destroy();
            return;
          }
          if (!dirty) publish({ agent: pane.agent ?? null, agent_status: pane.agent_status });
        }
      } catch (error) {
        socket.destroy(error);
      } finally {
        reading = false;
      }
    }

    const subscriptions = [{ type: 'pane.agent_status_changed', pane_id: target },
      { type: 'pane.agent_detected' }, { type: 'pane.moved' }, { type: 'pane.closed' }];
    const socket = openApi('events.subscribe', { subscriptions }, (message) => {
      if (message.type === 'subscription_started') {
        socket.setTimeout(0);
        void refresh();
      } else if (message.data?.pane_id === target || message.data?.previous_pane_id === target) {
        void refresh();
      }
    }, (error) => {
      if (subscription !== socket) return;
      subscription = undefined;
      if (moved) void connect();
      else reconnect(error || new Error('TUI Agent 事件连接已关闭'));
    });
    subscription = socket;
    socket.setTimeout(SETUP_TIMEOUT_MS, () => socket.destroy(new Error('TUI Agent 订阅超时')));
  }

  void connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    const socket = subscription;
    subscription = undefined;
    socket?.destroy();
  };
}

function startAgentServer(log) {
  const endpoint = agentSocketPath();
  if (lstatSync(endpoint, { throwIfNoEntry: false })?.isSocket()) unlinkSync(endpoint);
  const sources = new Map();

  function subscribeClient(socket, terminalId, paneId) {
    let source = sources.get(terminalId);
    if (!source) {
      source = { clients: new Set(), line: '' };
      sources.set(terminalId, source);
      source.stop = watchTerminalAgent(terminalId, paneId, (state) => {
        const line = JSON.stringify({ result: { agent_state: state } }) + '\n';
        if (source.line === line) return;
        source.line = line;
        for (const client of source.clients) {
          if (client.writableNeedDrain) client.destroy();
          else client.write(line);
        }
      }, log);
    }
    source.clients.add(socket);
    if (source.line) socket.write(source.line);
    socket.on('close', () => {
      source.clients.delete(socket);
      if (source.clients.size) return;
      source.stop();
      sources.delete(terminalId);
    });
  }

  const server = createServer((socket) => {
    socket.on('error', (error) => log(`Agent 状态连接：${error.message}`));
    socket.setTimeout(SETUP_TIMEOUT_MS, () => socket.destroy(new Error('Agent 状态请求超时')));
    socket.setEncoding('utf8');
    let pending = '';
    function readRequest(chunk) {
      pending += chunk;
      if (pending.length > REQUEST_LIMIT) {
        socket.destroy(new Error('Agent 状态请求过长'));
        return;
      }
      const end = pending.indexOf('\n');
      if (end === -1) return;
      try {
        const { method, params } = JSON.parse(pending.slice(0, end));
        const terminalId = params?.terminal_id;
        const paneId = params?.pane_id;
        if (method !== 'agent.subscribe' || typeof terminalId !== 'string' || !TERMINAL_ID.test(terminalId) || typeof paneId !== 'string') {
          throw new Error('Agent 状态请求无效');
        }
        socket.off('data', readRequest);
        socket.setTimeout(0);
        subscribeClient(socket, terminalId, paneId);
      } catch (error) {
        socket.destroy(error);
      }
    }
    socket.on('data', readRequest);
  });
  server.on('error', (error) => log(`Agent 状态服务：${error.message}`));
  server.listen(endpoint, () => chmodSync(endpoint, 0o600));
  return server;
}

function followAgent(terminalId, paneId, update) {
  let socket;
  let retry;
  let stopped = false;
  function connect() {
    socket = openApi('agent.subscribe', { terminal_id: terminalId, pane_id: paneId }, (message) => {
      socket.setTimeout(0);
      update(message.agent_state);
    }, (error) => {
      if (stopped) return;
      update(null, error || new Error('Agent 状态连接已关闭'));
      retry = setTimeout(connect, RETRY_MS);
    }, agentSocketPath());
    socket.setTimeout(SETUP_TIMEOUT_MS, () => socket.destroy(new Error('Agent 状态订阅超时')));
  }
  connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    socket.destroy();
  };
}

module.exports = { followAgent, startAgentServer };
