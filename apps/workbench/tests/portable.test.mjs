import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { fixtureTempDirectory } from './fixture-temp.cjs';
import path from 'node:path';
import { ROOT } from '../scripts/local-output.mjs';

for (const outer of [false, true]) {
  test(`${outer ? 'Outer' : 'Standalone'} entry creates a fresh workspace and launches its relocated runtime with an empty PATH`,
    { skip: process.platform !== 'win32' }, async (t) => {
    await verifyLauncher(t, outer);
  });
}

async function verifyLauncher(t, outer) {
  const run = promisify(execFile);
  const compiler = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const copied = await mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom fixture # '));
  t.after(() => rm(copied, { recursive: true, force: true, maxRetries: 5 }));
  let location = path.join(copied, 'arbitrary checkout # name');
  const workspaceLayout = outer ? 'Tweakloom' : '';
  const runtimeLayout = path.join(workspaceLayout, 'app');
  const pagesLayout = path.join(workspaceLayout, '.workbench');
  const filename = 'Tweakloom Workbench.exe';
  const runtime = path.join(location, runtimeLayout, filename);
  await mkdir(path.dirname(runtime), { recursive: true });
  await assert.rejects(stat(path.join(location, pagesLayout)), { code: 'ENOENT' });
  const source = path.join(copied, 'Fixture.cs');
  await writeFile(source, `using System; using System.IO;
class Fixture { static void Main(string[] args) {
File.WriteAllLines(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"result.txt"),
new string[] { Environment.CurrentDirectory, string.Join("|",args) }); }}
`);
  const options = { windowsHide: true, timeout: 15000 };
  // A cold .NET compiler on a hosted runner can take longer than the launcher itself.
  const compileOptions = { ...options, timeout: 60000 };
  await run(compiler, ['/nologo', '/target:winexe', `/out:${runtime}`, source], compileOptions);
  // Both layouts exist. Each binary must use its compiled location.
  const decoy = outer ? path.join(location, 'workbench') : path.join(location, 'Tweakloom');
  await mkdir(path.join(decoy, 'app'), { recursive: true });
  await mkdir(path.join(decoy, '.workbench'));
  await copyFile(runtime, path.join(decoy, 'app', filename));
  const launcher = path.join(location, 'Tweakloom.exe');
  await run(compiler, ['/nologo', '/target:winexe', '/reference:System.Windows.Forms.dll',
    ...(outer ? ['/define:OUTER_LAUNCHER'] : []),
    `/out:${launcher}`, path.join(ROOT, 'apps/workbench/scripts/Launcher.cs')], compileOptions);
  for (const args of [[], ['--view=downloads']]) {
    if (args.length) {
      const moved = path.join(copied, 'moved ordinary app # location');
      await rename(location, moved);
      location = moved;
    }
    const entry = path.join(location, 'Tweakloom.exe');
    const workspace = path.join(location, pagesLayout);
    const expectedArgs = [`--workbench=${workspace}`, ...args].join('|');
    await run(entry, args, { ...options, cwd: copied, env: { ...process.env, PATH: '' } });
    assert.ok((await stat(workspace)).isDirectory());
    let lines;
    const deadline = Date.now() + 10000;
    do {
      try { lines = (await readFile(path.join(location, runtimeLayout, 'result.txt'), 'utf8')).trim().split(/\r?\n/); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (lines?.[1] !== expectedArgs) await new Promise(resolve => setTimeout(resolve, 25));
    } while (lines?.[1] !== expectedArgs && Date.now() < deadline);
    assert.deepEqual(lines, [workspace, expectedArgs]);
  }
}
