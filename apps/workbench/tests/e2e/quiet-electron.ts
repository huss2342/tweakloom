import { _electron, type ElectronApplication, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fixtureTempDirectory } from '../fixture-temp.cjs';
import path from 'node:path';

const gracefulCloseMs = 15_000;
const runFile = promisify(execFile);

async function closeOnWindows(app: ElectronApplication, close: () => Promise<void>) {
  const deadline = new AbortController();
  try {
    const closed = await Promise.race([
      close().then(() => true),
      delay(gracefulCloseMs, false, { signal: deadline.signal }),
    ]);
    if (closed) return;

    // Playwright launches Electron through cmd.exe on Windows. Ending only that
    // process leaves Electron and its inherited pipes open during worker teardown.
    const child = app.process();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
      try {
        await runFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 });
      } catch (error) {
        if (child.exitCode === null && child.signalCode === null) {
          throw new Error('Electron fixture timed out and could not be stopped', { cause: error });
        }
      }
    }
    throw new Error(`Electron fixture did not close within ${gracefulCloseMs / 1_000} seconds`);
  } finally {
    deadline.abort();
  }
}

// Keep real Electron/preload/renderer behavior and sandboxing. Suppress native
// visibility and audio before loading the app so unattended tests cannot take
// the user's focus, even for a window created after startup.
export const electron = {
  async launch(options: Parameters<typeof _electron.launch>[0] = {}) {
    const [main, ...args] = options.args ?? [];
    if (!main || main.startsWith('-')) throw new Error('Quiet Electron requires an app entry point');
    const root = await mkdtemp(path.join(fixtureTempDirectory(), 'workbench-quiet-electron-'));
    const entry = path.join(root, 'entry.cjs');
    const original = path.resolve(options.cwd ?? process.cwd(), main);
    try {
      await writeFile(entry, `
        const { app, BrowserWindow } = require('electron');
        app.disableHardwareAcceleration();
        app.commandLine.appendSwitch('mute-audio');
        app.on('web-contents-created', (_event, contents) => {
          contents.setAudioMuted(true);
          contents.setBackgroundThrottling(false);
        });
        const calls = globalThis.__tweakloomQuietWindowCalls = [];
        for (const method of ['show', 'showInactive', 'focus', 'moveTop', 'restore'])
          BrowserWindow.prototype[method] = function() {
            calls.push({ windowId: this.id, method });
          };
        const hide = BrowserWindow.prototype.hide;
        BrowserWindow.prototype.hide = function(...args) {
          calls.push({ windowId: this.id, method: 'hide' });
          return hide.apply(this, args);
        };
        process.argv[1] = ${JSON.stringify(original)};
        require(${JSON.stringify(original)});
      `);
      const app = await _electron.launch({ ...options, chromiumSandbox: true,
        args: [entry, '--mute-audio', ...args] });
      const close = app.close.bind(app);
      app.close = async () => {
        try {
          if (process.platform === 'win32') await closeOnWindows(app, close);
          else await close();
        }
        finally { await rm(root, { recursive: true, force: true, maxRetries: 4 }); }
      };
      return app;
    } catch (error) {
      await rm(root, { recursive: true, force: true, maxRetries: 4 });
      throw error;
    }
  },
};

// Electron can capture a hidden window without waiting for the visible-window
// compositor used by CDP screenshots. stayHidden prevents native activation.
export async function captureHiddenPage(app: ElectronApplication, page: Page, filename: string) {
  const window = await app.browserWindow(page);
  try {
    const png = await window.evaluate(async window => {
      const image = await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
      if (image.isEmpty()) throw new Error('Hidden Electron screenshot is empty');
      return image.toPNG().toString('base64');
    });
    await writeFile(filename, Buffer.from(png, 'base64'));
  } finally { await window.dispose(); }
}
