import { app, BrowserWindow, ipcMain, safeStorage, dialog } from 'electron';
import { existsSync, mkdirSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite, SUBMISSION_LIMIT } from './core.mjs';
import { legacyAccount, seedLegacyEncryption } from './legacy.mjs';
import { friendlyError } from './serial.mjs';
import { ipcError, Studio } from './service.mjs';
import { backgroundIsRunning, backgroundOverview, requestOps } from './background.mjs';

const base = fileURLToPath(new URL('../../', import.meta.url));
const profile = resolve(process.env.WELEARN_STUDIO_DATA_DIR || join(base, '.runtime', 'data'));
const renderer = new URL('../renderer/dist/index.html', import.meta.url);
const previous = join(app.getPath('appData'), 'WeLearn Studio');
const mode = process.argv.includes('--real-submit') ? 'submit' : process.argv.includes('--real-check') ? 'check' :
  process.argv.includes('--real-preview') ? 'preview' : null;
const monitoring = !mode && backgroundIsRunning(profile);
const browserProfile = monitoring ? join(profile, 'monitor-view') : profile;
const restore = !monitoring && (mode || process.argv.includes('--restore-legacy'));
mkdirSync(browserProfile, { recursive: true });
app.setPath('userData', browserProfile);
app.setName('WeLearn Studio');
app.setAppUserModelId('WeLearn.Studio');
if (restore && existsSync(join(previous, 'Local State'))) seedLegacyEncryption(previous, profile);

function logStartup(message) {
  try {
    appendFileSync(join(browserProfile, 'startup.log'), `${new Date().toISOString()} ${message}\n`);
  } catch {}
}

let window;
let studio;
let quitting = false;
let pendingFocus = false;

if (!app.requestSingleInstanceLock()) {
  logStartup('single-instance lock busy; exit (existing instance should focus or notify)');
  // Existing instance handles second-instance (focus UI or notify acceptance).
  app.quit();
} else {
  app.on('second-instance', () => {
    logStartup(`second-instance window=${Boolean(window)} mode=${mode ?? 'ui'}`);
    if (mode) {
      dialog.showMessageBox({
        type: 'info',
        title: 'WeLearn Studio',
        message: '验收/检测正在运行',
        detail: '请等待当前任务结束后再打开界面。'
      }).catch(() => {});
      return;
    }
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      try { window.moveTop(); } catch {}
      return;
    }
    pendingFocus = true;
  });
  app.on('activate', () => {
    if (mode) return;
    if (window && !window.isDestroyed()) {
      window.show();
      window.focus();
      try { window.moveTop(); } catch {}
    }
  });
  app.whenReady().then(start).catch(error => {
    const message = friendlyError(error);
    logStartup(`start failed: ${message}`);
    if (mode) report({ error: message });
    else {
      dialog.showMessageBoxSync({ type: 'error', title: 'WeLearn Studio', message: '启动失败', detail: message });
    }
    console.error(message);
    app.exit(1);
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (!studio?.jobs.size || quitting) return;
    event.preventDefault();
    quitting = true;
    studio.close().finally(() => app.quit());
  });
}

async function start() {
  logStartup(`start mode=${mode ?? (monitoring ? 'monitor' : 'ui')}`);
  studio = new Studio(profile, safeStorage, () => window?.webContents.send('studio:change'), { readOnly: monitoring });
  if (restore && existsSync(join(previous, 'settings.json'))) studio.restore(legacyAccount(previous));
  if (mode) {
    await acceptance(mode);
    app.exit();
    return;
  }

  const methods = { snapshot: id => {
    let snapshot = studio.snapshot(id);
    if (!monitoring) return snapshot;
    const background = backgroundOverview(profile, studio.store, snapshot.accounts);
    if (!id && background[0] && snapshot.account !== background[0].id) snapshot = studio.snapshot(background[0].id);
    return { ...snapshot, readOnly: true, workerActive: backgroundIsRunning(profile),
      background };
  } };
  if (!monitoring) Object.assign(methods, {
    account: form => studio.saveAccount(form), archive: id => studio.archive(id),
    'sign-in': id => studio.signIn(id), 'sign-out': id => studio.signOut(id), plan: (id, plan) => studio.savePlan(id, plan),
    scan: id => studio.scan(id), run: (id, token) => studio.run(id, token), stop: id => studio.stop(id)
  });
  else Object.assign(methods, { ops: (target, action) => requestOps(profile, target, action) });
  for (const [name, action] of Object.entries(methods)) {
    ipcMain.handle(`studio:${name}`, async (event, ...args) => {
      if (!window || event.sender !== window.webContents || event.senderFrame?.url !== renderer.href) throw Error('界面来源无效。');
      try {
        return await action(...args);
      } catch (error) {
        throw ipcError(error);
      }
    });
  }
  window = new BrowserWindow({ width: 1200, height: 850, minWidth: 790, minHeight: 600,
    title: 'WeLearn Studio', backgroundColor: '#f1f4f8', autoHideMenuBar: true,
    show: false, center: true, skipTaskbar: false,
    webPreferences: { preload: fileURLToPath(new URL('../preload/index.cjs', import.meta.url)),
      contextIsolation: true, sandbox: true, nodeIntegration: false } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  const timer = monitoring ? setInterval(() => window?.webContents.send('studio:change'), 2000) : undefined;
  window.on('closed', () => {
    clearInterval(timer);
    window = null;
  });
  const reveal = () => {
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    try { window.moveTop(); } catch {}
    if (pendingFocus) pendingFocus = false;
    logStartup('window revealed');
  };
  window.once('ready-to-show', reveal);
  await window.loadFile(fileURLToPath(renderer));
  reveal();
  logStartup('window ready');
}

function report(result) {
  atomicWrite(join(profile, 'real-verification.json'), JSON.stringify(result, null, 2));
}

async function acceptance(operation) {
  const snapshot = studio.snapshot('');
  const account = snapshot.accounts.find(item => item.signedIn);
  if (!account) throw Error('未找到有效的已保存旧会话。');
  const course = studio.store.course(account);
  const byId = new Map(studio.exercises.map(item => [item.id, item]));
  // Prefer open, verified, single-kind exercises that are not stuck on a stale checkpoint.
  const candidates = studio.exercises.filter(exercise => {
    const record = course.records[exercise.id];
    if (!exercise.verified || !exercise.supported) return false;
    if (record?.status === 'complete') return false;
    if (record?.attempted && record?.status !== 'open') return false;
    if (record && record.status !== 'open' && record.status !== 'review') return false;
    const kinds = new Set(exercise.items.map(item => item.kind));
    if (kinds.size !== 1) return false;
    if (exercise.items.some(item => /^answers will vary/i.test(item.answer[0] ?? ''))) return false;
    if (exercise.items.length > SUBMISSION_LIMIT) return false;
    return true;
  });
  const preferred = [
    'u4|Extended Listening|Exercise E',
    'u4|Extended Listening|Exercise G',
    'u5|Extended Listening|Exercise A'
  ];
  const ids = [];
  for (const id of preferred) {
    if (candidates.some(item => item.id === id)) ids.push(id);
  }
  if (ids.length < 3) {
    // Prefer non-TEDTalks choice/tof with few items when preferred set is unavailable.
    const ranked = [...candidates].sort((a, b) => {
      const ted = id => id.includes('|TEDTalks|') ? 1 : 0;
      const kindRank = ex => ex.items[0]?.kind === 'blank' ? 1 : 0;
      return ted(a.id) - ted(b.id) || kindRank(a) - kindRank(b) || a.items.length - b.items.length;
    });
    for (const exercise of ranked) {
      if (ids.length >= 3) break;
      if (!ids.includes(exercise.id)) ids.push(exercise.id);
    }
  }
  if (ids.length < 3) throw Error(`可真实提交的题目不足三道（当前可用 ${ids.length}）。`);
  const targets = ids.map(id => byId.get(id)).filter(Boolean);
  if (targets.length !== 3 || targets.some(item => !item?.verified)) {
    throw Error('三道实测练习未通过答案包与可见课件核对。');
  }

  const exactPrompts = {};
  // Fresh acceptance budget for this post-fix verification run.
  studio.store.updateCourse(account, course => { course.acceptanceUsed = 0; });
  const runPlan = mode => {
    studio.savePlan(account.id, { autoScan: course.autoScan, permit: mode === 'submit',
      plan: { mode, scope: 'selected', ids, showBrowser: true } });
  };

  let previewRun;
  let run;
  try {
    if (operation === 'submit') {
      runPlan('preview');
      previewRun = await studio.run(account.id, studio.confirmation(account), { acceptance: false, exactPrompts });
      if (previewRun.state !== 'done' || !previewRun.items.every(item => item.state === 'previewed' || item.state === 'skipped')) {
        throw Error(`真实提交前预览未通过：${previewRun.note || previewRun.items.map(item => item.state).join(',')}`);
      }
      runPlan('submit');
      run = await studio.run(account.id, studio.confirmation(account), { acceptance: true, exactPrompts });
    } else if (operation === 'preview') {
      runPlan('preview');
      run = await studio.run(account.id, studio.confirmation(account), { acceptance: false, exactPrompts });
    } else {
      const scanResult = await studio.scan(account.id);
      report({ operation, scanned: scanResult.matched, ids,
        records: Object.fromEntries(ids.map(id => [id, studio.store.course(account).records[id]])) });
      return;
    }
  } finally {
    studio.savePlan(account.id, { autoScan: course.autoScan, permit: course.permit, plan: course.plan });
  }
  const end = studio.store.course(account);
  report({ operation, ids, submittedQuestionBudgetUsed: end.acceptanceUsed ?? 0,
    preview: previewRun && { state: previewRun.state, note: previewRun.note, items: previewRun.items },
    records: Object.fromEntries(ids.map(id => [id, end.records[id]])),
    run: run && { state: run.state, note: run.note, items: run.items } });
}
