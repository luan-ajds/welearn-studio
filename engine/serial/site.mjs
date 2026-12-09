import { chromium } from 'playwright';
import { setTimeout as delay } from 'node:timers/promises';
import { courseUrl, normalize, normalizePart, normalizeTitle, OFFICIAL_ORIGIN } from '../../src/main/core.mjs';
import { alignQuestions, compoundOption, matchingPositions, optionPositions, optionText, questionSelector, wordBankPosition } from './layout.mjs';

const unitLinks = '#mb1 a[data-toggle="collapse"][href^="#collapse_"]';
const coursewareOrigin = 'https://centercourseware.sflep.com';
const submitButton = 'et-button[action="item.submit()"] button:visible';
const mediaSelector = 'video, audio, .vjs-tech';
const pickerSelector = '.optionsPicker.visible';
const matchingSelector = 'et-matching:visible';

export async function launchBrowser(headless) {
  const options = { headless, args: ['--autoplay-policy=no-user-gesture-required'] };
  try {
    return await chromium.launch({ ...options, channel: 'chrome' });
  } catch {
    return chromium.launch(options);
  }
}

export async function visitCourse(page, expected, signal, waitUntil = 'commit') {
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    try {
      const response = await page.goto(expected, { waitUntil, timeout: 25_000 });
      if (!response?.ok()) throw Error('课程目录暂时不可用。');
      try {
        if (courseUrl(page.url()) !== expected) throw Error();
      } catch {
        throw Error('会话无效或课程目录已变更，请在账号页面重新登录。');
      }
      // At commit the first unit link can exist while later exercise rows are still being parsed.
      if (waitUntil === 'commit') {
        await page.waitForFunction(() => document.readyState !== 'loading', undefined, { timeout: 18_000 });
      }
      await page.locator(unitLinks).filter({ hasText: /^\s*Unit\s+1\b/i }).first().waitFor({ timeout: 18_000 });
      return;
    } catch (error) {
      const transient = error.name === 'TimeoutError' || /net::ERR_(CONNECTION_RESET|TIMED_OUT|ABORTED)|目录暂时不可用/.test(error.message);
      if (attempt === 2 || !transient || page.isClosed()) throw error;
      await delay(1000, undefined, { signal });
    }
  }
}

export class WeLearnSite {
  constructor(context, account) {
    this.context = context;
    this.account = account;
  }

  async directory(signal) {
    signal?.throwIfAborted();
    if (!this.catalogPage || this.catalogPage.isClosed()) {
      this.catalogPage = await this.context.newPage();
    }
    try {
      await visitCourse(this.catalogPage, this.account.course, signal);
    } catch (error) {
      if (!/closed|crashed/i.test(String(error?.message ?? error))) throw error;
      await this.catalogPage.close().catch(() => {});
      this.catalogPage = await this.context.newPage();
      await visitCourse(this.catalogPage, this.account.course, signal);
    }
    const rows = await this.catalogPage.locator(unitLinks).evaluateAll(links => links.flatMap(link => {
      const unit = Number(link.textContent.match(/^\s*Unit\s+(\d+)\b/i)?.[1]);
      const panelId = link.getAttribute('href').slice(1);
      const panel = document.getElementById(panelId);
      if (!unit || !panel) return [];
      let part;
      let section;
      const rows = [];
      for (const node of panel.querySelectorAll('ul.stu_testlist > li')) {
        const label = node.querySelector(':scope > span:first-child');
        const title = label?.textContent.trim();
        const siteId = node.getAttribute('onclick')?.match(/^javascript:StartSCO\('([\w#/-]+)'\);$/)?.[1];
        if (node.classList.contains('stu_testlist_1')) {
          part = title;
          section = undefined;
        } else if (!siteId && /^(Passage|News Report)\s+[12]$/i.test(title)) {
          section = title;
        }
        if (!part || !title || !siteId || node.classList.contains('list-disabled')) continue;
        const scores = [...node.querySelectorAll(':scope > span.pull-right')].filter(span => span.style.display !== 'none')
          .map(span => span.textContent.trim().match(/^(100|\d{1,2})(\.\d+)?\s*分$/)).filter(Boolean);
        const score = scores.length === 1 ? Number(scores[0][1] + (scores[0][2] ?? '')) : undefined;
        const status = label.querySelector('.fa-check-circle-o') ? 'submitted' : label.querySelector('.fa-circle') ? 'open' : 'review';
        rows.push({ unit, panelId, part, section, title, siteId, score, state: status });
      }
      return rows;
    }));
    if (!rows.length) throw Error('课程目录未显示可核验的练习。');
    return rows;
  }

  /** Open a submitted exercise briefly and read whether the site actually scores it. */
  async probeScore(row, exercise, signal) {
    signal?.throwIfAborted();
    let isscored;
    let completion;
    let rawScore;
    const onResponse = async response => {
      if (!/Ajax\/SCO\.aspx/i.test(response.url())) return;
      try {
        const data = await response.json();
        if (data?.configs && Object.hasOwn(data.configs, 'isscored')) {
          isscored = String(data.configs.isscored).toLowerCase() !== 'false';
        }
        if (typeof data?.comment === 'string' && data.comment) {
          const cmi = JSON.parse(data.comment);
          completion = cmi?.cmi?.completion_status ?? completion;
          const raw = cmi?.cmi?.score?.raw;
          if (raw !== undefined && raw !== null && raw !== '') rawScore = Number(raw);
        }
      } catch {}
    };
    this.context.on('response', onResponse);
    try {
      const work = await this.open(row, exercise, signal);
      await delay(800, undefined, { signal });
      await work.close().catch(() => {});
    } finally {
      this.context.off('response', onResponse);
    }
    return { isscored, completion, score: Number.isFinite(rawScore) ? rawScore : undefined };
  }

  async open(row, exercise, signal) {
    signal?.throwIfAborted();
    const launcher = await this.context.newPage();
    let page;
    try {
      await visitCourse(launcher, this.account.course, signal, 'domcontentloaded');
      await launcher.waitForFunction(() => typeof window.StartSCO === 'function' &&
        typeof window.jQuery?.fn?.collapse === 'function', undefined, { timeout: 15_000 });
      const panelId = row.panelId;
      const panel = launcher.locator(`#${panelId}`);
      if (!(await panel.isVisible())) {
        await launcher.locator(`${unitLinks}[href="#${panelId}"]`).click({ timeout: 10_000 });
        await panel.waitFor({ state: 'visible', timeout: 10_000 });
      }
      const link = panel.locator(`li[onclick="javascript:StartSCO('${row.siteId}');"]`);
      if (await link.count() !== 1 || normalizeTitle(await link.locator(':scope > span:first-child').textContent()) !== normalizeTitle(exercise.title)) {
        throw Error('课件入口已变更。');
      }
      const popupPromise = launcher.waitForEvent('popup', { timeout: 20_000 }).catch(() => null);
      const navigationPromise = launcher.waitForURL(url => url.origin === OFFICIAL_ORIGIN && /\/student\/studycourse\.aspx$/i.test(url.pathname),
        { timeout: 20_000 }).then(() => launcher).catch(() => null);
      await link.locator(':scope > span:first-child').click({ timeout: 10_000 });
      page = await Promise.race([popupPromise, navigationPromise]);
      if (!page) {
        // Fallback: discover a studycourse tab opened by the site.
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline && !page) {
          signal?.throwIfAborted();
          for (const candidate of this.context.pages()) {
            try {
              if (/\/student\/studycourse\.aspx$/i.test(new URL(candidate.url()).pathname)) {
                page = candidate;
                break;
              }
            } catch {}
          }
          if (!page) await delay(200, undefined, { signal });
        }
      }
      if (!page) page = (await popupPromise) ?? (await navigationPromise);
      if (!page) throw Error('课件窗口未打开。');
      const frame = await waitForFrame(page, signal);
      const work = new Work({ frame, page, launcher, exercise, row });
      if (!(await work.matches())) throw Error('课件标题、章节或编号与任务不一致。');
      return work;
    } catch (error) {
      const child = page === launcher ? null : page;
      await child?.close().catch(() => {});
      await launcher.close().catch(() => {});
      throw error;
    }
  }
}

async function waitForFrame(page, signal) {
  const timeout = Date.now() + 25_000;
  while (Date.now() < timeout) {
    signal?.throwIfAborted();
    const frame = page.frames().find(candidate => candidate.url().startsWith(`${coursewareOrigin}/`));
    if (frame && await frame.locator('h2:visible, h3:visible').count()) return frame;
    await delay(250, undefined, { signal });
  }
  throw Error('等待课件加载超时。');
}

class Work {
  constructor({ frame, page, launcher, exercise, row }) {
    Object.assign(this, { frame, page, launcher, exercise, row, openedAt: Date.now() });
  }

  /** Keep the page on screen for at least `minimum` milliseconds before anything is submitted. */
  async hold(minimum) {
    const left = this.openedAt + minimum - Date.now();
    if (left > 0) await delay(left);
  }

  async matches() {
    const path = new URL(this.page.url());
    if (path.origin !== OFFICIAL_ORIGIN || !/\/student\/studycourse\.aspx$/i.test(path.pathname)) return false;
    const courseHeading = await this.frame.locator('h1').allTextContents();
    if (!courseHeading.some(title => /全新版大学英语\s*《?视听说教程》?\s*2\b/.test(normalize(title)))) return false;
    const heading = await this.frame.locator('h2:visible, h3:visible').allTextContents();
    if (heading.filter(title => normalizeTitle(title) === normalizeTitle(this.exercise.title)).length !== 1) return false;
    const scope = await this.frame.locator('body').evaluate((body, unit) =>
      body.innerText.split('\n').find(line => new RegExp(`^Unit ${unit}\\b`).test(line.trim()) && line.includes('/')),
    this.exercise.unit);
    if (!scope || normalizePart(scope.split('/')[1]) !== normalizePart(this.exercise.part)) return false;
    const hash = new URL(this.frame.url()).hash.split('?')[0];
    if (this.exercise.material || this.exercise.items?.[0]?.kind === 'matching') return hash === this.exercise.route && (!this.exercise.section ||
      normalize(scope.split('/')[2]) === normalize(this.exercise.section));
    const ids = await this.frame.locator(questionSelector).evaluateAll(elements =>
      elements.map(element => element.id).filter(Boolean));
    if (this.row.siteId.startsWith('ITEM-')) {
      const prefix = `u${this.row.siteId.slice(5).toLowerCase()}_`;
      if (ids.length) return ids.every(id => id.toLowerCase().startsWith(prefix));
    }
    return hash === this.exercise.route;
  }

  async isOpen() {
    const button = this.frame.locator(submitButton);
    return await button.count() === 1 && normalize(await button.innerText()) === 'submit';
  }

  async study(signal) {
    if (!(await this.matches()) || await this.frame.locator(submitButton).count()) {
      throw Error('资料页身份或控件状态发生变化。');
    }
    await this.page.bringToFront();
    const started = Date.now();
    // 资料页只有真正播放页内音频，站点才会累计学习用时；仅挂机等待会被记为 00:00。
    const playing = this.playMedia(signal).catch(() => {});
    try {
      for (let second = 0; second < 16; second++) {
        await delay(1000, undefined, { signal });
        if (await this.frame.locator('body').evaluate(body => body.ownerDocument.visibilityState) !== 'visible' ||
            !(await this.matches())) throw Error('资料页未持续显示，已停止计时。');
      }
      const left = 15_000 - (Date.now() - started);
      if (left > 0) await delay(left, undefined, { signal });
    } finally {
      await this.pauseMedia();
      await playing;
    }
  }

  async playMedia(signal) {
    for (const player of await this.frame.locator(mediaSelector).all()) {
      signal?.throwIfAborted();
      const ready = await player.evaluate(element => element instanceof HTMLMediaElement &&
        Boolean(element.currentSrc || element.src || element.querySelector?.('source'))).catch(() => false);
      if (!ready) continue;
      await player.evaluate(async element => {
        element.playbackRate = 1;
        await element.play();
      }).catch(() => {});
    }
  }

  async pauseMedia() {
    await this.frame.locator('video, audio').evaluateAll(elements => elements.forEach(element => {
      try { element.pause(); } catch {}
    })).catch(() => {});
  }

  async checkAnswers() {
    const button = this.frame.locator(submitButton);
    if (await button.count() !== 1 || !(await button.isEnabled())) throw Error('填答后提交控件仍不可用。');
    if (this.exercise.preparedPrompts) return undefined;
    const rate = this.frame.getByText(/^正确率\s*[：:]\s*\d+(?:\.\d+)?\s*%$/).filter({ visible: true });
    const scores = (await rate.allTextContents()).map(text => Number(text.match(/\d+(?:\.\d+)?/)?.[0]));
    if (scores.length) {
      const incorrect = scores.find(score => score !== 100);
      if (incorrect !== undefined) throw Error(`课件即时正确率为 ${incorrect}%，需核对答题控件或答案。`);
      return 100;
    }
    if (this.exercise.items[0]?.kind === 'matching') {
      if (!(await this.verifyMatching())) throw Error('课件上的连线回读不符。');
      return undefined;
    }

    // Some video worksheets give feedback on every blank without displaying a total.
    if (this.inputs?.length && this.inputs.every(({ blank }) => blank)) {
      const marked = await Promise.all(this.inputs.map(({ blank }) => blank.evaluate(el =>
        el.closest('.wrapper')?.classList.contains('correct') === true)));
      const correct = marked.filter(Boolean).length;
      if (correct === marked.length) return 100;
      if (correct > 0) throw Error(`课件标记 ${correct} / ${marked.length} 个空正确，需核对答案。`);
    }
    return undefined;
  }

  async play(signal, onProgress = () => {}) {
    const media = await this.frame.locator(mediaSelector).all();
    let played = 0;
    for (const player of media) {
      signal?.throwIfAborted();
      const ready = await player.evaluate(element => {
        if (!(element instanceof HTMLMediaElement)) return false;
        return Boolean(element.currentSrc || element.src || element.querySelector?.('source'));
      }).catch(() => false);
      if (!ready) continue;
      await player.evaluate(async element => {
        if (!(element instanceof HTMLMediaElement)) throw Error('播放器不可识别。');
        element.pause();
        element.currentTime = 0;
        await new Promise(resolve => {
          const done = () => { element.removeEventListener('seeked', done); resolve(); };
          element.addEventListener('seeked', done);
          setTimeout(done, 1200);
        });
        element.playbackRate = 1;
        element.weLearnStudioEnd = null;
        const markEnd = event => {
          if (event.isTrusted && (element.ended || element.currentTime >= element.duration - 0.25)) {
            element.weLearnStudioEnd = { time: element.currentTime, speed: element.playbackRate };
          }
        };
        element.addEventListener('ended', markEnd, { capture: true });
        element.addEventListener('pause', markEnd, { capture: true });
        await Promise.race([element.play(), new Promise((_, reject) => setTimeout(() => reject(Error('媒体开始播放超时。')), 15000))]);
      });
      const start = await mediaProgress(player);
      const at = performance.now();
      let progressAt = at;
      let reportedAt = at;
      let previous = start.time;
      if (!Number.isFinite(start.duration) || start.duration <= 0 || start.time > 1 || start.speed !== 1) {
        throw Error('媒体未从片首开始播放。');
      }
      onProgress(played + 1, 0, start.duration);
      for (;;) {
        await delay(400, undefined, { signal });
        const current = await mediaProgress(player);
        const now = performance.now();
        if (current.error) throw Error('播放器报告媒体错误。');
        const expectedMax = (now - at) / 1000 + start.time + 1.5;
        if (current.end) {
          if (current.end.speed !== 1 || current.end.time < start.duration - 0.5 ||
              current.end.time > expectedMax) throw Error('媒体未完整播放。');
          break;
        }
        if (current.time < previous - 0.25 || current.time > expectedMax) {
          throw Error(`媒体播放进度异常（${previous.toFixed(2)} → ${current.time.toFixed(2)} 秒）。`);
        }
        if (current.speed !== 1) throw Error(`媒体播放速率变为 ${current.speed} 倍（第 ${current.time.toFixed(2)} 秒）。`);
        if (now - reportedAt >= 15000) {
          onProgress(played + 1, current.time, start.duration);
          reportedAt = now;
        }
        if (current.time > previous) progressAt = now;
        if (now - progressAt > 30_000) throw Error('媒体播放停滞。');
        previous = current.time;
      }
      played += 1;
    }
    if (!played && (this.exercise.requiresMedia || await this.frame.locator('et-audio:visible, et-video:visible').count())) {
      throw Error('课件显示播放器，但未找到可播放的媒体。');
    }
  }

  async closePicker() {
    const picker = this.frame.locator(pickerSelector);
    if (!(await picker.count())) return;
    const close = picker.locator('a.close:visible');
    if (await close.count() !== 1) throw Error('词库弹窗无法唯一关闭。');
    await close.click({ timeout: 3000 });
    await picker.waitFor({ state: 'hidden', timeout: 3000 });
  }

  async fill(signal) {
    if (this.exercise.items[0]?.kind === 'matching') {
      await this.fillMatching(signal);
      return;
    }
    if (!(await this.matchesPreparedPrompts())) throw Error('课件上的主观题题面与已拟作答不符。');
    const groups = this.frame.locator(questionSelector).filter({ visible: true });
    const observed = await groups.evaluateAll(elements => elements.flatMap((row, index) => {
      if (row.localName === 'et-blank' && row.closest('et-multi-blank')) return [];
      return [{ index, no: Number(row.getAttribute('et-index')), kind: row.localName.slice(3),
        slots: row.querySelectorAll('et-blank').length }];
    }));
    const plan = alignQuestions(this.exercise.items, observed);
    this.inputs = [];
    for (const [index, item] of plan.entries()) {
      signal?.throwIfAborted();
      const observedRow = observed[index];
      const row = groups.nth(observedRow.index);
      try {
        if (this.exercise.preparedPrompts && (observedRow.kind !== 'blank' ||
            await row.locator('textarea:visible').count() !== 1)) {
          throw Error('主观题没有显示唯一的文字输入框。');
        }
        if (observedRow.kind === 'multi-blank') {
          const slots = row.locator('et-blank:visible');
          if (await slots.count() !== item.answers.length) throw Error('组合填空的可见空格数量不一致。');
          for (const position of item.answers.keys()) {
            if (await slots.nth(position).getAttribute('et-index') !== String(position + 1)) throw Error('组合填空的顺序未确认。');
          }
          if (!(await this.fillCompoundPicker(slots, item.answers))) {
            for (const [position, answer] of item.answers.entries()) await this.fillBlank(slots.nth(position), answer);
          }
        } else if (item.kind === 'blank') {
          await this.fillBlank(row, item.answers[0]);
        } else {
          await this.choose(row, item);
        }
      } catch (error) {
        throw Error(`第 ${item.no} 题：${String(error.message).split('\n')[0]}`, { cause: error });
      }
    }
    await this.closePicker();
    this.inputCount = plan.reduce((count, item) => count + (item.kind === 'blank' ? item.answers.length : 1), 0);
    if (!(await this.verify())) throw Error('填写回读与答案包不一致。');
  }

  async matchingLayout() {
    const control = this.frame.locator(matchingSelector);
    if (await control.count() !== 1 || await control.getAttribute('et-index') !== String(this.exercise.items[0].no) ||
        await this.frame.locator(questionSelector).count()) throw Error('连线题的题号或控件数量不符。');
    const circles = column => control.locator(`svg g.circles circle[data-circle="${column}"]:visible`);
    await circles('A').first().waitFor({ timeout: 10_000 });
    await circles('B').first().waitFor({ timeout: 10_000 });
    const data = await control.evaluate(element => {
      const headings = column => [...element.querySelectorAll(`ol[column-${column.toLowerCase()}] > li`)]
        .filter(node => node.getClientRects().length).map(node => node.textContent);
      const anchors = column => [...element.querySelectorAll(`svg g.circles circle[data-circle="${column}"]`)]
        .filter(node => node.getClientRects().length)
        .map(node => ({ index: Number(node.dataset.index), x: node.cx.baseVal.value, y: node.cy.baseVal.value }));
      const identify = (rows, x, y) => rows.find(row => Math.abs(row.x - x) < 0.5 && Math.abs(row.y - y) < 0.5)?.index;
      const left = anchors('A');
      const right = anchors('B');
      const drawn = [...element.querySelectorAll('svg g.answers line')].filter(line => line.getClientRects().length)
        .map(line => ({
          from: identify(left, line.x1.baseVal.value, line.y1.baseVal.value),
          to: identify(right, line.x2.baseVal.value, line.y2.baseVal.value),
          incorrect: line.classList.contains('incorrect')
        }));
      return { labels: [headings('A'), headings('B')], anchors: [left, right], drawn };
    });
    const pairs = this.exercise.items[0].pairs;
    if (data.anchors.some(rows => rows.length !== pairs.length || rows.some((row, index) => row.index !== index))) {
      throw Error('课件未显示完整的连线端点。');
    }
    return { control, expected: matchingPositions(...data.labels, pairs), drawn: data.drawn };
  }

  async fillMatching(signal) {
    const { control, expected, drawn } = await this.matchingLayout();
    if (new Set(drawn.map(line => line.from)).size !== drawn.length ||
        drawn.some(line => line.incorrect || !expected.some(([from, to]) => from === line.from && to === line.to))) {
      throw Error('课件已有不同的连线，无法安全接续。');
    }
    for (const [from, to] of expected) {
      signal?.throwIfAborted();
      if (drawn.some(line => line.from === from)) continue;
      await control.locator(`circle[data-circle="A"][data-index="${from}"]:visible`).click({ timeout: 5000 });
      await control.locator(`circle[data-circle="B"][data-index="${to}"]:visible`).click({ timeout: 5000 });
    }
    if (!(await this.verifyMatching())) throw Error('连线后的页面回读不符。');
  }

  async verifyMatching() {
    const { expected, drawn } = await this.matchingLayout();
    return drawn.length === expected.length && expected.every(([from, to]) =>
      drawn.some(line => !line.incorrect && line.from === from && line.to === to));
  }

  async fillBlank(row, answer) {
    await this.closePicker();
    const input = row.locator('input:not([type=hidden]):visible, textarea:visible, [contenteditable=true]:visible');
    if (await input.count() === 1 && await input.isEditable()) {
      await input.fill(answer);
      this.inputs.push({ input, answer });
      return;
    }
    const blank = row.locator('span.blank:visible');
    if (await blank.count() !== 1) throw Error('填空控件无法唯一匹配。');
    let selectedOption;
    if (optionText(await blank.textContent()) !== optionText(answer)) {
      await blank.click({ timeout: 5_000 });
      const picker = this.frame.locator(pickerSelector);
      if (await picker.count() === 1) {
        const options = picker.locator('li:visible');
        const values = await options.allTextContents();
        const labels = await options.evaluateAll(elements => elements.map(element => element.getAttribute('option') ?? ''));
        const position = wordBankPosition(values, labels, answer);
        await options.nth(position).click({ timeout: 5_000 });
        selectedOption = values[position];
      } else {
        const editor = row.locator('input:not([type=hidden]):visible, textarea:visible, [contenteditable=true]:visible');
        if (await editor.count() === 1 && await editor.isEditable()) {
          await editor.fill(answer);
          await editor.press('Tab');
        } else {
          await blank.press('Control+a');
          await blank.press('Backspace');
          await blank.pressSequentially(answer);
        }
      }
    }
    this.inputs.push({ blank, answer, selectedOption });
  }

  async fillCompoundPicker(slots, answers) {
    if (answers.length < 2) return false;
    const first = slots.first();
    const blank = first.locator('span.blank:visible');
    if (await blank.count() !== 1 ||
        await first.locator('input:not([type=hidden]):visible, textarea:visible, [contenteditable=true]:visible').count()) return false;
    await this.closePicker();
    await blank.click({ timeout: 5000 });
    const picker = this.frame.locator(pickerSelector);
    const options = picker.locator('li:visible');
    const position = await picker.count() === 1 ? compoundOption(await options.allTextContents(), answers) : undefined;
    if (position === undefined) {
      await this.closePicker();
      return false;
    }
    await options.nth(position).click({ timeout: 5000 });
    for (const [index, answer] of answers.entries()) {
      const field = slots.nth(index).locator('span.blank:visible');
      if (await field.count() !== 1 || normalize(await field.textContent()) !== normalize(answer)) {
        throw Error('复合词组未按顺序填入全部空格。');
      }
      this.inputs.push({ blank: field, answer });
    }
    return true;
  }

  async choose(row, item) {
    const choices = item.kind === 'tof' ? row.locator('.controls > span:visible') :
      row.locator('ol > li:visible, [ng-click^="choice.select("]:visible');
    const values = await choices.allTextContents();
    const desired = optionPositions(values, item.answers);
    const initial = await selectedOptions(choices);
    for (const index of initial.filter(index => !desired.includes(index))) {
      if (desired.length > 1) await choices.nth(index).click();
    }
    for (const index of desired.filter(index => !initial.includes(index))) await choices.nth(index).click();
    this.inputs.push({ choices, desired, answers: desired.map(position => values[position]) });
  }

  async verify() {
    if (this.exercise.items[0]?.kind === 'matching') return await this.matches() && await this.verifyMatching();
    if (!this.inputCount || this.inputs?.length !== this.inputCount || !(await this.matches()) || !(await this.matchesPreparedPrompts())) return false;
    if (this.exercise.exactPrompts) {
      const observed = await this.frame.locator('et-tof:visible .wrapper > div[ng-transclude]').allTextContents();
      if (observed.length !== this.exercise.exactPrompts.length ||
          observed.some((prompt, i) => normalize(prompt) !== normalize(this.exercise.exactPrompts[i]))) return false;
    }
    for (const { input, blank, choices, desired, answers, answer, selectedOption } of this.inputs) {
      if (blank) {
        const value = (await blank.textContent().catch(() => '')) ?? '';
        if (normalize(value) !== normalize(answer) &&
            (selectedOption === undefined || optionText(value) !== optionText(selectedOption))) return false;
        continue;
      }
      if (input) {
        const value = await input.evaluate(element => element.isContentEditable ? element.textContent : element.value);
        if (normalize(value) !== normalize(answer)) return false;
        continue;
      }
      const selected = await selectedOptions(choices);
      const values = await choices.allTextContents();
      if (selected.length !== desired.length || desired.some((position, index) => !selected.includes(position) ||
          optionText(values[position]) !== optionText(answers[index]))) return false;
    }
    return true;
  }

  async matchesPreparedPrompts() {
    if (!this.exercise.preparedPrompts) return true;
    const body = normalize(await this.frame.locator('body').innerText());
    let offset = 0;
    return this.exercise.preparedPrompts.every(prompt => {
      const text = normalize(prompt);
      const found = body.indexOf(text, offset);
      if (found === -1) return false;
      offset = found + text.length;
      return true;
    });
  }

  async submit() {
    const button = this.frame.locator(submitButton);
    if (await button.count() !== 1 || !(await button.isEnabled()) || !(await this.isOpen()) || !(await this.verify())) {
      throw Error('提交控件状态已变化。');
    }
    const confirm = async dialog => {
      if (dialog.type() === 'confirm' && /\bsubmit\b|提交/i.test(dialog.message())) await dialog.accept();
      else await dialog.dismiss();
    };
    this.page.on('dialog', confirm);
    try {
      await button.click({ timeout: 5_000 });
      const popup = this.frame.getByRole('dialog').filter({ hasText: /\bsubmit\b|提交/i }).filter({ visible: true });
      if (await popup.count() === 1) {
        const yes = popup.getByRole('button', { name: /^(OK|Yes|Confirm|Submit|确定|确认|提交)$/i });
        if (await yes.count() === 1) await yes.click({ timeout: 3_000 });
      }
      await button.waitFor({ state: 'hidden', timeout: 12_000 }).catch(() => {});
    } finally {
      this.page.off('dialog', confirm);
    }
    // The course directory provides the persisted score, including a genuine zero.
    return undefined;
  }

  async close() {
    if (this.page !== this.launcher) await this.page.close().catch(() => {});
    if (!this.launcher.isClosed()) await this.launcher.close();
  }
}

function selectedOptions(choices) {
  return choices.evaluateAll(elements => elements.flatMap((el, index) => el.classList.contains('chosen') ||
    el.classList.contains('selected') || el.getAttribute('aria-checked') === 'true' ||
    el.matches('input:checked') || el.querySelector('input:checked') ? [index] : []));
}

function mediaProgress(player) {
  return player.evaluate(element => ({ duration: element.duration, time: element.currentTime,
    speed: element.playbackRate, end: element.weLearnStudioEnd, error: Boolean(element.error) }));
}
