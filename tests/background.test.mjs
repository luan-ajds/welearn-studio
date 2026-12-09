import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { opsFile, requestOps, createOpsReader } from '../src/main/background.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'welearn-ops-'));
  const profile = join(root, 'data');
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(root, 'dual-formal-report.json'), JSON.stringify({
    accounts: { 样例甲: { phase: 'running', initialQueue: [] }, '样例乙': { phase: 'running', initialQueue: [] } }
  }));
  return { root, profile };
}

test('运行台停止与取消请求按账号写入，并可一次控制全部账号', () => {
  const { root, profile } = fixture();
  try {
    const all = requestOps(profile, 'all', 'stop');
    assert.deepEqual(all.accounts, ['样例甲', '样例乙']);
    let ops = JSON.parse(readFileSync(opsFile(profile), 'utf8'));
    assert.equal(ops.样例甲.action, 'stop');
    assert.equal(ops['样例乙'].action, 'stop');

    requestOps(profile, '样例乙', 'cancel');
    ops = JSON.parse(readFileSync(opsFile(profile), 'utf8'));
    assert.equal(ops['样例乙'].action, 'cancel');
    assert.equal(ops.样例甲.action, 'stop');
    assert.ok(Number.isSafeInteger(ops['样例乙'].at));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('运行台操作拒绝未知动作、未知账号和缺失报告', () => {
  const { root, profile } = fixture();
  try {
    assert.throws(() => requestOps(profile, '样例甲', 'pause'), /未知的任务操作/);
    assert.throws(() => requestOps(profile, 'other', 'stop'), /目标账号不在后台任务中/);
    writeFileSync(join(root, 'dual-formal-report.json'), '{}');
    assert.throws(() => requestOps(profile, '样例甲', 'stop'), /没有可操作的账号/);
    rmSync(join(root, 'dual-formal-report.json'));
    assert.throws(() => requestOps(profile, '样例甲', 'stop'), /后台任务报告不可用/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('后台进程只消费一次操作请求，并忽略启动前的旧请求', () => {
  const { root, profile } = fixture();
  try {
    const before = Date.now() - 60_000;
    writeFileSync(opsFile(profile), JSON.stringify({ 样例甲: { action: 'cancel', at: before } }));
    const read = createOpsReader(profile, Date.now());
    assert.equal(read('样例甲'), null, '启动前留下的旧请求不应生效');

    requestOps(profile, '样例甲', 'stop');
    assert.equal(read('样例甲'), 'stop');
    assert.equal(read('样例甲'), null, '同一请求只消费一次');

    requestOps(profile, '样例甲', 'cancel');
    assert.equal(read('样例甲'), 'cancel');
    assert.equal(read('样例乙'), null, '其他账号不受影响');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
