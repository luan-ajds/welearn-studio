import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { catalogExercises, directoryCatalog, hasScore, hasVerifiedCompletion, matchExercise, MAX_SCORE, recordFor, SUBMISSION_LIMIT, writeRecord } from './core.mjs';
import { exerciseType } from '../shared/selection.mjs';

const submissionInterval = 10_000;
const completedWithoutScore = result => result?.isscored === false && ['completed', 'passed'].includes(result.completion);

export function saveObservation(store, account, exercise, row, at) {
  if (hasScore(row)) return writeRecord(store, account, exercise, { status: 'complete', score: row.score, siteId: row.siteId, at });
  if (exercise.material && row?.state === 'submitted') {
    return writeRecord(store, account, exercise, { status: 'complete', score: null, unscored: true, siteId: row.siteId, at });
  }
  if (row?.state === 'open') return writeRecord(store, account, exercise, { status: 'open', siteId: row.siteId, at });
  if (row?.state === 'submitted') {
    return writeRecord(store, account, exercise, { status: 'submitted', attempted: true, siteId: row.siteId, at });
  }
  if (!recordFor(store.course(account), exercise)) {
    return writeRecord(store, account, exercise, { status: 'review', siteId: row?.siteId, at });
  }
}

export async function scan({ store, account, exercises, site, signal, onProgress = () => {} }) {
  const at = Date.now();
  const directory = await site.directory(signal);
  const catalog = directoryCatalog(exercises, directory);
  for (const exercise of catalogExercises(exercises, catalog)) {
    signal?.throwIfAborted();
    const row = matchExercise(exercise, directory);
    saveObservation(store, account, exercise, row, at);
    // Submitted without a list score: ask the courseware whether this SCO is scored at all.
    if (exercise.route && !exercise.material && exerciseType(exercise) !== 'recording' &&
        row?.state === 'submitted' && !hasScore(row) && site.probeScore) {
      try {
        const probe = await site.probeScore(row, exercise, signal);
        if (hasScore(probe)) {
          writeRecord(store, account, exercise, { status: 'complete', score: probe.score, siteId: row.siteId, at: Date.now() });
        } else if (completedWithoutScore(probe)) {
          writeRecord(store, account, exercise, { status: 'complete', score: null, unscored: true, siteId: row.siteId, at: Date.now() });
        }
      } catch {
        // Keep directory status when the probe cannot open the courseware.
      }
    }
  }
  store.updateCourse(account, course => {
    course.firstScan = true;
    course.lastScan = at;
    course.catalog = catalog;
  });
  onProgress();
  return directory;
}

export async function runSerial({ store, account, exercises, mode, site, signal, onProgress = () => {}, acceptance = false, pauseOnFailure = false }) {
  exercises = exercises.filter(exercise => exerciseType(exercise) !== 'recording');
  if (!exercises.length) throw Error('请至少选择一项练习。');
  if (!['preview', 'submit'].includes(mode)) throw Error('运行模式无效。');
  if (mode === 'submit' && !store.course(account).permit) throw Error('请先开启该账号和课程的提交许可。');

  const runId = randomUUID();
  const start = Date.now();
  store.update(data => data.runs.unshift({ id: runId, account: account.id, course: account.course, mode,
    start, state: 'running', items: exercises.map(exercise => ({ id: exercise.id,
      title: exercise.title, unit: exercise.unit, part: exercise.part, section: exercise.section,
      state: 'queued' })) }));

  function setTask(exercise, state, details = {}) {
    store.update(data => {
      const task = data.runs.find(run => run.id === runId).items.find(item => item.id === exercise.id);
      Object.assign(task, { state, ...details });
    });
    onProgress();
  }

  function finish(state, note) {
    const run = store.update(data => {
      const entry = data.runs.find(item => item.id === runId);
      Object.assign(entry, { state, note, end: Date.now() });
      for (const task of entry.items) if (task.state === 'queued') task.state = 'stopped';
      return entry;
    });
    onProgress();
    return run;
  }

  async function freshRow(exercise) {
    const at = Date.now();
    const row = matchExercise(exercise, await site.directory(signal));
    saveObservation(store, account, exercise, row, at);
    return row;
  }

  function skipCompleted(exercise, record, scoreReason) {
    if (!hasVerifiedCompletion(record)) {
      setTask(exercise, 'review', { note: '缺少站点成绩或不计分完成依据，已暂停核验' });
      return finish('halted', '不能确认练习已完成');
    }
    setTask(exercise, 'skipped', { score: record.score,
      note: hasScore(record) ? scoreReason : '站点已记录学习完成，此练习不计分' });
    return null;
  }

  function review(exercise, note) {
    setTask(exercise, 'review', { note });
    if (pauseOnFailure) return finish('halted', note);
  }

  try {
    let directory;
    for (const exercise of exercises) {
      signal?.throwIfAborted();
      let saved = recordFor(store.course(account), exercise);
      if (saved?.status === 'complete') {
        const halted = skipCompleted(exercise, saved, '已有核验成绩');
        if (halted) return halted;
        continue;
      }
      directory ??= await site.directory(signal);
      const at = Date.now();
      let row = matchExercise(exercise, directory);
      saveObservation(store, account, exercise, row, at);
      if (saved?.attempted || row?.state !== 'open') row = await freshRow(exercise);
      saved = recordFor(store.course(account), exercise, row?.siteId);
      if (saved?.status === 'complete') {
        const halted = skipCompleted(exercise, saved, '站点已有成绩');
        if (halted) return halted;
        continue;
      }
      if (row?.state === 'submitted' || saved?.status === 'submitted') {
        const halted = review(exercise, '站点已提交，等待成绩');
        if (halted) return halted;
        continue;
      }
      if (saved?.attempted || row?.state !== 'open' || !row.siteId) {
        const halted = review(exercise, '目录或历史提交状态待核验');
        if (halted) return halted;
        continue;
      }
      if (!exercise.preparedPrompts && (!exercise.supported || (mode === 'submit' && !exercise.verified && !exercise.material))) {
        setTask(exercise, exercise.subjective ? 'manual' : 'review',
          { note: exercise.subjective ? '主观题由本人作答' : exercise.supported ? '答案未通过校验' : '题型不支持自动提交' });
        continue;
      }
      const cost = exercise.items.length;
      const used = store.course(account).acceptanceUsed ?? 0;
      if (mode === 'submit' && acceptance && cost > SUBMISSION_LIMIT - used) {
        setTask(exercise, 'limited', { note: '本次提交剩余题数不足' });
        continue;
      }

      let work;
      try {
        const fresh = await freshRow(exercise);
        if (hasScore(fresh) || (exercise.material && fresh?.state === 'submitted')) {
          setTask(exercise, 'skipped', { score: fresh.score, note: exercise.material ? '站点已记录学习完成' : '执行前站点已有成绩' });
          continue;
        }
        if (fresh?.state !== 'open' || fresh.siteId !== row.siteId) {
          const halted = review(exercise, '执行前目录状态发生变化');
          if (halted) return halted;
          continue;
        }

        setTask(exercise, 'preparing');
        work = await site.open(fresh, exercise, signal);
        if (exercise.material) {
          setTask(exercise, 'studying', { note: '停留至少 15 秒' });
          await work.study(signal);
          await work.close();
          work = undefined;
          let checked;
          for (const pause of [0, 1000, 2500]) {
            if (pause) await delay(pause, undefined, { signal });
            checked = await freshRow(exercise);
            if (checked?.siteId === row.siteId && checked.state === 'submitted') break;
          }
          if (checked?.siteId === row.siteId && checked.state === 'submitted') {
            setTask(exercise, 'studied', { note: '站点已记录学习完成' });
          } else {
            const halted = review(exercise, '已停留至少 15 秒，站点尚未确认完成');
            if (halted) return halted;
          }
          continue;
        }
        if (!(await work.isOpen())) {
          if (!pauseOnFailure) writeRecord(store, account, exercise,
            { status: 'review', attempted: true, siteId: row.siteId, at: Date.now() });
          const halted = review(exercise, '课件未明确允许首次提交');
          if (halted) return halted;
          continue;
        }
        setTask(exercise, 'playing');
        await work.play(signal, (segment, elapsed, duration) => setTask(exercise, 'playing',
          { note: `第 ${segment} 段 · ${Math.floor(elapsed)} / ${Math.ceil(duration)} 秒` }));
        setTask(exercise, 'filling', { note: undefined });
        await work.fill(signal);
        const ready = await work.checkAnswers?.();
        if (mode === 'preview') {
          setTask(exercise, 'previewed', { note: Number.isFinite(ready) ? `已填写并回读，课件即时正确率 ${ready}%` : '已填写并回读' });
          continue;
        }

        const wait = store.course(account).submittedAt + submissionInterval - Date.now();
        if (wait > 0) await delay(wait, undefined, { signal });
        const last = await freshRow(exercise);
        if (hasScore(last)) {
          setTask(exercise, 'skipped', { score: last.score, note: '提交前站点已有成绩' });
          continue;
        }
        if (last?.state !== 'open' || last.siteId !== row.siteId) {
          const halted = review(exercise, '提交前目录未确认同一练习仍可提交');
          if (halted) return halted;
          continue;
        }
        if (!(await work.isOpen()) || !(await work.verify())) {
          const halted = review(exercise, '提交前答题页状态或答案回读未通过');
          if (halted) return halted;
          continue;
        }
        await work.checkAnswers?.();
        // 每题在页面上至少停留 15 秒，避免词汇类短题被记为 00:00。
        await work.hold?.(15_000);
        signal?.throwIfAborted();
        store.updateCourse(account, course => {
          const existing = recordFor(course, exercise, row.siteId);
          if (!course.permit || existing?.attempted || existing?.status === 'complete') throw Error('提交检查点已存在或许可已关闭。');
          course.submittedAt = Date.now();
          course.records[exercise.id] = { status: 'review', attempted: true, clicked: false, siteId: row.siteId, at: course.submittedAt };
          if (acceptance) course.acceptanceUsed = (course.acceptanceUsed ?? 0) + cost;
        });
        setTask(exercise, 'submitting');

        let score;
        let submittedRow;
        try {
          store.updateCourse(account, course => {
            const record = course.records[exercise.id];
            if (record?.attempted) record.clicked = true;
          });
          score = await work.submit();
        } catch {
          // An uncertain click still consumes the checkpoint. Only the directory may resolve it.
        }
        if (!hasScore({ score })) {
          try {
            for (const pause of [0, 1000, 2500]) {
              if (pause) await delay(pause, undefined, { signal });
              const refreshed = await freshRow(exercise);
              if (refreshed?.siteId !== row.siteId) continue;
              if (refreshed.state === 'submitted') submittedRow = refreshed;
              if (hasScore(refreshed)) {
                score = refreshed.score;
                break;
              }
            }
          } catch {
            // A later scan can resolve the checkpoint without another submission.
          }
        }
        if (!hasScore({ score }) && submittedRow && site.probeScore) {
          try {
            await work.close();
            work = undefined;
            const result = await site.probeScore(submittedRow, exercise, signal);
            if (completedWithoutScore(result)) {
              writeRecord(store, account, exercise, {
                status: 'complete', attempted: true, unscored: true, siteId: row.siteId, score: null, at: Date.now()
              });
              setTask(exercise, 'unscored', { note: '站点已确认完成，此练习不计分' });
              continue;
            }
            if (hasScore(result)) score = result.score;
          } catch {
            // Preserve the checkpoint when the site cannot confirm either a score or completion.
          }
        }
        if (!hasScore({ score })) {
          setTask(exercise, 'review', { note: '已尝试提交，等待核验；禁止重提' });
          return finish('halted', '提交结果未确认');
        }
        writeRecord(store, account, exercise, { status: 'complete', attempted: true, siteId: row.siteId, score, at: Date.now() });
        setTask(exercise, 'scored', { score });
        if (score !== MAX_SCORE) return finish('halted', '站点成绩未达满分');
      } catch (error) {
        if (signal?.aborted) throw error;
        if (/browser has been closed|Target page, context or browser|browserContext\.newPage/i.test(String(error?.message ?? error))) {
          setTask(exercise, 'review', { note: friendlyError(error) });
          return finish('failed', '浏览器已关闭，运行中断');
        }
        if (recordFor(store.course(account), exercise, row.siteId)?.attempted) {
          setTask(exercise, 'review', { note: '提交检查点已保存，等待核验' });
          return finish('halted', '提交结果未确认');
        }
        const halted = review(exercise, friendlyError(error));
        if (halted) return halted;
      } finally {
        await work?.close().catch(() => {});
      }
    }
    return finish('done');
  } catch (error) {
    return finish(signal?.aborted ? 'stopped' : 'failed', friendlyError(error));
  }
}

export function friendlyError(error) {
  return String(error?.message ?? error).split('\n')[0].replace(/https?:\/\/\S+/g, '[链接]');
}
