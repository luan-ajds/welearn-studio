import { readFileSync, writeFileSync } from 'node:fs';
import { answerDigest, bundleFile, knownAnswerItems } from '../src/main/answers.mjs';
import { normalize, normalizePart, normalizeTitle, readJson } from '../src/main/core.mjs';

const sourceFile = process.argv[2];
if (!sourceFile) throw Error('请传入本地参考答案文档的路径。');
const source = readFileSync(sourceFile);
const body = source.toString('utf8').split(/^## 二、答案正文\s*$/m)[1]?.split(/^## 三、/m)[0];
if (!body) throw Error('找不到答案正文。');

const scope = (unit, part, title) => JSON.stringify([unit, normalizePart(part), normalizeTitle(title)]);
const reference = new Map();
let unit, part, current;
for (const line of body.split(/\r?\n/)) {
  const unitHeader = line.match(/^## Unit (\d+)\s*$/);
  const partHeader = line.match(/^### (Part\s+\d+\s+.+?)\s*$/);
  const title = line.match(/^\*\*(.+?)\*\*\s*$/);
  const answer = line.match(/^(\d+)、(.+?)\s*$/);
  if (unitHeader) {
    unit = Number(unitHeader[1]);
    part = current = undefined;
  } else if (partHeader) {
    part = partHeader[1];
    current = undefined;
  } else if (title && unit && part) {
    const key = scope(unit, part, title[1]);
    current = [];
    if (reference.has(key)) reference.set(key, null);
    else reference.set(key, current);
  } else if (answer && current) {
    current.push([Number(answer[1]), answer[2].replace(/^[A-Z]．/, '').replace(/（也接受：.*）$/, '')]);
  }
}

const verified = {};
const answerText = value => normalize(value.replace(/\s*\/\s*/g, ' / '));
for (const { scope: itemScope, items } of readJson(bundleFile).sets) {
  const expected = reference.get(scope(itemScope.unit, itemScope.part, itemScope.exercise));
  let nextPosition = 1;
  const hasSlotNumbers = items.every(item => {
    const current = nextPosition;
    nextPosition += item.answer.length;
    return current === item.no;
  });
  if (knownAnswerItems(items) && expected?.length === items.length && items.every((item, index) => {
    const [referenceNumber, referenceText] = expected[index];
    return (item.no === referenceNumber || (hasSlotNumbers && referenceNumber === index + 1)) &&
      answerText(item.answer.join(' / ')) === answerText(referenceText);
  })) {
    verified[itemScope.exerciseId] = answerDigest(items);
  }
}
const data = { exercises: verified };
writeFileSync(new URL('../resources/verified-answers.json', import.meta.url), `${JSON.stringify(data, null, 2)}\n`);
console.log(`已核对 ${Object.keys(verified).length} 项练习。`);
