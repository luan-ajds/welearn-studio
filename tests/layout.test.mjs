import assert from 'node:assert/strict';
import test from 'node:test';
import { alignQuestions, compoundOption, matchingPositions, optionPositions, wordBankPosition } from '../engine/serial/layout.mjs';
import { visitCourse } from '../engine/serial/site.mjs';
import { catalogFromBundle } from '../src/main/answers.mjs';
import { matchExercise } from '../src/main/core.mjs';

const answer = (no, kind, ...answer) => ({ no, kind, answer });
const field = (no, kind, slots) => ({ no, kind, slots });

test('mixed controls must match the whole visible sequence', () => {
  const items = [answer(1, 'blank', 'sample'), answer(2, 'choice', 'F'), answer(3, 'blank', 'example')];
  const fields = [field(1, 'blank'), field(2, 'choice'), field(3, 'blank')];
  assert.deepEqual(alignQuestions(items, fields).map(item => item.answers), [['sample'], ['F'], ['example']]);
  assert.throws(() => alignQuestions(items, [fields[0], fields[2], fields[1]]), /题号/);
  assert.throws(() => alignQuestions(items, fields.slice(0, 2)), /题号/);
});

test('paired vocabulary maps choices and each following blank from the verified item', () => {
  const items = [answer(1, 'choice', 'give out', 'handed out'), answer(3, 'choice', 'nearby', 'close', 'to')];
  const fields = [field(1, 'choice'), field(2, 'blank'), field(3, 'choice'), field(4, 'blank'), field(5, 'blank')];
  assert.deepEqual(alignQuestions(items, fields).map(item => item.answers[0]), ['give out', 'handed out', 'nearby', 'close', 'to']);
  assert.throws(() => alignQuestions(items, [field(1, 'choice'), field(3, 'blank')]), /题号/);
});

test('multi-blank containers and genuine multiselect preserve different answer shapes', () => {
  const items = [answer(1, 'blank', 'taking', 'seriously'), answer(2, 'choice', 'A fact', 'Another fact')];
  const plan = alignQuestions(items, [field(1, 'multi-blank', 2), field(2, 'choice')]);
  assert.deepEqual(plan.map(item => item.answers.length), [2, 2]);
  assert.deepEqual(optionPositions(['Another fact', 'A distraction', 'A fact'], plan[1].answers), [2, 0]);
  assert.throws(() => optionPositions(['A fact', 'A fact', 'Another fact'], plan[1].answers), /唯一/);
  assert.throws(() => alignQuestions(items, [field(1, 'multi-blank', 3), field(2, 'choice')]), /数量/);
});

test('same-named word lists match their passage and retain separate local IDs', () => {
  const bound = catalogFromBundle({ sets: [1, 2, 3, 4].map(index => ({
    scope: { unit: 3, part: 'Extended Listening', exercise: 'New Words and Expressions',
      exerciseId: 'fixture-vocabulary', route: `#/3/2-${index}-1` },
    items: []
  })) });
  const directory = bound.map((ex, index) => ({ ...ex, siteId: `ITEM-${index}` }));
  assert.equal(new Set(bound.map(ex => ex.id)).size, 4);
  assert.equal(matchExercise(bound[1], directory).siteId, 'ITEM-1');
  assert.equal(matchExercise(bound[1], [directory[0]]), undefined);
  const [subjective] = catalogFromBundle({ sets: [{
    scope: { unit: 3, part: 'Listening', exercise: 'Example Essay', exerciseId: 'fixture-essay' },
    items: [answer(1, 'blank', 'Answers will vary.')]
  }] });
  assert.equal(subjective.subjective, true);
  assert.equal(subjective.supported, false);
  assert.equal(subjective.verified, false);
});

test('a transient directory timeout retries navigation before allowing any task to proceed', async () => {
  const url = 'https://welearn.sflep.com/student/course_info.aspx?cid=42';
  const timeout = Error('Directory wait timed out');
  timeout.name = 'TimeoutError';
  const visits = [];
  const locator = { filter: () => locator, first: () => locator, waitFor: async () => {} };
  const page = {
    url: () => url,
    isClosed: () => false,
    locator: () => locator,
    waitForFunction: async () => { visits.push(['course document parsed']); },
    goto: async (address, options) => {
      visits.push([address, options.waitUntil]);
      if (visits.length === 1) throw timeout;
      return { ok: () => true };
    }
  };
  await visitCourse(page, url);
  assert.deepEqual(visits, [[url, 'commit'], [url, 'commit'], ['course document parsed']]);
});

test('visible options differing only by case remain distinct', () => {
  const choices = ['rigid', 'soft', 'Soft'];
  assert.deepEqual(optionPositions(choices, ['soft', 'Soft']), [1, 2]);
  assert.throws(() => optionPositions(choices, ['SOFT']), /唯一/);
});

test('a compound word-bank option matches only the complete ordered phrase', () => {
  const parts = ['keep', 'open'];
  assert.equal(compoundOption(['keep', 'keep … open', 'open'], parts), 1);
  assert.equal(compoundOption(['keep', 'open'], parts), undefined);
  assert.equal(compoundOption(['open ... keep'], parts), undefined);
  assert.throws(() => compoundOption(['keep ... open', 'keep … open'], parts), /不唯一/);
});

test('letter word banks use the displayed option identifiers independent of order', () => {
  const values = ['Different choices', 'Published research', 'Health and happiness'];
  assert.equal(wordBankPosition(values, ['a', 'c', 'd'], 'd'), 2);
  assert.equal(wordBankPosition([...values, 'd'], ['a', 'b', 'c', 'd'], 'd'), 3);
  assert.throws(() => wordBankPosition(values, ['a', 'd', 'd'], 'd'), /唯一/);
  assert.throws(() => wordBankPosition(values, ['', '', ''], 'd'), /唯一/);
});

test('a locally supplied matching exercise follows visible labels when reordered', () => {
  const pairs = [['Oak', 'Tree'], ['Granite', 'Rock'], ['Trout', 'Fish']];
  const bundle = { sets: [{ scope: { unit: 1, part: 'Extended Listening', exercise: 'Example Matching',
    exerciseId: 'fixture-matching', route: '#/1/2-1-2' }, items: [] }] };
  const [exercise] = catalogFromBundle(bundle, {}, { 'fixture-matching': { section: 'Passage 1', pairs } });
  assert.equal(exercise.section, 'Passage 1');
  assert.equal(exercise.verified, true);
  assert.equal(exercise.items[0].kind, 'matching');
  const left = pairs.map(([word]) => word).reverse();
  const right = ['Fish', 'Tree', 'Rock'];
  assert.deepEqual(matchingPositions(left, right, exercise.items[0].pairs), [[2, 1], [1, 2], [0, 0]]);
  assert.throws(() => matchingPositions(left, ['Tree', 'Tree', 'Rock'], pairs), /唯一/);
  assert.throws(() => catalogFromBundle(bundle, {}, { 'fixture-matching': {
    section: 'Passage 1', pairs: [['Oak', 'Tree'], ['Oak', 'Rock']]
  } }), /连线答案格式/);
});
