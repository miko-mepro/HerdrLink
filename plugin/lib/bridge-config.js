'use strict';

const { readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { PLUGIN_ID } = require('./herdr');

const DEFAULT_DIRECTIONS = { appToTui: true, tuiToApp: true };

function readDirections() {
  const directory = process.env.HERDR_PLUGIN_CONFIG_DIR
    || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'herdr', 'plugins', 'config', PLUGIN_ID);
  const file = join(directory, 'sync.json');
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { ...DEFAULT_DIRECTIONS };
    throw error;
  }
  const config = JSON.parse(text);
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`${file} 必须是 JSON 对象`);
  }
  for (const [direction, enabled] of Object.entries(config)) {
    if (!Object.hasOwn(DEFAULT_DIRECTIONS, direction) || typeof enabled !== 'boolean') {
      throw new Error(`${file} 中的 ${direction} 无效，appToTui 和 tuiToApp 接受布尔值`);
    }
  }
  return { ...DEFAULT_DIRECTIONS, ...config };
}

function stateDir() {
  return process.env.HERDR_PLUGIN_STATE_DIR
    || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'herdr', 'plugins', PLUGIN_ID);
}

module.exports = { readDirections, stateDir };
