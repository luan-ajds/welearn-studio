import { join } from 'node:path';
import { atomicWrite, hasVerifiedCompletion, readJson } from './core.mjs';

export const backgroundFile = profile => join(profile, 'background-worker.json');

/** 运行台操作文件：后台进程在运行与暂停期间都会读取，用于停止/取消指定账号或全部账号。 */
export const opsFile = profile => join(profile, '..', 'dual-formal-ops.json');

/**
 * 每个请求只消费一次；`since` 之前写入的旧请求会被忽略，避免重启后台进程后误触发。
 * 返回 (alias) => 'stop' | 'cancel' | null。
 */
export function createOpsReader(profile, since = Date.now()) {
  const file = opsFile(profile);
  const handled = new Map();
  return alias => {
    try {
      const entry = readJson(file)?.[alias];
      if (!entry || !['stop', 'cancel'].includes(entry.action)) return null;
      if ((entry.at ?? 0) < since) return null;
      if (handled.get(alias) === entry.at) return null;
      handled.set(alias, entry.at);
      return entry.action;
    } catch {
      return null;
    }
  };
}

export function requestOps(profile, target, action) {
  if (!['stop', 'cancel'].includes(action)) throw Error('未知的任务操作。');
  let report;
  try {
    report = readJson(join(profile, '..', 'dual-formal-report.json'));
  } catch {
    throw Error('后台任务报告不可用，无法发送操作。');
  }
  const aliases = Object.keys(report.accounts ?? {});
  if (!aliases.length) throw Error('后台任务没有可操作的账号。');
  const targets = target === 'all' ? aliases : [String(target)];
  if (targets.some(alias => !aliases.includes(alias))) throw Error('目标账号不在后台任务中。');
  const file = opsFile(profile);
  let current = {};
  try {
    current = readJson(file);
  } catch {}
  const at = Date.now();
  for (const alias of targets) current[alias] = { action, at };
  atomicWrite(file, JSON.stringify(current, null, 2));
  return { target, action, accounts: targets, at };
}

export function backgroundIsRunning(profile) {
  try {
    const { pid } = readJson(backgroundFile(profile));
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

const phases = {
  scanning: '正在检测目录', running: '串行运行中', verifying: '正在核验',
  paused: '已暂停待核验', finished: '已完成', blocked: '已中止', cancelled: '已取消'
};
const materials = /^(New Words and Expressions|Listening Skill|Note[- ]Taking Skill)$/i;

export function backgroundOverview(profile, store, accounts) {
  try {
    const report = readJson(join(profile, '..', 'dual-formal-report.json'));
    return accounts.flatMap(account => {
      const row = report.accounts?.[account.alias];
      if (!row) return [];
      const course = store.course(account);
      const byId = new Map(course.catalog?.map(entry => [entry.id, entry]));
      const tally = { done: 0, fullScore: 0, otherScored: 0, studied: 0, unscored: 0 };
      for (const id of row.initialQueue ?? []) {
        const record = course.records[id];
        if (!hasVerifiedCompletion(record)) continue;
        tally.done++;
        if (record.score === 100) tally.fullScore++;
        else if (Number.isFinite(record.score)) tally.otherScored++;
        else if (materials.test(byId.get(id)?.title ?? '')) tally.studied++;
        else tally.unscored++;
      }
      return [{ id: account.id, alias: account.alias, phase: row.phase, state: phases[row.phase] ?? row.phase,
        total: row.initialQueue?.length, ...tally, current: row.latest?.current,
        note: row.pause?.note ?? row.error, excluded: row.excluded?.length }];
    });
  } catch {
    return [];
  }
}
