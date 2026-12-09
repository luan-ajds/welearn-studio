import { normalize } from '../../src/shared/selection.mjs';

export const questionSelector = 'et-tof:visible, et-choice:visible, et-blank:visible, et-multi-blank:visible';

export function alignQuestions(items, observed) {
  const direct = items.map(item => ({ no: item.no, kind: item.kind, answers: item.answer }));
  const split = items.flatMap(item => item.answer.map((answer, index) => ({
    no: item.no + index, kind: index > 0 && item.kind === 'choice' ? 'blank' : item.kind, answers: [answer]
  })));
  // Paired vocabulary entries place the remaining words in the numbered blanks after each choice.
  const hasPairedSlots = items.some(item => item.kind === 'choice' && item.answer.length > 1) &&
    split.length > direct.length && split.every((item, index) => item.no === index + 1);
  for (const candidate of hasPairedSlots ? [direct, split] : [direct]) {
    if (candidate.length === observed.length && candidate.every((item, index) => {
      const control = observed[index];
      return item.no === control.no && (control.kind === item.kind ||
        (item.kind === 'blank' && control.kind === 'multi-blank' && control.slots === item.answers.length)) &&
        (control.kind !== 'blank' || item.answers.length === 1);
    })) return candidate;
  }
  throw Error('课件的题号、题型或填空数量与答案包不一致。');
}

export const optionText = value => String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();

export function optionPositions(values, answers) {
  const exactOptions = values.map(optionText);
  const options = values.map(normalize);
  if (options.length < 2) throw Error('课件未显示完整选项。');
  const positions = answers.map(answer => {
    const exact = exactOptions.flatMap((option, index) => option === optionText(answer) ? [index] : []);
    const matches = exact.length ? exact : options.flatMap((option, index) => option === normalize(answer) ? [index] : []);
    if (matches.length !== 1) throw Error('可见选项与已核对答案无法唯一匹配。');
    return matches[0];
  });
  if (positions.length !== new Set(positions).size) throw Error('多选答案重复匹配了同一个选项。');
  return positions;
}

export function matchingPositions(left, right, pairs) {
  if (left.length !== pairs.length || right.length !== pairs.length) throw Error('题面显示的连线选项数量不符。');
  const sources = optionPositions(left, pairs.map(([source]) => source));
  const targets = optionPositions(right, pairs.map(([, target]) => target));
  return sources.map((source, index) => [source, targets[index]]);
}

export function compoundOption(values, answers) {
  const expected = answers.map(normalize);
  const matches = values.flatMap((value, index) => {
    const parts = normalize(value).split(/\s*\.{3}\s*/);
    return parts.length === expected.length && parts.every((part, position) => part === expected[position]) ? [index] : [];
  });
  if (matches.length > 1) throw Error('词库里的复合词组选项不唯一。');
  return matches[0];
}

export function wordBankPosition(values, labels, answer) {
  const hasTextMatch = values.some(value => normalize(value) === normalize(answer));
  const isLetterBank = /^[a-z]$/i.test(answer) && labels.length === values.length &&
    labels.every(label => /^[a-z]$/i.test(label)) && new Set(labels.map(normalize)).size === labels.length;
  const [position] = optionPositions(!hasTextMatch && isLetterBank ? labels : values, [answer]);
  return position;
}
