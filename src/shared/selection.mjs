export function normalize(value) {
  return String(value ?? '').normalize('NFKC').replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"').replace(/[‐‑‒–—]/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function exerciseStatus(exercise, records) {
  const record = records?.[exercise.id];
  if (record?.status) return record.status;
  // Unsupported types are not waiting on verification — they cannot be auto-submitted.
  if (exercise && exercise.supported === false) return 'open';
  return 'review';
}

export const exerciseTypeLabels = {
  recording: '录音题',
  vocabulary: '生词表',
  skill: '技能资料',
  graded: '客观题',
  manual: '文字主观题',
  speakingSkill: '口语技巧页',
  pronunciationSkill: '语音技巧页',
  selfTest: '单元自测',
  siteListening: '听力客观题（待核对答案）',
  siteExercise: '客观题（待核对答案）',
  other: '其他站点活动'
};

const recordingExercises = new Set([
  '1|TEDTalks|A. Communicate',
  '2|TEDTalks|Exercise A',
  '3|TEDTalks|Exercise A',
  '4|TEDTalks|Exercise A',
  '5|TEDTalks|A. Think Critically',
  '6|TEDTalks|Exercise A',
  '7|TEDTalks|Exercise A',
  '8|TEDTalks|Exercise A',
  '7|Listening|B. Collaborate',
  '8|Listening|B. Think Critically'
]);

export function exerciseType(exercise) {
  const { unit, part, title, material, subjective, supported } = exercise;
  if (['dialogue', 'readAloud', 'recording'].includes(exercise.siteType) ||
      (part === 'Presentation' && title === 'Presentation') ||
      recordingExercises.has(`${unit}|${part}|${title}`)) return 'recording';
  if (material) return material;
  if (subjective) return 'manual';
  if (supported) return 'graded';
  if (part === 'Self-test') return 'selfTest';
  if (title === 'Speaking Skill') return 'speakingSkill';
  if (title === 'Pronunciation Skill') return 'pronunciationSkill';
  return exercise.siteType ?? 'other';
}

export function canSelectExercise(exercise) {
  return ['vocabulary', 'skill', 'graded', 'manual'].includes(exerciseType(exercise));
}

export function exerciseHint(exercise) {
  const type = exerciseType(exercise);
  if (type === 'recording') {
    const subtype = exercise.siteType === 'dialogue' ? '角色对话' : exercise.siteType === 'readAloud' ? '跟读' :
      exercise.part === 'Presentation' ? '演讲录制' : '录音题';
    return `${subtype} · 不可勾选`;
  }
  if (type === 'siteListening') return '听力客观题 · 缺少可核对答案';
  if (type === 'siteExercise') return '客观题 · 缺少可核对答案';
  if (!canSelectExercise(exercise)) return `${exerciseTypeLabels[type]} · 请在站点处理`;
  if (exercise.material) return '浏览至少 15 秒 · 不计分';
  if (exercise.subjective) return '文字主观题 · 手动作答';
  if (!exercise.verified) return '答案待核对';
  return '';
}

export function filterExercises(exercises, records, filters) {
  const search = normalize(filters.query);
  return exercises.filter(exercise =>
    (!filters.unit || String(exercise.unit) === String(filters.unit)) &&
    (!filters.part || exercise.part === filters.part) &&
    (!filters.kind || exerciseType(exercise) === filters.kind) &&
    (!filters.status || exerciseStatus(exercise, records) === filters.status) &&
    (!search || normalize(`unit ${exercise.unit} ${exercise.part} ${exercise.section ?? ''} ${exercise.title}`).includes(search)));
}

export function selectedExercises(exercises, plan) {
  const selected = new Set(plan.ids);
  return exercises.filter(exercise => canSelectExercise(exercise) && (plan.scope === 'all' || selected.has(exercise.id)));
}
