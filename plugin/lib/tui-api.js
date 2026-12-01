'use strict';

const { createConnection } = require('node:net');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { createInterface } = require('node:readline');

const TERMINAL_ID = /^term_[a-zA-Z0-9_-]+$/;

function socketPath() {
  return process.env.HERDR_SOCKET_PATH || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'herdr', 'herdr.sock');
}

function openApi(method, params, onMessage, onClose, endpoint = socketPath()) {
  const socket = createConnection(endpoint);
  const lines = createInterface({ input: socket });
  let error;
  const closeWithError = (cause) => {
    error = cause;
    socket.destroy();
  };
  socket.once('connect', () => socket.write(JSON.stringify({ id: 'bridge', method, params }) + '\n'));
  socket.once('error', closeWithError);
  lines.once('error', closeWithError);
  socket.once('close', () => onClose(error));
  lines.on('line', (line) => {
    try {
      const message = JSON.parse(line);
      if (message.error) throw Object.assign(new Error(message.error.message), { code: message.error.code });
      onMessage(message.result || message);
    } catch (cause) {
      closeWithError(cause);
    }
  });
  return socket;
}

function request(method, params = {}) {
  return new Promise((resolve, reject) => {
    const socket = openApi(method, params, (result) => {
      resolve(result);
      socket.destroy();
    }, (error) => reject(error || new Error(`${method} 的连接已关闭`)));
    socket.setTimeout(4000, () => socket.destroy(new Error(`${method} 超时`)));
  });
}

async function getTerminalPane(terminalId, paneId) {
  if (paneId) {
    try {
      const { pane } = await request('pane.get', { pane_id: paneId });
      if (pane.terminal_id === terminalId) return pane;
    } catch (error) {
      if (error.code !== 'pane_not_found') throw error;
    }
  }
  const { snapshot } = await request('session.snapshot');
  return snapshot.panes.find((pane) => pane.terminal_id === terminalId);
}

module.exports = { getTerminalPane, openApi, request, socketPath, TERMINAL_ID };
