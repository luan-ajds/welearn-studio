import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { normalize } from '../shared/selection.mjs';
export { filterExercises, normalize, selectedExercises } from '../shared/selection.mjs';

export const SUBMISSION_LIMIT = 100;
export const MAX_SCORE = 100;
export const OFFICIAL_ORIGIN = 'https://welearn.sflep.com';
export const defaultCourse = `${OFFICIAL_ORIGIN}/`;
const siteActivityTypes = readJson(new URL('../../resources/verified-activity-types.json', import.meta.url));

export function siteActivityType({ unit, part, title }) {
  return siteActivityTypes[`${unit}|${part}|${title}`];
}

export function courseUrl(value) {
  const url = new URL(value);
  if (url.origin !== OFFICIAL_ORIGIN || url.username || url.password || url.hash ||
      !/^\/student\/course_info\.aspx$/i.test(url.pathname) ||
      !/^\d+$/.test(url.searchParams.get('cid') ?? '')) {
    throw Error('请输入 WE Learn 已加入课程的目录链接（student/course_info.aspx）。');
  }
  const clean = new URL('/student/course_info.aspx', OFFICIAL_ORIGIN);
  clean.searchParams.set('cid', url.searchParams.get('cid'));
  const classId = url.searchParams.get('classid');
  if (classId) clean.searchParams.set('classid', classId);
  return clean.href;
}

export function normalizePart(value) {
  return normalize(value).replace(/^part\s+\d+\s*[.：:\-]?\s*/, '').replace(/\s/g, '');
}

export function normalizeTitle(value) {
  return normalize(value).replace(/\s*[.：:]\s*/g, '. ');
}

export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function scopeKey(account) {
  return JSON.stringify([account.id, account.course]);
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}

export function atomicWrite(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const staging = `${path}.${randomUUID()}.tmp`;
  const pauses = process.platform === 'win32' ? [0, 10, 25, 50, 100, 200, 400] : [0];
  const sleeper = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  let replaced = false;
  try {
    writeFileSync(staging, value, { flush: true, mode: 0o600 });
    for (const [attempt, pause] of pauses.entries()) {
      if (pause) Atomics.wait(sleeper, 0, 0, pause);
      try {
        renameSync(staging, path);
        replaced = true;
        return;
      } catch (error) {
        if (attempt === pauses.length - 1 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      }
    }
  } finally {
    if (!replaced) {
      try { unlinkSync(staging); } catch { /* Keep the original write error. */ }
    }
  }
}

export class Store {
  constructor(directory) {
    this.path = join(directory, 'studio.json');
    this.data = existsSync(this.path) ? readJson(this.path) : { accounts: {}, courses: {}, runs: [] };
  }

  update(change) {
    const next = structuredClone(this.data);
    const result = change(next);
    atomicWrite(this.path, JSON.stringify(next, null, 2));
    this.data = next;
    return result;
  }

  course(account) {
    return this.data.courses[scopeKey(account)] ?? emptyCourse();
  }

  updateCourse(account, change) {
    return this.update(data => change(data.courses[scopeKey(account)] ??= emptyCourse()));
  }
}

function emptyCourse() {
  return { records: {}, firstScan: false, autoScan: true, permit: false, submittedAt: 0,
    plan: { mode: 'preview', scope: 'all', ids: [], showBrowser: true } };
}

export function recordFor(course, exercise, siteId) {
  const direct = course.records[exercise.id];
  if (!siteId) return direct;
  const records = Object.values(course.records).filter(record => record.siteId === siteId);
  if (direct) records.unshift(direct);
  return records.find(record => record.status === 'complete') ??
    records.find(record => record.attempted) ?? direct ?? records[0];
}

export function writeRecord(store, account, exercise, observation) {
  return store.updateCourse(account, course => {
    const old = recordFor(course, exercise, observation.siteId);
    if (old?.status === 'complete' && observation.status !== 'complete') return old;
    if (observation.at < (old?.at ?? 0)) return old;
    // An open-looking directory can only clear a checkpoint known to be from before the click.
    if (old?.attempted && observation.status === 'open') {
      if (old.clicked !== false) return old;
      const record = { status: 'open', siteId: observation.siteId ?? old?.siteId ?? exercise.sco, at: observation.at };
      course.records[exercise.id] = record;
      return record;
    }
    const record = { ...old, ...observation, siteId: observation.siteId ?? old?.siteId ?? exercise.sco };
    if (observation.status === 'open') delete record.attempted;
    course.records[exercise.id] = record;
    return record;
  });
}

export function matchExercise(exercise, directory) {
  const matches = directory.filter(row => row.unit === exercise.unit &&
    normalizePart(row.part) === normalizePart(exercise.part) &&
    (!exercise.section || normalize(row.section) === normalize(exercise.section)) &&
    normalizeTitle(row.title) === normalizeTitle(exercise.title));
  if (exercise.siteId) {
    const exact = matches.filter(row => row.siteId === exercise.siteId);
    return exact.length === 1 ? exact[0] : undefined;
  }
  if (matches.length === 1) return matches[0];
  const exact = matches.filter(row => (exercise.route && row.route === exercise.route) ||
    (exercise.sco && row.siteId === exercise.sco));
  return exact.length === 1 ? exact[0] : undefined;
}

export function directoryCatalog(exercises, directory) {
  const candidates = new Map();
  for (const exercise of exercises) {
    const row = matchExercise(exercise, directory);
    if (row) candidates.set(row, candidates.has(row) ? null : exercise.id);
  }
  return directory.map(row => ({
    id: candidates.get(row) ?? `site|${row.siteId}`, siteId: row.siteId, unit: row.unit,
    part: row.part, title: row.title, section: row.section
  }));
}

export function catalogExercises(exercises, catalog) {
  if (!catalog) return exercises;
  const byId = new Map(exercises.map(exercise => [exercise.id, exercise]));
  return catalog.map(entry => {
    const exercise = byId.get(entry.id);
    return { items: [], supported: false, verified: false, ...exercise, ...entry,
      section: entry.section ?? exercise?.section, siteType: siteActivityType(entry) };
  });
}

export function hasScore(row) {
  return Number.isFinite(row?.score) && row.score >= 0 && row.score <= MAX_SCORE;
}

export function hasVerifiedCompletion(record) {
  return record?.status === 'complete' && Boolean(record.siteId) && (hasScore(record) || record.unscored === true);
}
