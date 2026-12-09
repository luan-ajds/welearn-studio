import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const cached = fileURLToPath(new URL('../.runtime/electron/electron.exe', import.meta.url));
const executable = existsSync(cached) ? cached : require('electron');
const child = spawn(executable, ['.', ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
child.once('error', error => { console.error(error.message); process.exitCode = 1; });
child.once('exit', code => { process.exitCode = code ?? 1; });
