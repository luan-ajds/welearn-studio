import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { launchBrowser, visitCourse, WeLearnSite } from '../../engine/serial/site.mjs';
import { exercises, withPreparedText } from './answers.mjs';
import { atomicWrite, catalogExercises, courseUrl, digest, scopeKey, selectedExercises, Store } from './core.mjs';
import { friendlyError, runSerial, scan } from './serial.mjs';
import { canSelectExercise } from '../shared/selection.mjs';

export class Studio {
  constructor(profile, safeStorage, onChange = () => {}, { readOnly = false } = {}) {
    this.profile = profile;
    this.safeStorage = safeStorage;
    this.store = new Store(profile);
    this.exercises = exercises();
    this.sessions = new Map();
    this.jobs = new Map();
    this.closing = false;
    this.readOnly = readOnly;
    this.onChange = onChange;
    if (!readOnly && this.store.data.runs.some(run => run.state === 'running')) {
      this.store.update(data => {
        for (const run of data.runs.filter(entry => entry.state === 'running')) {
          Object.assign(run, { state: 'stopped', note: '上次运行中断', end: Date.now() });
          for (const task of run.items.filter(item => !['scored', 'skipped', 'review', 'previewed'].includes(item.state))) {
            task.state = task.state === 'submitting' ? 'review' : 'stopped';
          }
        }
      });
    }
  }

  account(id) {
    if (typeof id !== 'string' || !Object.hasOwn(this.store.data.accounts, id) || this.store.data.accounts[id].archived) {
      throw Error('课程账号不存在。');
    }
    return this.store.data.accounts[id];
  }

  snapshot(id) {
    if (this.readOnly) this.store = new Store(this.profile);
    const accounts = Object.values(this.store.data.accounts).filter(account => !account.archived)
      .map(account => ({ ...account, busy: this.jobs.get(account.id)?.label,
        signedIn: this.sessions.has(account.id) || existsSync(this.sessionPath(account)) }));
    const account = accounts.find(item => item.id === id) ?? accounts[0];
    const course = account && this.store.course(account);
    return { accounts, account: account?.id ?? '', course, busy: account?.busy,
      exercises: this.exercisesFor(account).map(({ items, ...summary }) => ({ ...summary, count: items.length })),
      confirmation: account ? this.confirmation(account) : null,
      runs: account ? this.store.data.runs.filter(run => run.account === account.id && run.course === account.course).slice(0, 30) : [] };
  }

  exercisesFor(account) {
    return catalogExercises(this.exercises, account && this.store.course(account).catalog);
  }

  confirmation(account) {
    const course = this.store.course(account);
    return digest(JSON.stringify([scopeKey(account), course.plan, course.permit]));
  }

  sessionPath(account) {
    return join(this.profile, 'sessions', 'persist', `${account.id}.json.enc`);
  }

  storeSession(account, state) {
    if (!state || !Array.isArray(state.cookies) || !Array.isArray(state.origins)) throw Error('登录会话格式无效。');
    if (account.policy === 'persist') {
      if (!this.safeStorage.isEncryptionAvailable()) throw Error('Windows 会话加密不可用，请使用临时会话。');
      atomicWrite(this.sessionPath(account), this.safeStorage.encryptString(JSON.stringify(state)));
      this.sessions.delete(account.id);
    } else {
      this.sessions.set(account.id, state);
    }
  }

  session(account) {
    if (this.sessions.has(account.id)) return this.sessions.get(account.id);
    if (existsSync(this.sessionPath(account))) {
      try {
        return JSON.parse(this.safeStorage.decryptString(readFileSync(this.sessionPath(account))));
      } catch {
        throw Error('无法读取加密会话，请移除会话后重新登录。');
      }
    }
    throw Error('请先完成该账号的浏览器登录。');
  }

  idle(id) {
    if (this.closing) throw Error('工作台正在关闭。');
    if (this.jobs.has(id)) throw Error('该账号的当前操作完成后可启动下一项操作。');
  }

  saveAccount(form) {
    this.idle(form?.id);
    const alias = typeof form?.alias === 'string' && form.alias.trim();
    if (!alias || alias.length > 60) throw Error('请输入有效的账号别名。');
    const previous = form.id ? this.account(form.id) : null;
    const account = { id: previous?.id ?? `acc_${randomUUID()}`, alias, course: courseUrl(form.course),
      policy: form.policy === 'persist' ? 'persist' : 'temp' };
    if (previous && previous.policy !== account.policy &&
        (this.sessions.has(account.id) || existsSync(this.sessionPath(previous)))) {
      const state = this.session(previous);
      this.storeSession(account, state);
      if (account.policy === 'temp' && existsSync(this.sessionPath(previous))) unlinkSync(this.sessionPath(previous));
    }
    this.store.update(data => { data.accounts[account.id] = account; });
    this.onChange();
    return { id: account.id };
  }

  signOut(id) {
    this.idle(id);
    const account = this.account(id);
    if (existsSync(this.sessionPath(account))) unlinkSync(this.sessionPath(account));
    this.sessions.delete(id);
    this.onChange();
  }

  archive(id) {
    this.signOut(id);
    this.store.update(data => { data.accounts[id].archived = true; });
    this.onChange();
  }

  restore(entries) {
    for (const { account, plan, records, encrypted } of entries) {
      if (this.store.data.accounts[account.id]) continue;
      this.store.update(data => { data.accounts[account.id] = account; });
      this.store.updateCourse(account, course => {
        course.records = records;
        course.plan = { mode: 'preview', scope: plan.scope === 'selected' ? 'selected' : 'all',
          ids: Array.isArray(plan.exerciseIds) ? plan.exerciseIds : [], showBrowser: plan.showBrowser !== false };
      });
      if (encrypted && this.safeStorage.isEncryptionAvailable()) {
        try {
          const session = JSON.parse(this.safeStorage.decryptString(encrypted));
          this.storeSession(account, session.storageState ?? session.state ?? session);
        } catch {
          // History remains useful when the user must authenticate again.
        }
      }
    }
  }

  savePlan(id, settings) {
    this.idle(id);
    const account = this.account(id);
    const incoming = settings?.plan;
    if (!['preview', 'submit'].includes(incoming?.mode) || !['all', 'selected'].includes(incoming.scope) || !Array.isArray(incoming.ids)) {
      throw Error('任务配置无效。');
    }
    const allowed = new Set(this.exercisesFor(account).filter(canSelectExercise).map(exercise => exercise.id));
    const ids = [...new Set(incoming.ids)].filter(value => allowed.has(value));
    return this.store.updateCourse(account, course => {
      course.plan = { mode: incoming.mode, scope: incoming.scope, ids, showBrowser: incoming.showBrowser === true };
      course.permit = settings.permit === true;
      course.autoScan = settings.autoScan === true;
      return true;
    });
  }

  doJob(id, label, action) {
    this.idle(id);
    const controller = new AbortController();
    const job = { label, controller, done: undefined };
    job.done = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return action(controller.signal);
    }).finally(() => {
      this.jobs.delete(id);
      this.onChange();
    });
    this.jobs.set(id, job);
    this.onChange();
    return job.done;
  }

  stop(id) {
    this.jobs.get(id)?.controller.abort(Error('已请求停止。'));
  }

  async withBrowser(headless, signal, handler) {
    const browser = await launchBrowser(headless);
    const closeBrowser = () => browser.close().catch(() => {});
    signal?.addEventListener('abort', closeBrowser, { once: true });
    try {
      signal?.throwIfAborted();
      return await handler(browser);
    } finally {
      signal?.removeEventListener('abort', closeBrowser);
      await closeBrowser();
    }
  }

  useSite(account, headless, handler, signal) {
    const state = this.session(account);
    return this.withBrowser(headless, signal, async browser => {
      const context = await browser.newContext({ storageState: state });
      return handler(new WeLearnSite(context, account));
    });
  }

  async signIn(id) {
    const account = this.account(id);
    return this.doJob(id, '等待浏览器登录', signal =>
      this.withBrowser(false, signal, async browser => {
        const context = await browser.newContext();
        const page = await context.newPage();
        await page.goto(account.course, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        const deadline = Date.now() + 300_000;
        let state;
        while (Date.now() < deadline && !page.isClosed()) {
          signal.throwIfAborted();
          if (await page.locator('#mb1 a[data-toggle="collapse"]').count()) {
            state = await context.storageState();
            break;
          }
          await delay(500, undefined, { signal });
        }
        if (!state) throw Error('登录窗口已关闭或登录超时。');
        const verifyContext = await browser.newContext({ storageState: state });
        await visitCourse(await verifyContext.newPage(), account.course);
        this.storeSession(account, state);
        const course = this.store.course(account);
        if (course.autoScan && !course.firstScan) await this.scanSite(account, new WeLearnSite(verifyContext, account), signal);
        return true;
      }));
  }

  scanSite(account, site, signal) {
    return scan({ store: this.store, account, exercises: this.exercises, site, signal, onProgress: this.onChange });
  }

  scan(id) {
    const account = this.account(id);
    return this.doJob(id, '正在检测课程目录', signal => this.useSite(account, true, site => this.scanSite(account, site, signal), signal))
      .then(directory => ({ matched: directory.length }));
  }

  run(id, confirmation, { acceptance = false, exactPrompts = {}, preparedText = {}, pauseOnFailure = false } = {}) {
    const account = this.account(id);
    if (confirmation !== this.confirmation(account)) throw Error('任务配置已变化，请重新核对后开始。');
    const { plan } = this.store.course(account);
    const selected = selectedExercises(this.exercisesFor(account), plan).map(exercise => ({
      ...withPreparedText(exercise, preparedText[exercise.id]), exactPrompts: exactPrompts[exercise.id]
    }));
    if (!selected.length) throw Error('请至少选择一项可执行练习。');
    return this.doJob(id, '串行运行中', signal => this.useSite(account, !plan.showBrowser, site => runSerial({
      store: this.store, account, exercises: selected, mode: plan.mode, site, signal, onProgress: this.onChange, acceptance, pauseOnFailure
    }), signal));
  }

  async close() {
    this.closing = true;
    const pending = [...this.jobs.values()];
    for (const job of pending) job.controller.abort(Error('工作台正在关闭。'));
    await Promise.allSettled(pending.map(job => job.done));
  }
}

export const ipcError = error => Error(friendlyError(error));
