import { app, safeStorage } from 'electron';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Studio } from '../src/main/service.mjs';
import { atomicWrite, digest, hasScore, hasVerifiedCompletion } from '../src/main/core.mjs';
import { backgroundFile, createOpsReader } from '../src/main/background.mjs';
import { canSelectExercise, exerciseHint, exerciseType } from '../src/shared/selection.mjs';

const profile = resolve(process.env.WELEARN_STUDIO_DATA_DIR || fileURLToPath(new URL('../.runtime/data', import.meta.url)));
const runtime = dirname(profile);
const marker = backgroundFile(profile);
const reportFile = join(runtime, 'dual-formal-report.json');
const controlFile = join(runtime, 'dual-formal-control.json');
const aliases = process.argv.slice(2).filter(arg => arg.startsWith('--account=')).map(arg => arg.slice(10).trim());
if (aliases.length !== 2 || aliases.some(alias => !alias) || new Set(aliases).size !== 2) {
  throw Error('请用两个 --account=账号别名 参数指定不同的账号。');
}
const resume = process.argv.includes('--resume-existing');
const prior = resume ? JSON.parse(readFileSync(reportFile, 'utf8')) : undefined;
if (prior && (Object.keys(prior.accounts ?? {}).length !== 2 || aliases.some(alias => !Object.hasOwn(prior.accounts, alias)))) {
  throw Error('恢复账号与上一轮任务范围不一致。');
}
const report = prior ?? { mode: 'submit', startedAt: Date.now(), phase: 'starting', accounts: Object.create(null) };
const startedAt = Date.now();
const pendingOps = createOpsReader(profile, startedAt);
let studio;
let accounts = [];

app.setPath('userData', profile);
if (!app.requestSingleInstanceLock()) {
  atomicWrite(join(runtime, 'dual-formal-launch-error.json'), JSON.stringify({
    time: Date.now(), message: '工作台仍打开，未启动正式任务'
  }));
  app.exit(1);
} else {
  atomicWrite(marker, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  app.whenReady().then(main);
}

function save() {
  report.updatedAt = Date.now();
  atomicWrite(reportFile, JSON.stringify(report, null, 2));
}

function summarize(run) {
  if (!run) return undefined;
  const states = {};
  for (const item of run.items) states[item.state] = (states[item.state] ?? 0) + 1;
  const current = run.items.find(item => ['preparing', 'playing', 'studying', 'filling', 'submitting'].includes(item.state));
  return { id: run.id, state: run.state, start: run.start, end: run.end, note: run.note, states,
    current, skipped: run.items.filter(item => item.state === 'skipped'),
    errors: run.items.filter(item => item.state === 'review' || (item.state === 'scored' && item.score !== 100)) };
}

function update() {
  for (const account of accounts) {
    const output = report.accounts[account.alias];
    const course = studio.store.course(account);
    const runs = studio.store.data.runs.filter(run => run.start >= report.startedAt &&
      run.account === account.id && run.course === account.course);
    output.latest = summarize(runs[0]);
    const finished = new Map();
    for (const run of [...runs].reverse()) {
      for (const item of run.items) {
        if (['scored', 'unscored', 'studied'].includes(item.state)) finished.set(item.id, item);
      }
    }
    output.results = [...finished.values()];
    output.remaining = output.initialQueue?.filter(id => course.records[id]?.status !== 'complete').length;
  }
  save();
}

function classify(account, restrictTo) {
  const course = studio.store.course(account);
  const queue = [];
  const excluded = [];
  for (const exercise of studio.exercisesFor(account)) {
    if (restrictTo && !restrictTo.has(exercise.id)) continue;
    const record = course.records[exercise.id];
    let reason;
    if (exerciseType(exercise) === 'recording') {
      reason = exerciseHint(exercise);
    } else if (hasVerifiedCompletion(record)) {
      reason = hasScore(record) ? '站点已有成绩' : '站点已确认完成，不计分';
    } else if (!canSelectExercise(exercise) || (!exercise.material && !exercise.verified)) {
      reason = exerciseHint(exercise) || '缺少安全执行条件';
    } else if (record?.status === 'submitted' || record?.attempted) {
      reason = '已提交或已有提交检查点，待站点核验';
    } else if (record?.status !== 'open') {
      reason = '站点尚未确认可提交';
    }
    if (reason) {
      excluded.push({ id: exercise.id, title: exercise.title, unit: exercise.unit, part: exercise.part,
        section: exercise.section, reason, status: record?.status, score: record?.score });
    } else {
      queue.push(exercise.id);
    }
  }
  return { queue, excluded };
}

function checkCommand(account, pauseId) {
  if (!existsSync(controlFile)) return;
  try {
    const command = JSON.parse(readFileSync(controlFile, 'utf8'))[account.alias];
    if (command?.acknowledge === pauseId && ['resume', 'stop'].includes(command.action) &&
        typeof command.reason === 'string' && command.reason.trim()) return command;
  } catch {}
}

async function waitForResolution(account, pauseId) {
  for (;;) {
    const command = checkCommand(account, pauseId);
    if (command) return command;
    if (pendingOps(account.alias) === 'cancel') {
      return { action: 'cancel', reason: '已按运行台要求取消该账号队列。' };
    }
    await delay(2000);
  }
}

async function drive(account, initial, original, targets = initial) {
  const output = report.accounts[account.alias];
  const scope = new Set(targets);
  let queue = initial;
  try {
    while (queue.length) {
      studio.savePlan(account.id, { autoScan: original.autoScan, permit: true,
        plan: { mode: 'submit', scope: 'selected', ids: queue, showBrowser: false } });
      output.phase = 'running';
      update();
      let requested = null;
      const watcher = setInterval(() => {
        if (requested) return;
        const action = pendingOps(account.alias);
        if (action) {
          requested = action;
          studio.stop(account.id);
        }
      }, 1500);
      let run;
      try {
        run = await studio.run(account.id, studio.confirmation(account), { pauseOnFailure: true });
      } catch (error) {
        run = { id: `launch-${Date.now()}`, state: 'failed', note: String(error.message).split('\n')[0], items: [] };
      } finally {
        clearInterval(watcher);
      }
      if (requested) {
        const cancelled = requested === 'cancel';
        output.phase = cancelled ? 'cancelled' : 'paused';
        if (cancelled) output.cancelled = true;
        output.pause = {
          id: run.id, when: Date.now(),
          note: cancelled ? '已按运行台要求取消该账号队列。' : '已按运行台要求停止该账号队列。',
          issue: (run.items ?? []).find(item => ['review', 'stopped', 'submitting', 'filling', 'preparing'].includes(item.state)) ??
            { id: run.id, state: run.state, note: run.note }
        };
        output.incidents.push(output.pause);
        update();
        return;
      }
      if (run.state === 'done') break;
      const issue = run.items.find(item => item.state === 'review' || (item.state === 'scored' && item.score !== 100));
      output.phase = 'paused';
      output.pause = { id: run.id, when: Date.now(), note: run.note, issue };
      output.incidents.push(output.pause);
      update();
      let command = await waitForResolution(account, run.id);
      output.pause.resolution = command.reason;
      if (command.action === 'cancel') {
        output.phase = 'cancelled';
        output.cancelled = true;
        update();
        return;
      }
      if (command.action === 'stop') {
        output.phase = 'blocked';
        return;
      }
      output.phase = 'verifying';
      update();
      await studio.scan(account.id);
      const next = classify(account, scope);
      const uncertain = issue && next.excluded.find(entry => entry.id === issue.id &&
        entry.reason === '已提交或已有提交检查点，待站点核验');
      if (uncertain) {
        const id = `verification-${Date.now()}`;
        output.phase = 'paused';
        output.pause = { id, when: Date.now(), note: '站点仍未确认首次提交结果', issue: uncertain };
        output.incidents.push(output.pause);
        update();
        command = await waitForResolution(account, id);
        output.pause.resolution = command.reason;
        if (command.action === 'cancel') {
          output.phase = 'cancelled';
          output.cancelled = true;
          update();
          return;
        }
        if (command.action === 'stop') {
          output.phase = 'blocked';
          return;
        }
        await studio.scan(account.id);
        if (classify(account, scope).excluded.some(entry => entry.id === uncertain.id &&
            entry.reason === '已提交或已有提交检查点，待站点核验')) {
          output.phase = 'blocked';
          return;
        }
      }
      queue = classify(account, scope).queue;
      delete output.pause;
    }
    const course = studio.store.course(account);
    output.unresolved = targets.filter(id => !hasVerifiedCompletion(course.records[id]));
    output.phase = output.unresolved.length ? 'blocked' : 'finished';
  } catch (error) {
    output.phase = 'blocked';
    output.error = String(error.message).split('\n')[0];
  } finally {
    studio.savePlan(account.id, original);
    update();
  }
}

async function main() {
  try {
    studio = new Studio(profile, safeStorage, () => update());
    const saved = Object.values(studio.store.data.accounts);
    const matching = aliases.map(alias => saved.filter(account => account.alias === alias && !account.archived));
    if (matching.some(group => group.length !== 1)) throw Error('每个账号别名必须唯一对应一个已保存的账号。');
    const selected = matching.map(group => group[0]);
    accounts = selected;
    for (const account of accounts) {
      const state = report.accounts[account.alias] ??= { incidents: [] };
      if (resume && !Array.isArray(state.initialQueue)) throw Error('原运行报告缺少待恢复范围');
      state.phase = 'scanning';
    }
    if (resume) report.reloads = [...(report.reloads ?? []), Date.now()];
    report.phase = 'scanning';
    save();
    const scans = await Promise.allSettled(accounts.map(account => studio.scan(account.id)));
    for (const [index, result] of scans.entries()) {
      const output = report.accounts[accounts[index].alias];
      if (result.status === 'rejected') {
        output.phase = 'blocked';
        output.error = String(result.reason?.message ?? result.reason).split('\n')[0];
      } else {
        output.directory = result.value.matched;
      }
    }
    if (scans.some(result => result.status === 'rejected')) throw Error('至少一个指定账号未通过站点预检。');
    const fingerprints = accounts.map(account => digest(JSON.stringify(Object.values(studio.store.course(account).records)
      .map(record => [record.siteId, record.status, record.score]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))));
    if (new Set(fingerprints).size !== 2) throw Error('两份站点目录状态完全相同，需要核对登录会话。');
    const plans = accounts.map(account => {
      const original = studio.store.course(account);
      const state = report.accounts[account.alias];
      const savedSettings = state.originalSettings ?? (resume ?
        { plan: { mode: 'preview', scope: 'all', ids: [], showBrowser: true }, permit: false, autoScan: original.autoScan } :
        { plan: original.plan, permit: original.permit, autoScan: original.autoScan });
      state.originalSettings = savedSettings;
      // 已取消的账号保持取消状态，重启后台进程也不自动继续。
      if (state.cancelled) return { account, queue: [], original: savedSettings, targets: state.initialQueue ?? [] };
      const { queue, excluded } = classify(account, resume ? new Set(state.initialQueue) : undefined);
      if (!resume) Object.assign(state, { initialQueue: queue, excluded });
      if (resume) {
        const uncertain = excluded.find(entry => entry.reason === '已提交或已有提交检查点，待站点核验');
        if (uncertain) throw Error(`${account.alias} 的 ${uncertain.title} 有未确认的提交检查点。已保持暂停且不会重提。`);
        const pause = state.pause;
        if (pause) {
          pause.resolution = '已复核题面和现场状态，重开进程加载新版控件处理后继续。';
          const incident = state.incidents.find(item => item.id === pause.id);
          if (incident) incident.resolution = pause.resolution;
          delete state.pause;
        }
      }
      return { account, queue, original: savedSettings, targets: state.initialQueue };
    });
    report.phase = 'running';
    save();
    const active = plans.filter(({ account }) => !report.accounts[account.alias].cancelled);
    await Promise.all(active.map(({ account, queue, original, targets }) => drive(account, queue, original, targets)));
    const phases = accounts.map(account => report.accounts[account.alias].phase);
    report.phase = phases.every(phase => phase === 'finished') ? 'finished'
      : phases.every(phase => phase === 'cancelled') ? 'cancelled' : 'blocked';
  } catch (error) {
    report.phase = 'blocked';
    report.error = String(error.message).split('\n')[0];
  } finally {
    update();
    await studio?.close();
    try {
      if (JSON.parse(readFileSync(marker, 'utf8')).pid === process.pid) unlinkSync(marker);
    } catch {}
    app.exit(report.phase === 'finished' ? 0 : 1);
  }
}
