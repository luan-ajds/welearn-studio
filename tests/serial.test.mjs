import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { answerDigest, catalogFromBundle, withPreparedText } from '../src/main/answers.mjs';
import { catalogExercises, courseUrl, filterExercises, matchExercise, recordFor, selectedExercises, Store, writeRecord } from '../src/main/core.mjs';
import { runSerial, scan } from '../src/main/serial.mjs';
import { Studio } from '../src/main/service.mjs';

const account = { id: 'test', course: courseUrl('https://welearn.sflep.com/student/course_info.aspx?cid=42&classid=3') };
const items = [{ kind: 'tof', no: 1, answer: ['T'] }];
const item = (id, extra = {}) => ({ id, sco: `ITEM-${id}`, unit: 1, part: 'Listening', title: id,
  items, supported: true, verified: true, ...extra });
const row = (exercise, extra = {}) => ({ unit: exercise.unit, part: exercise.part, title: exercise.title,
  siteId: exercise.sco, state: 'open', ...extra });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'welearn-rebuild-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  store.updateCourse(account, course => { course.permit = true; });
  return { dir, store };
}

function siteFor(directory, overrides = {}) {
  const calls = { open: [], play: [], fill: [], submit: [] };
  return {
    calls,
    site: {
      directory: async () => directory,
      open: async (section, exercise) => {
        calls.open.push(exercise.id);
        return {
          isOpen: async () => true,
          play: async () => { calls.play.push(exercise.id); },
          fill: async () => { calls.fill.push(exercise.id); },
          verify: async () => true,
          submit: async () => {
            calls.submit.push(exercise.id);
            return overrides.submit ? overrides.submit(exercise) : 100;
          },
          close: async () => {}
        };
      }
    }
  };
}

test('site score zero skips completed work and leaves the original score', async t => {
  const { store } = fixture(t);
  const already = item('already');
  const next = item('next');
  const { site, calls } = siteFor([row(already, { score: 0, state: 'submitted' }), row(next)]);
  const result = await runSerial({ store, account, site, exercises: [already, next], mode: 'submit' });
  assert.deepEqual(result.items.map(entry => [entry.state, entry.score]), [['skipped', 0], ['scored', 100]]);
  assert.deepEqual(calls.open, ['next']);
  assert.deepEqual(calls.submit, ['next']);
  assert.equal(recordFor(store.course(account), already).score, 0);
});

test('subjective placeholders still require manual work unless specific responses were prepared', async t => {
  const { store } = fixture(t);
  const manual = item('discussion', { supported: false, subjective: true, verified: false,
    items: [{ kind: 'blank', no: 1, answer: ['Answers will vary.'] }] });
  const answers = { prompts: ['What do you think?'], answers: ['A shorter menu is easier to read.'] };
  const prepared = withPreparedText(manual, answers);
  assert.equal(prepared.verified, false);
  assert.throws(() => withPreparedText(manual, { ...answers, answers: [] }), /不完整/);
  assert.throws(() => withPreparedText(item('objective'), answers), /不完整/);
  const { site, calls } = siteFor([row(manual)]);
  const baseline = await runSerial({ store, account, site, exercises: [manual], mode: 'submit' });
  assert.equal(baseline.items[0].state, 'manual');
  const filled = await runSerial({ store, account, site, exercises: [prepared], mode: 'preview' });
  assert.equal(filled.items[0].state, 'previewed');
  assert.deepEqual(calls.fill, ['discussion']);
  assert.deepEqual(calls.submit, []);
});

test('a completed label without a score or explicit unscored evidence halts the queue', async t => {
  const { store } = fixture(t);
  const exercise = item('unverified-completion');
  const next = item('next');
  writeRecord(store, account, exercise, { status: 'complete', siteId: exercise.sco, at: 1 });
  const { site, calls } = siteFor([row(exercise), row(next)]);
  const run = await runSerial({ store, account, site, exercises: [exercise, next], mode: 'submit' });
  assert.equal(run.state, 'halted');
  assert.deepEqual(run.items.map(item => item.state), ['review', 'stopped']);
  assert.deepEqual(calls.submit, []);
});

test('a known pre-click checkpoint clears when the site still shows open', async t => {
  const { store } = fixture(t);
  const exercise = item('stale');
  writeRecord(store, account, exercise, { status: 'review', attempted: true, clicked: false, siteId: exercise.sco, at: 1 });
  const { site, calls } = siteFor([row(exercise)]);
  const result = await runSerial({ store, account, site, exercises: [exercise], mode: 'submit' });
  assert.equal(result.items[0].state, 'scored');
  assert.deepEqual(calls.submit, ['stale']);
  assert.equal(recordFor(store.course(account), exercise).score, 100);
});

test('a legacy checkpoint with no click evidence stays blocked despite an open directory row', async t => {
  const { store } = fixture(t);
  const exercise = item('legacy');
  writeRecord(store, account, exercise, { status: 'review', attempted: true, siteId: exercise.sco, at: 1 });
  const { site, calls } = siteFor([row(exercise)]);
  const run = await runSerial({ store, account, site, exercises: [exercise], mode: 'submit' });
  assert.equal(run.items[0].state, 'review');
  assert.deepEqual(calls.submit, []);
});

test('checkpoint reaches disk before the first click and a lost response never causes a second click', async t => {
  const { dir, store } = fixture(t);
  const exercise = item('once');
  const { site, calls } = siteFor([row(exercise)], {
    submit() {
      const reopened = new Store(dir);
      assert.equal(recordFor(reopened.course(account), exercise).attempted, true);
      throw Error('response lost');
    }
  });
  const first = await runSerial({ store, account, site, exercises: [exercise], mode: 'submit', acceptance: true });
  assert.equal(first.state, 'halted');
  const reopened = new Store(dir);
  const second = await runSerial({ store: reopened, account, site, exercises: [exercise], mode: 'submit', acceptance: true });
  assert.equal(second.items[0].state, 'review');
  assert.deepEqual(calls.submit, ['once']);
  assert.equal(reopened.course(account).acceptanceUsed, 1);
});

test('an indeterminate historical attempt can be resolved from a later directory score', async t => {
  const { store } = fixture(t);
  const exercise = item('history');
  writeRecord(store, account, exercise, { status: 'review', attempted: true, at: 1 });
  const { site, calls } = siteFor([row(exercise, { score: 88, state: 'submitted' })]);
  const result = await runSerial({ store, account, site, exercises: [exercise], mode: 'submit' });
  assert.equal(result.items[0].state, 'skipped');
  assert.equal(recordFor(store.course(account), exercise).score, 88);
  assert.deepEqual(calls.submit, []);
});

test('over-budget exercises are never opened and submit stops after a verified low score', async t => {
  const { store } = fixture(t);
  const oversized = item('oversized', { items: Array(101).fill(items[0]) });
  const first = item('first');
  const second = item('second');
  const { site, calls } = siteFor([row(oversized), row(first), row(second)], { submit: () => 92 });
  const run = await runSerial({ store, account, site, exercises: [oversized, first, second], mode: 'submit', acceptance: true });
  assert.equal(run.state, 'halted');
  assert.deepEqual(run.items.map(entry => entry.state), ['limited', 'scored', 'stopped']);
  assert.deepEqual(calls.open, ['first']);
  assert.equal(recordFor(store.course(account), first).score, 92);
});

test('preview reads answers without reserving or performing a submission', async t => {
  const { store } = fixture(t);
  const exercise = item('preview');
  const { site, calls } = siteFor([row(exercise)]);
  const run = await runSerial({ store, account, site, exercises: [exercise], mode: 'preview' });
  assert.equal(run.items[0].state, 'previewed');
  assert.deepEqual(calls.play, ['preview']);
  assert.deepEqual(calls.fill, ['preview']);
  assert.deepEqual(calls.submit, []);
  assert.equal(recordFor(store.course(account), exercise).attempted, undefined);
});

test('materials finish when the directory confirms study, with no submission or score', async t => {
  const { store } = fixture(t);
  const exercise = item('Vocabulary sheet', { material: 'vocabulary', verified: false, items: [] });
  let studied = false;
  let opened = 0;
  const site = {
    directory: async () => [row(exercise, { state: studied ? 'submitted' : 'open' })],
    open: async () => {
      opened++;
      return { study: async () => { studied = true; }, close: async () => {} };
    }
  };
  const first = await runSerial({ store, account, site, exercises: [exercise], mode: 'preview' });
  assert.equal(first.items[0].state, 'studied');
  assert.equal(recordFor(store.course(account), exercise).unscored, true);
  assert.equal(recordFor(store.course(account), exercise).attempted, undefined);
  const second = await runSerial({ store, account, site, exercises: [exercise], mode: 'submit' });
  assert.equal(second.items[0].state, 'skipped');
  assert.equal(opened, 1);
});

test('a submitted worksheet with explicit unscored completion finishes without a retry', async t => {
  const { store } = fixture(t);
  const exercise = item('unscored-worksheet');
  const directory = [row(exercise)];
  const { site, calls } = siteFor(directory, {
    submit() {
      directory[0] = row(exercise, { state: 'submitted' });
    }
  });
  site.probeScore = async () => ({ isscored: false, completion: 'completed' });
  const run = await runSerial({ store, account, site, exercises: [exercise], mode: 'submit' });
  assert.equal(run.state, 'done');
  assert.equal(run.items[0].state, 'unscored');
  assert.equal(recordFor(store.course(account), exercise).unscored, true);
  const repeated = await runSerial({ store, account, site, exercises: [exercise], mode: 'submit' });
  assert.equal(repeated.items[0].state, 'skipped');
  assert.deepEqual(calls.submit, ['unscored-worksheet']);
});

test('directory updates survive restart, preserve a newer score and stay isolated by course and account', async t => {
  const { dir, store } = fixture(t);
  const exercise = item('Vocabulary');
  const { site } = siteFor([row(exercise)]);
  const later = Date.now() + 1000;
  writeRecord(store, account, exercise, { status: 'complete', score: 100, at: later });
  await scan({ store, account, site, exercises: [exercise] });
  const reopened = new Store(dir);
  assert.equal(reopened.course(account).firstScan, true);
  assert.equal(recordFor(reopened.course(account), exercise).score, 100);
  assert.equal(recordFor(reopened.course({ ...account, id: 'other' }), exercise), undefined);
  assert.equal(recordFor(reopened.course({ ...account, course: `${account.course}2` }), exercise), undefined);
  assert.deepEqual(filterExercises([exercise, item('Other', { unit: 2 })], reopened.course(account).records,
    { unit: '1', status: 'complete', query: 'VOCAB' }), [exercise]);
});

test('ambiguous titles require exact site identity and only matched digests verify answers', () => {
  const exercise = item('A. Example Question');
  const first = row(exercise, { title: 'A . Example Question', siteId: 'ITEM-other' });
  const second = row(exercise);
  assert.equal(matchExercise(exercise, [first, second]), second);
  assert.equal(matchExercise(exercise, [first, { ...first }]), undefined);
  const bundle = { sets: [{ scope: { unit: 1, part: 'Listening', exercise: 'A. Example Question',
    exerciseId: 'fixture-choice' }, items }] };
  assert.equal(catalogFromBundle(bundle)[0].verified, false);
  const [verified] = catalogFromBundle(bundle, { 'fixture-choice': answerDigest(items) });
  assert.equal(verified.verified, true);
  assert.deepEqual(verified.items, items);
});

test('scan keeps live rows without answer keys and scopes them to the account and course', async t => {
  const { dir, store } = fixture(t);
  const known = item('Known');
  const unknown = row(item('Unknown'), { section: 'Passage 1' });
  const { site, calls } = siteFor([row(known, { state: 'submitted', score: 100 }), unknown]);
  await scan({ store, account, site, exercises: [known] });
  const reopened = new Store(dir);
  const catalog = reopened.course(account).catalog;
  const [finished, remaining] = catalogExercises([known], catalog);
  assert.equal(finished.id, known.id);
  assert.equal(remaining.id, `site|${unknown.siteId}`);
  assert.equal(remaining.section, 'Passage 1');
  assert.equal(remaining.supported, false);
  assert.equal(recordFor(reopened.course(account), remaining).status, 'open');
  assert.equal(reopened.course({ ...account, id: 'different' }).catalog, undefined);
  assert.equal(matchExercise(remaining, [{ ...unknown, siteId: 'ITEM-changed' }]), undefined);
  const run = await runSerial({ store, account, site, exercises: [remaining], mode: 'submit' });
  assert.equal(run.items[0].state, 'review');
  assert.deepEqual(calls.open, []);
  assert.deepEqual(calls.submit, []);
});

test('recording exercises are excluded from all scopes, saved selections, and the serial engine', async t => {
  const { store } = fixture(t);
  const recording = item('Example recording', { supported: false, verified: false, siteType: 'recording', items: [] });
  const legacy = { ...recording, id: 'site|ITEM-recording' };
  const supported = item('Listening objective question');
  assert.deepEqual(selectedExercises([legacy, supported], { scope: 'all', ids: [] }), [supported]);
  assert.deepEqual(selectedExercises([legacy, supported], { scope: 'selected', ids: [legacy.id] }), []);
  assert.deepEqual(filterExercises([legacy, supported], {}, { part: 'Listening', kind: 'recording' }), [legacy]);
  const { site, calls } = siteFor([row(legacy)]);
  await assert.rejects(runSerial({ store, account, exercises: [legacy], mode: 'preview', site }), /请选择|请至少/);
  assert.deepEqual(calls.open, []);
});

test('different accounts can run together and stopping one preserves the other queue', async t => {
  const { dir } = fixture(t);
  const studio = new Studio(dir, {});
  const first = studio.saveAccount({ alias: 'First', course: account.course });
  const second = studio.saveAccount({ alias: 'Second', course: account.course });
  const objective = item('Simulated objective question');
  const recording = item('Simulated recording', { supported: false, verified: false, siteType: 'recording', items: [] });
  studio.exercises = [objective, recording];
  const settings = { plan: { mode: 'preview', scope: 'selected', ids: [objective.id, recording.id] } };
  for (const { id } of [first, second]) {
    studio.savePlan(id, settings);
    assert.deepEqual(studio.store.course(studio.account(id)).plan.ids, [objective.id]);
  }

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const open = [];
  let bothOpen;
  const opened = new Promise(resolve => { bothOpen = resolve; });
  studio.useSite = (account, headless, handler) => handler({
    directory: async () => [row(objective)],
    open: async () => {
      open.push(account.id);
      if (open.length === 2) bothOpen();
      await gate;
      return { isOpen: async () => true, play: async signal => signal.throwIfAborted(),
        fill: async () => {}, close: async () => {} };
    }
  });
  const a = studio.run(first.id, studio.confirmation(studio.account(first.id)));
  const b = studio.run(second.id, studio.confirmation(studio.account(second.id)));
  try {
    await opened;
    assert.equal(studio.snapshot(first.id).accounts.filter(account => account.busy).length, 2);
    assert.throws(() => studio.run(first.id, studio.confirmation(studio.account(first.id))), /该账号/);
    studio.stop(first.id);
  } finally {
    release();
  }
  const [stopped, finished] = await Promise.all([a, b]);
  assert.equal(stopped.state, 'stopped');
  assert.equal(finished.items[0].state, 'previewed');
  assert.equal(studio.jobs.size, 0);
});

test('strict formal batches pause on a pre-submission page error and keep the click checkpoint clear', async t => {
  const { store } = fixture(t);
  const first = item('answer verification');
  const next = item('next worksheet');
  const { site, calls } = siteFor([row(first), row(next)]);
  const open = site.open;
  site.open = async (...args) => {
    const work = await open(...args);
    work.checkAnswers = async () => { throw Error('答案回读不符'); };
    return work;
  };
  const run = await runSerial({ store, account, exercises: [first, next], mode: 'submit', site, pauseOnFailure: true });
  assert.equal(run.state, 'halted');
  assert.deepEqual(run.items.map(item => item.state), ['review', 'stopped']);
  assert.match(run.items[0].note, /答案回读不符/);
  assert.deepEqual(calls.open, [first.id]);
  assert.deepEqual(calls.submit, []);
  assert.equal(recordFor(store.course(account), first).attempted, undefined);
});
