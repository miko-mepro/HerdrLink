'use strict';

const { execFileSync } = require('node:child_process');

const { parseLs, liveTerminals } = require('./hc');

class HcMissingError extends Error {}

function hcBinary() {
  return process.env.HC_BIN_PATH || 'hc';
}

// Lists the terminals through `hc ls --json`. Throws HcMissingError when hc is not installed.
function listTerminals() {
  let stdout;
  try {
    stdout = execFileSync(hcBinary(), ['ls', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new HcMissingError(`hc not found on PATH (looked for "${hcBinary()}"). Install herdr-core, then reopen.`);
    }
    const detail = (error.stderr || error.message || '').toString().trim();
    throw new Error(`hc ls failed: ${detail}`);
  }
  return parseLs(stdout);
}

// 通过 Core 的 RPC 读取 App 写入的持久布局。
function readLayoutDocument() {
  const request = { jsonrpc: '2.0', id: 1, method: 'doc.get', params: { name: 'herdr-app' } };
  const stdout = execFileSync(hcBinary(), ['connect'], {
    input: JSON.stringify(request) + '\n',
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 8_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  const reply = JSON.parse(stdout);
  if (reply?.id !== request.id || !reply.result || !Object.hasOwn(reply.result, 'value')) {
    throw new Error(`无法读取 Core 保存的 App 布局：${reply?.error?.message || '无效的 doc.get 响应'}`);
  }
  return reply.result.value;
}

module.exports = { HcMissingError, hcBinary, listTerminals, liveTerminals, readLayoutDocument };
