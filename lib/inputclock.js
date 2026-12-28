'use strict';
// Promethee's keyboard/mouse clock (Windows, 1.3.38+): its native addon win-vdesktop exposes
// startInputClock / inputIdleSeconds / stopInputClock, built on Raw Input for the keyboard and mouse
// only, so a gamepad left plugged in does not reset it (it does reset the Windows idle counter).
// Promethee uses it to decide whether a session had real activity; we read the same clock for the
// live "counts for the board" check. The addon is a Node-API module (stable across Electron
// versions). We load a copy kept in our own folder, so Promethee's install files are never held open
// and its updates can replace them. Any failure just means "no keyboard/mouse clock".
const fs = require('fs');
const path = require('path');

function loadInputClock(paths, ownDir) {
  if (process.platform !== 'win32' || !paths || !paths.asarPath) return null;
  try {
    const src = paths.asarPath + '.unpacked/node_modules/win-vdesktop/build/Release/win_vdesktop.node';
    if (!fs.existsSync(src)) return null;
    const dir = path.join(ownDir, 'native');
    fs.mkdirSync(dir, { recursive: true });
    const dst = path.join(dir, `win_vdesktop-${String(paths.appVersion || 'x').replace(/[^\w.-]/g, '')}.node`);
    if (!fs.existsSync(dst) || fs.statSync(dst).size !== fs.statSync(src).size) fs.copyFileSync(src, dst);
    const addon = require(dst);
    if (typeof addon.startInputClock !== 'function' || typeof addon.inputIdleSeconds !== 'function' || typeof addon.stopInputClock !== 'function') return null;
    return {
      start: () => addon.startInputClock(),
      idleSeconds: () => addon.inputIdleSeconds(),   // -1 until the first input is seen
      stop: () => addon.stopInputClock(),
    };
  } catch { return null; }
}

module.exports = { loadInputClock };
