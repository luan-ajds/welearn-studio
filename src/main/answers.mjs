import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { digest, normalize, readJson, siteActivityType } from './core.mjs';
import { exerciseType } from '../shared/selection.mjs';

export const bundleFile = fileURLToPath(new URL('../../resources/answers-a.json', import.meta.url));
const checkedFile = fileURLToPath(new URL('../../resources/verified-answers.json', import.meta.url));
const matchingFile = fileURLToPath(new URL('../../resources/local-matching-answers.json', import.meta.url));
const bundleDigest = 'b427c186adc3a813f165361b8869a8bdefdb0c0f954adeb9a3b56999f23cf61c';
const passageSections = ['Passage 1', 'Passage 2', 'News Report 1', 'News Report 2'];

export function answerDigest(items) {
  return digest(JSON.stringify(items.map(item => [item.no, item.kind, item.answer, item.acceptedAlternatives])));
}

export function knownAnswerItems(items) {
  return items.length > 0 && items.every((item, index) =>
    Number.isSafeInteger(item.no) && item.no > (items[index - 1]?.no ?? 0) &&
    ['blank', 'choice', 'tof'].includes(item.kind) && item.answer.length > 0 &&
    item.answer.every(value => normalize(value) && !/^answers will vary/i.test(value)));
}

export function withPreparedText(exercise, response) {
  if (response === undefined) return exercise;
  const { prompts, answers, requiresMedia = false } = response;
  if (!exercise.subjective || !Array.isArray(prompts) || !Array.isArray(answers) ||
      prompts.length !== exercise.items.length || answers.length !== exercise.items.length ||
      exercise.items.some(item => item.kind !== 'blank') ||
      [...prompts, ...answers].some(value => typeof value !== 'string' || !value.trim()) ||
      answers.some(value => /^answers will vary/i.test(value))) {
    throw Error(`主观题的题面和已拟作答不完整：${exercise.title}`);
  }
  return { ...exercise, preparedPrompts: [...prompts], requiresMedia,
    items: exercise.items.map((item, index) => ({ ...item, answer: [answers[index]] })) };
}

export function exercises() {
  if (!existsSync(bundleFile)) return [];
  if (digest(readFileSync(bundleFile)) !== bundleDigest) throw Error('内置答案包校验失败。');
  const bundle = readJson(bundleFile);
  const verified = existsSync(checkedFile) ? readJson(checkedFile).exercises : {};
  const matchingAnswers = existsSync(matchingFile) ? readJson(matchingFile) : {};
  return catalogFromBundle(bundle, verified, matchingAnswers);
}

export function catalogFromBundle(bundle, verified = {}, matchingAnswers = {}) {
  return bundle.sets.flatMap(({ scope, items: bundleItems }) => {
    const matching = Object.hasOwn(matchingAnswers, scope.exerciseId) ? matchingAnswers[scope.exerciseId] : undefined;
    if (matching && (!passageSections.includes(matching.section) || !Array.isArray(matching.pairs) ||
        matching.pairs.length < 2 || matching.pairs.some(pair => !Array.isArray(pair) || pair.length !== 2 ||
          pair.some(text => typeof text !== 'string' || !normalize(text))) ||
        [0, 1].some(column => new Set(matching.pairs.map(pair => normalize(pair[column]))).size !== matching.pairs.length))) {
      throw Error('本地连线答案格式不正确。');
    }
    const items = matching ? [{ no: 1, kind: 'matching', answer: [], pairs: matching.pairs }] : bundleItems;
    const identity = { unit: scope.unit, part: scope.part, title: scope.exercise };
    const siteType = siteActivityType(identity);
    let material;
    let section = matching?.section;
    if (!items.length && /^new words and expressions$/i.test(scope.exercise)) {
      material = 'vocabulary';
      const passage = scope.route?.match(/^#\/\d+\/2-([1-4])-1$/);
      if (!passage) return [];
      section = passageSections[Number(passage[1]) - 1];
    } else if (!items.length && /^(listening|note[ -]taking) skill$/i.test(scope.exercise)) {
      material = 'skill';
      const passage = scope.route?.match(/^#\/\d+\/2-([1-4])-\d+$/);
      if (passage) section = passageSections[Number(passage[1]) - 1];
    } else if (!items.length && exerciseType({ ...identity, siteType }) !== 'recording') return [];

    const subjective = items.some(item => item.answer.some(value => /^answers will vary/i.test(value)));
    const supported = Boolean(material || matching) || knownAnswerItems(items);
    return [{ id: material === 'vocabulary' ? `${scope.exerciseId}|${section}` : scope.exerciseId, ...identity,
      section, sco: scope.sco, route: scope.route, items, material, subjective, supported, siteType,
      requiresMedia: Boolean(matching),
      verified: Boolean(matching) || (!material && supported && verified[scope.exerciseId] === answerDigest(items)) }];
  });
}
