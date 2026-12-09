import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright';
import { backgroundFile } from '../src/main/background.mjs';
import { Store } from '../src/main/core.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cached = process.env.WELEARN_TEST_ELECTRON || join(root, '.runtime', 'electron', 'electron.exe');
const profile = mkdtempSync(join(tmpdir(), 'welearn-ui-'));
const fixtures = ['界面验收', '另一个账号'].map((alias, index) => ({
  id: `fixture-${index}`, alias, policy: 'temp',
  course: `https://welearn.sflep.com/student/course_info.aspx?cid=42&classid=${index + 1}`
}));
const catalog = [
  { id: 'fixture-question', unit: 4, part: 'Listening', title: 'Example Question', supported: true, verified: true },
  ...['Passage 1', 'Passage 2', 'News Report 1', 'News Report 2'].map((section, index) => ({
    id: `fixture-vocabulary-${index}`, unit: 4, part: 'Extended Listening',
    title: 'Example Vocabulary', section, material: 'vocabulary', supported: true
  })),
  { id: 'fixture-recording-1', unit: 7, part: 'Listening', title: 'B. Collaborate' },
  { id: 'fixture-recording-2', unit: 8, part: 'Listening', title: 'B. Think Critically' },
  { id: 'fixture-recording-3', unit: 1, part: 'Presentation', title: 'Presentation' }
].map(entry => ({ ...entry, siteId: `ITEM-${entry.id}` }));
const initial = new Store(profile);
initial.update(data => { for (const account of fixtures) data.accounts[account.id] = account; });
for (const account of fixtures) initial.updateCourse(account, state => { state.catalog = catalog; });
const desktop = await _electron.launch({ executablePath: existsSync(cached) ? cached : undefined,
  args: ['.'], cwd: root, env: { ...process.env, WELEARN_STUDIO_DATA_DIR: profile } });
try {
  const page = await desktop.firstWindow();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.getByRole('button', { name: '账号与会话' }).click();
  await page.getByLabel('账号别名').fill('新增样例');
  await page.getByLabel('课程目录链接').fill('https://welearn.sflep.com/student/course_info.aspx?cid=42&classid=3');
  await page.getByRole('button', { name: '保存账号' }).click();
  await page.getByRole('status').getByText('账号已保存').waitFor();
  await page.getByRole('button', { name: '任务配置' }).click();
  const account = page.getByRole('combobox', { name: '课程账号' });
  await account.selectOption({ label: '界面验收' });
  await page.getByText('界面验收 · 等待首次检测', { exact: true }).waitFor();
  await page.getByLabel('筛选单元').selectOption('4');
  await page.getByLabel('筛选状态').selectOption('review');
  await page.getByRole('searchbox').fill('Example Question');
  await page.getByRole('row', { name: /Example Question/ }).waitFor();
  const counts = page.locator('.filter-foot span');
  const shown = page.getByLabel('选择 Example Question');
  assert.match(await counts.innerText(), /^显示 1 项 · 当前勾选 1 项 · 执行选中 \d+ 项（含筛选外 \d+ 项）$/);
  await page.getByRole('button', { name: '仅选当前结果' }).click();
  assert.equal(await counts.innerText(), '显示 1 项 · 当前勾选 1 项 · 执行选中 1 项');
  await page.getByRole('button', { name: '取消当前勾选' }).click();
  assert.equal(await shown.isChecked(), false);
  assert.equal(await counts.innerText(), '显示 1 项 · 当前勾选 0 项 · 执行选中 0 项');
  await page.getByRole('button', { name: '仅选当前结果' }).click();
  await page.getByRole('button', { name: '保存配置' }).click();
  await page.getByRole('status').getByText('任务配置已保存').waitFor();
  assert.equal(await page.getByRole('row').count(), 2);
  assert.equal(await shown.isChecked(), true);
  assert.equal(await page.getByRole('button', { name: '核对并运行' }).isEnabled(), false);
  await page.getByRole('searchbox').fill('');
  await page.getByLabel('筛选类型').selectOption('vocabulary');
  assert.equal(await page.getByRole('row').count(), 5);
  assert.equal(await counts.innerText(), '显示 4 项 · 当前勾选 0 项 · 执行选中 1 项（含筛选外 1 项）');
  assert.equal(await page.getByRole('row', { name: /Passage 1/ }).count(), 1);
  assert.equal(await page.getByRole('row', { name: /News Report 2/ }).count(), 1);
  await account.selectOption({ label: '另一个账号' });
  await page.getByText('另一个账号 · 等待首次检测', { exact: true }).waitFor();
  assert.match(await counts.innerText(), /^显示 4 项 · 当前勾选 4 项 · 执行选中/);
  await account.selectOption({ label: '界面验收' });
  await page.getByText('界面验收 · 等待首次检测', { exact: true }).waitFor();
  assert.equal(await counts.innerText(), '显示 4 项 · 当前勾选 0 项 · 执行选中 1 项（含筛选外 1 项）');
  await page.getByLabel('筛选单元').selectOption('');
  await page.getByLabel('筛选状态').selectOption('');
  await page.getByLabel('筛选类型').selectOption('recording');
  assert.equal(await page.getByRole('row').count(), 4);
  const recordingBoxes = page.getByRole('row').getByRole('checkbox');
  assert.equal(await recordingBoxes.count(), 3);
  for (const checkbox of await recordingBoxes.all()) {
    assert.equal(await checkbox.isEnabled(), false);
    assert.equal(await checkbox.isChecked(), false);
  }
  assert.equal(await page.getByRole('button', { name: '仅选当前结果' }).isEnabled(), false);
  await page.getByLabel('执行范围').selectOption('all');
  assert.match(await counts.innerText(), /^显示 3 项 · 当前勾选 0 项 · 执行选中 \d+ 项（含筛选外 \d+ 项）$/);
  await page.getByLabel('筛选章节').selectOption('Listening');
  assert.equal(await page.getByRole('row').count(), 3);
  assert.match(await page.getByRole('row').nth(1).innerText(), /B\. Collaborate/);
  assert.match(await page.getByRole('row').nth(2).innerText(), /B\. Think Critically/);
  await page.getByLabel('筛选类型').selectOption('graded');
  assert.equal(await page.getByRole('row').getByRole('checkbox').first().isEnabled(), true);
  assert.deepEqual(pageErrors, []);
  console.log('通过 Electron 界面冒烟测试。');
} finally {
  await desktop.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}

const monitorRoot = mkdtempSync(join(tmpdir(), 'welearn-monitor-ui-'));
const monitorProfile = join(monitorRoot, 'data');
const store = new Store(monitorProfile);
const course = 'https://welearn.sflep.com/student/course_info.aspx?cid=42';
const account = { id: 'one', alias: '监视甲', course, policy: 'temp' };
const exercise = { id: 'fixture-progress', title: 'Example Progress', unit: 1, part: 'Listening' };
store.update(data => {
  data.accounts[account.id] = account;
  data.runs.push({ id: 'batch', account: account.id, course, mode: 'submit', start: Date.now(), state: 'running',
    items: [{ ...exercise, state: 'playing' }] });
});
writeFileSync(backgroundFile(monitorProfile), JSON.stringify({ pid: process.pid }));
writeFileSync(join(monitorRoot, 'dual-formal-report.json'), JSON.stringify({ accounts: {
  [account.alias]: { phase: 'running', initialQueue: [exercise.id], latest: { current: { ...exercise, state: 'playing' } } }
} }));
const monitor = await _electron.launch({ executablePath: existsSync(cached) ? cached : undefined,
  args: ['.'], cwd: root, env: { ...process.env, WELEARN_STUDIO_DATA_DIR: monitorProfile } });
try {
  const page = await monitor.firstWindow();
  await page.getByRole('heading', { name: '后台任务进度' }).waitFor();
  const summary = page.getByRole('table', { name: '后台任务进度' }).getByRole('row', { name: /监视甲/ });
  await summary.getByRole('cell').filter({ hasText: /^0 \/ 1/ }).waitFor();
  assert.equal(await monitor.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), true);
  assert.equal(JSON.parse(readFileSync(store.path)).runs[0].state, 'running');
  const changed = await page.evaluate(() => window.studio.stop('one').then(() => true, () => false));
  assert.equal(changed, false);
  const opsPath = join(monitorRoot, 'dual-formal-ops.json');
  await page.getByRole('button', { name: '取消 监视甲' }).click();
  await page.getByRole('status').getByText('已请求取消：监视甲').waitFor();
  assert.equal(JSON.parse(readFileSync(opsPath, 'utf8'))['监视甲'].action, 'cancel');
  await page.getByRole('button', { name: '全部停止' }).click();
  await page.getByRole('status').getByText('已请求停止：全部账号').waitFor();
  assert.equal(JSON.parse(readFileSync(opsPath, 'utf8'))['监视甲'].action, 'stop');
  store.updateCourse(account, state => {
    state.records[exercise.id] = { status: 'complete', score: 100, siteId: 'ITEM-1', at: Date.now() };
  });
  await summary.getByRole('cell').filter({ hasText: /^1 \/ 1/ }).waitFor();
  console.log('通过后台监控窗口、进度刷新和只读保护测试。');
} finally {
  await monitor.close();
  rmSync(monitorRoot, { recursive: true, force: true, maxRetries: 3 });
}
