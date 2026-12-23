import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, resolveBuild } from './local-output.mjs';

export async function launchWorkbench(root, args = [], start = spawn) {
  if (args.some((arg) => !/^--view=(catalog|my-games|maps|my-maps|dashboard|downloads)$/.test(arg)) || args.length > 1)
    throw new Error('Usage: Start Tweakloom.cmd [--view=catalog|my-games|maps|my-maps|dashboard|downloads]');
  const { executable } = await resolveBuild(root);
  const child = start(executable, [`--workbench=${path.join(root, '.workbench')}`, ...args], {
    cwd: root, shell: false, detached: true, stdio: 'ignore', windowsHide: false,
  });
  await new Promise((resolve, reject) => { child.once('error', reject); child.once('spawn', resolve); });
  child.unref();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  launchWorkbench(ROOT, process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
