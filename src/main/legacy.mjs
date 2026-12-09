import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { courseUrl, hasScore, readJson } from './core.mjs';

export function seedLegacyEncryption(previous, profile) {
  const destination = join(profile, 'Local State');
  if (existsSync(destination)) return;
  mkdirSync(profile, { recursive: true });
  copyFileSync(join(previous, 'Local State'), destination);
}

export function legacyAccount(previous) {
  const settings = readJson(join(previous, 'settings.json'));
  const database = readJson(join(previous, 'db', 'welearn.db'));
  const progress = join(previous, 'workspace', 'progress');
  const accounts = [];
  for (const row of database.accounts) {
    const plan = settings.taskPlans?.[row.id];
    if (!plan?.courseUrl || row.deleted_at || !row.enabled || !/^acc_[a-z0-9_-]+$/i.test(row.id)) continue;
    const account = { id: row.id, alias: row.alias || '已恢复的课程账号', course: courseUrl(plan.courseUrl), policy: 'persist' };
    const records = {};
    for (const entry of readdirSync(progress)) {
      if (!entry.startsWith(`serial-${row.id}-`) || !entry.endsWith('-submit-serial.json')) continue;
      const items = readJson(join(progress, entry));
      for (const [key, observation] of Object.entries(items.items ?? {})) {
        if (observation.mode !== 'submit') continue;
        const id = `u${key}`;
        const score = hasScore(observation) && ['scored', 'catalog-completed'].includes(observation.status)
          ? observation.score : undefined;
        const at = Date.parse(observation.updatedAt) || 0;
        if (records[id]?.status === 'complete' && score === undefined) continue;
        if ((records[id]?.at ?? 0) > at) continue;
        records[id] = { status: score === undefined ? 'review' : 'complete', attempted: true,
          score, at, siteId: observation.sco };
      }
      const current = items.current;
      if (current && typeof current === 'object') {
        const id = current.exerciseId ?? current.key;
        if (typeof id === 'string') {
          const key = id.startsWith('u') ? id : `u${id}`;
          records[key] ??= { status: 'review', attempted: true, at: Date.parse(items.updatedAt) || 0, siteId: current.sco };
        }
      }
    }
    const runs = new Map(database.runs.filter(run => run.account_id === row.id && run.mode === 'submit').map(run => [run.id, run]));
    for (const task of database.tasks) {
      if (!runs.has(task.run_id) || !task.exercise_id || records[task.exercise_id]?.status === 'complete') continue;
      if (task.state === 'scored' && hasScore(task) && task.total === 100) {
        records[task.exercise_id] = { status: 'complete', attempted: true, score: task.score, at: Date.parse(task.updated_at) || 0 };
      } else if (['submitted_unverified', 'score_unverified'].includes(task.state)) {
        records[task.exercise_id] ??= { status: 'review', attempted: true, at: Date.parse(task.updated_at) || 0 };
      }
    }

    const file = join(previous, 'sessions', 'persist', `${basename(row.id)}.json.enc`);
    const encrypted = existsSync(file) ? readFileSync(file) : undefined;
    accounts.push({ account, records, encrypted, plan });
  }
  return accounts;
}
