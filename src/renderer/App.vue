<script>
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { canSelectExercise, exerciseHint, exerciseStatus, exerciseType, exerciseTypeLabels, filterExercises, selectedExercises } from '../shared/selection.mjs';

const statuses = { complete: '已完成', open: '未完成', review: '待核验', submitted: '已提交待出分', queued: '排队', skipped: '已跳过',
  studying: '浏览资料', studied: '已学习', manual: '手动作答', unscored: '已完成（不计分）',
  preparing: '打开练习', playing: '播放媒体', filling: '填写答案', previewed: '预览完成', submitting: '提交核分',
  scored: '已核分', limited: '超出上限', stopped: '已停止', running: '运行中', done: '已结束', halted: '已中止', failed: '失败' };
const freshAccount = () => ({ alias: '', course: '', policy: 'temp' });

export default {
  setup() {
    const api = window.studio;
    const view = ref('plan');
    const data = ref({ accounts: [], exercises: [], runs: [] });
    const filters = ref({ unit: '', part: '', kind: '', status: '', query: '' });
    const accountForm = ref(freshAccount());
    const draft = ref(null);
    const notice = ref('');
    const working = ref(false);
    const switching = ref(false);
    const modal = ref(false);
    const accountId = computed(() => data.value.account ?? '');
    const current = computed(() => data.value.accounts.find(account => account.id === accountId.value));
    const all = computed(() => data.value.exercises);
    const displayed = computed(() => filterExercises(all.value, data.value.course?.records ?? {}, filters.value));
    const unitOptions = computed(() => [...new Set(all.value.map(exercise => exercise.unit))]);
    const partOptions = computed(() => [...new Set(all.value.map(exercise => exercise.part))]);
    const typeOptions = computed(() => Object.entries(exerciseTypeLabels)
      .filter(([kind]) => all.value.some(exercise => exerciseType(exercise) === kind)));
    const selectableVisible = computed(() => displayed.value.filter(canSelectExercise));
    const selected = computed(() => draft.value ? selectedExercises(all.value, draft.value.plan) : []);
    const selectedIds = computed(() => new Set(selected.value.map(exercise => exercise.id)));
    const visibleSelected = computed(() => displayed.value.filter(exercise => selectedIds.value.has(exercise.id)).length);
    const hiddenSelected = computed(() => selected.value.length - visibleSelected.value);
    const courseCounts = computed(() => {
      const counts = { complete: 0, open: 0, review: 0, submitted: 0 };
      for (const exercise of all.value) counts[exerciseStatus(exercise, data.value.course?.records)]++;
      return counts;
    });
    const history = computed(() => data.value.runs);
    const saved = computed(() => draft.value && data.value.course &&
      JSON.stringify(draft.value) === JSON.stringify(toDraft(data.value.course)));
    const launchable = computed(() => !data.value.readOnly && saved.value && selected.value.length && current.value?.signedIn && !working.value && !switching.value && !data.value.busy &&
      (draft.value.plan.mode === 'preview' || draft.value.permit));

    function toDraft(course) {
      return JSON.parse(JSON.stringify({ plan: course.plan, permit: course.permit, autoScan: course.autoScan }));
    }

    let refreshVersion = 0;
    let requestedAccount = '';
    let resetDraft = false;
    async function refresh({ account = requestedAccount, reset = false } = {}) {
      requestedAccount = account;
      resetDraft ||= reset;
      const request = ++refreshVersion;
      try {
        const result = await api.snapshot(account);
        if (request !== refreshVersion) return;
        const nextAccount = result.accounts.find(item => item.id === result.account);
        if (result.readOnly && !data.value.readOnly) view.value = 'run';
        if (resetDraft || result.account !== accountId.value || nextAccount?.course !== current.value?.course) {
          draft.value = result.course ? toDraft(result.course) : null;
          modal.value = false;
        }
        requestedAccount = result.account;
        resetDraft = false;
        data.value = result;
      } finally {
        if (request === refreshVersion) {
          requestedAccount = accountId.value;
          switching.value = false;
        }
      }
    }

    async function perform(action, complete = '', reset = false) {
      working.value = true;
      notice.value = '';
      try {
        const result = await action();
        notice.value = complete || result?.note || '';
        await refresh({ reset });
        return result;
      } catch (error) {
        notice.value = error.message.replace(/^Error invoking remote method '[^']+': Error: /, '');
      } finally {
        working.value = false;
      }
    }

    async function switchAccount(event) {
      switching.value = true;
      notice.value = '';
      modal.value = false;
      try {
        await refresh({ account: event.target.value, reset: true });
      } catch (error) {
        notice.value = error.message;
      }
    }

    async function saveAccount() {
      const result = await perform(() => api.saveAccount({ ...accountForm.value }), '账号已保存');
      if (!result) return;
      accountForm.value = freshAccount();
      await refresh({ account: result.id, reset: true });
    }

    function selectVisible(only) {
      const visibleIds = new Set(selectableVisible.value.map(row => row.id));
      const ids = only ? [...visibleIds] : [...selectedIds.value].filter(id => !visibleIds.has(id));
      draft.value.plan.scope = 'selected';
      draft.value.plan.ids = ids;
    }

    function selectExercise(exercise, enabled) {
      if (!canSelectExercise(exercise)) return;
      const ids = new Set(selectedIds.value);
      if (enabled) ids.add(exercise.id);
      else ids.delete(exercise.id);
      draft.value.plan.scope = 'selected';
      draft.value.plan.ids = [...ids];
    }

    function savePlan() {
      return perform(() => api.savePlan(accountId.value, JSON.parse(JSON.stringify(draft.value))), '任务配置已保存', true);
    }

    async function start() {
      const id = accountId.value;
      const confirmation = data.value.confirmation;
      modal.value = false;
      view.value = 'run';
      notice.value = '';
      try {
        const run = await api.start(id, confirmation);
        if (accountId.value === id) notice.value = run?.note ?? '';
        await refresh();
      } catch (error) {
        if (accountId.value === id) notice.value = error.message.replace(/^Error invoking remote method '[^']+': Error: /, '');
      }
    }

    async function ops(target, action) {
      const names = { stop: '已请求停止', cancel: '已请求取消' };
      const label = target === 'all' ? '全部账号' : target;
      await perform(() => api.ops(target, action), `${names[action]}：${label}`);
    }

    let unsubscribe;
    onMounted(() => {
      unsubscribe = api.onChange(() => refresh().catch(error => { notice.value = error.message; }));
      refresh().catch(error => { notice.value = error.message; });
    });
    onUnmounted(() => unsubscribe?.());

    return { view, accountId, data, filters, accountForm, draft, notice, working, switching, modal, current,
      displayed, all, unitOptions, partOptions, typeOptions, selectableVisible, selected, selectedIds, visibleSelected, hiddenSelected, courseCounts,
      history, saved, launchable, statuses, switchAccount, saveAccount,
      selectVisible, selectExercise, savePlan, start, ops, perform, api, freshAccount, exerciseStatus, canSelectExercise, exerciseHint };
  }
};
</script>

<template>
    <div class="app-shell">
      <aside class="sidebar">
        <div class="brand"><span class="mark" aria-hidden="true"><i></i><i></i><i></i></span><div>WeLearn Studio<small>课程工作台</small></div></div>
        <nav aria-label="主导航">
          <button :class="{active: view==='plan'}" @click="view='plan'"><span aria-hidden="true">▤</span>任务配置</button>
          <button :class="{active: view==='run'}" @click="view='run'"><span aria-hidden="true">▷</span>运行台</button>
          <button :class="{active: view==='accounts'}" @click="view='accounts'"><span aria-hidden="true">◎</span>账号与会话</button>
        </nav>
        <div class="sidebar-foot">每个账号串行执行</div>
      </aside>
      <main>
        <header class="topbar">
          <h1>{{ {plan:'任务配置', run:'运行台', accounts:'账号与会话'}[view] }}</h1>
          <label v-if="data.accounts.length" class="account-select">课程账号
            <select :value="accountId" :disabled="switching || working" @change="switchAccount"><option v-for="item in data.accounts" :key="item.id" :value="item.id">{{ item.alias }}</option></select>
          </label>
        </header>
        <div v-if="data.readOnly" class="notice" role="status">
          {{ data.workerActive ? '后台批次监视中 · 此窗口可关闭，队列会继续运行' : '后台进程已退出 · 可从桌面快捷方式打开工作台' }}
        </div>
        <div v-if="notice" class="notice" role="status">{{ notice }}</div>

        <div v-if="switching" class="panel" role="status">正在读取所选账号的课程</div>
        <section v-else-if="view === 'accounts'" class="panel">
          <h2>{{ data.readOnly ? '课程账号' : accountForm.id ? '编辑账号' : '添加账号' }}</h2>
          <form v-if="!data.readOnly" class="account-form" @submit.prevent="saveAccount">
            <label>账号别名<input v-model.trim="accountForm.alias" required maxlength="60" placeholder="例如 我的课程"></label>
            <label class="course-field">课程目录链接<input v-model.trim="accountForm.course" type="url" required placeholder="https://welearn.sflep.com/student/course_info.aspx?cid=…"></label>
            <label>会话保存方式<select v-model="accountForm.policy"><option value="temp">本次应用有效</option><option value="persist">Windows 加密保存</option></select></label>
            <div class="actions"><button type="submit" class="primary" :disabled="working || data.busy">保存账号</button><button v-if="accountForm.id" type="button" @click="accountForm=freshAccount()">取消编辑</button></div>
          </form>
          <div v-for="item in data.accounts" :key="item.id" class="account-row">
            <div><strong>{{ item.alias }}</strong><small>{{ item.course }}</small></div>
            <span class="pill" :class="item.signedIn?'complete':'review'">{{ item.signedIn?'会话已保存':'待登录' }}</span>
            <template v-if="!data.readOnly">
              <button @click="accountForm={...item}" :disabled="!!item.busy">编辑</button>
              <button v-if="item.signedIn" @click="perform(()=>api.signOut(item.id), '会话已清除')" :disabled="!!item.busy">移除会话</button>
              <button v-else @click="perform(()=>api.signIn(item.id), '已验证课程会话')" :disabled="working || !!item.busy">浏览器登录</button>
              <button @click="perform(()=>api.archive(item.id), '账号已归档', true)" :disabled="!!item.busy">归档</button>
            </template>
          </div>
        </section>

        <section v-else-if="!current" class="panel empty">
          <h2>添加课程账号</h2><p>登录 WE Learn 后即可检测练习状态。</p><button class="primary" @click="view='accounts'">添加账号</button>
        </section>

        <template v-else-if="view === 'plan' && draft">
          <section v-if="!data.readOnly" class="panel settings">
            <div class="field-group">
              <label>执行方式<select v-model="draft.plan.mode"><option value="preview">预览</option><option value="submit">正式提交</option></select></label>
              <label>执行范围<select v-model="draft.plan.scope"><option value="all">全部可执行练习</option><option value="selected">手动选择</option></select></label>
              <label class="check"><input type="checkbox" v-model="draft.plan.showBrowser">显示浏览器</label>
              <label class="check"><input type="checkbox" v-model="draft.autoScan">首次登录自动检测</label>
              <label class="check"><input type="checkbox" v-model="draft.permit">允许本站课程提交</label>
            </div>
            <div class="actions"><button @click="savePlan" :disabled="saved || working || data.busy">保存配置</button><button class="primary" @click="modal=true" :disabled="!launchable">核对并运行</button></div>
          </section>
          <section class="panel worksheet">
            <div class="section-head"><div><h2>练习列表</h2><small>{{ current.alias }} · {{ data.course.lastScan ? '最近检测 ' + new Date(data.course.lastScan).toLocaleString('zh-CN') : '等待首次检测' }}</small></div>
              <button v-if="!data.readOnly" :disabled="working || data.busy || !current.signedIn" @click="perform(()=>api.scan(accountId), '检测已完成')">重新检测</button></div>
            <p class="course-count">{{ data.course.catalog ? '站点目录' : '本地练习清单' }} {{ all.length }} 项 · 已完成 {{ courseCounts.complete }} 项 · 未完成 {{ courseCounts.open }} 项<template v-if="courseCounts.submitted"> · 待出分 {{ courseCounts.submitted }} 项</template><template v-if="courseCounts.review"> · 待核验 {{ courseCounts.review }} 项</template></p>
            <div class="filters">
              <input v-model="filters.query" type="search" placeholder="搜索练习名称、章节" aria-label="搜索练习">
              <select v-model="filters.unit" aria-label="筛选单元"><option value="">所有单元</option><option v-for="unit in unitOptions" :value="unit">Unit {{ unit }}</option></select>
              <select v-model="filters.part" aria-label="筛选章节"><option value="">所有章节</option><option v-for="part in partOptions" :value="part">{{ part }}</option></select>
              <select v-model="filters.status" aria-label="筛选状态"><option value="">所有状态</option><option v-for="state in ['open','complete','submitted','review']" :value="state">{{ statuses[state] }}</option></select>
              <select v-model="filters.kind" aria-label="筛选类型"><option value="">所有类型</option><option v-for="[type, label] in typeOptions" :value="type">{{ label }}</option></select>
            </div>
            <div class="filter-foot">
              <span aria-live="polite">显示 {{ displayed.length }} 项 · 当前勾选 {{ visibleSelected }} 项 · 执行选中 {{ selected.length }} 项<template v-if="hiddenSelected">（含筛选外 {{ hiddenSelected }} 项）</template></span>
              <button v-if="!data.readOnly" @click="selectVisible(true)" :disabled="!selectableVisible.length">仅选当前结果</button>
              <button v-if="!data.readOnly" @click="selectVisible(false)" :disabled="!visibleSelected">取消当前勾选</button>
            </div>
            <div class="table-wrap"><table><thead><tr><th aria-label="选择"></th><th>练习</th><th>章节</th><th>状态</th><th>站点成绩</th></tr></thead>
            <tbody>
              <tr v-for="item in displayed" :key="item.id">
                <td><input type="checkbox" :aria-label="'选择 '+item.title+(item.section?' '+item.section:'')" :checked="selectedIds.has(item.id)" :disabled="data.readOnly || !canSelectExercise(item)" @change="selectExercise(item,$event.target.checked)"></td>
                <td>{{ item.title }}<small v-if="exerciseHint(item)">{{ exerciseHint(item) }}</small></td>
                <td>Unit {{ item.unit }} · {{ item.part }}<small v-if="item.section">{{ item.section }}</small></td>
                <td><span class="pill" :class="exerciseStatus(item, data.course?.records)">{{ statuses[exerciseStatus(item, data.course?.records)] }}</span></td>
                <td>{{ data.course?.records?.[item.id]?.score ?? (item.material || data.course?.records?.[item.id]?.unscored ? '不计分' : '—') }}</td>
              </tr>
            </tbody></table>
            <p v-if="!displayed.length" class="empty-row">没有符合筛选条件的练习</p></div>
          </section>
        </template>

        <section v-else class="panel">
          <template v-if="data.background?.length">
            <div class="section-head">
              <h2>后台任务进度</h2>
              <div v-if="data.readOnly && data.workerActive" class="actions">
                <button @click="ops('all', 'stop')" :disabled="working" aria-label="全部停止">全部停止</button>
                <button class="danger" @click="ops('all', 'cancel')" :disabled="working" aria-label="全部取消">全部取消</button>
              </div>
            </div>
            <table class="background-table" aria-label="后台任务进度">
              <thead><tr><th>账号</th><th>状态</th><th>站点已确认</th><th>当前练习</th><th v-if="data.readOnly">操作</th></tr></thead>
              <tbody>
                <tr v-for="job in data.background" :key="job.id">
                  <td>{{ job.alias }}</td>
                  <td>{{ job.state }}<small v-if="job.note">{{ job.note }}</small></td>
                  <td>{{ job.total === undefined ? '待核对' : job.done + ' / ' + job.total }}
                    <small v-if="job.total !== undefined">{{ job.fullScore }} 道满分 · {{ job.studied }} 项资料 · {{ job.unscored }} 项不计分<template v-if="job.otherScored"> · {{ job.otherScored }} 道非满分</template></small>
                    <small v-if="job.excluded !== undefined">{{ job.excluded }} 项未入队</small>
                  </td>
                  <td v-if="job.current">Unit {{ job.current.unit }} · {{ job.current.part }} · {{ job.current.title }}<small>{{ job.current.note || statuses[job.current.state] }}</small></td>
                  <td v-else>—</td>
                  <td v-if="data.readOnly" class="ops-cell">
                    <div class="ops-actions">
                      <button @click="ops(job.alias, 'stop')" :disabled="working || !data.workerActive || job.phase === 'finished' || job.phase === 'cancelled'" :aria-label="'停止 ' + job.alias">停止</button>
                      <button class="danger" @click="ops(job.alias, 'cancel')" :disabled="working || !data.workerActive || job.phase === 'finished' || job.phase === 'cancelled'" :aria-label="'取消 ' + job.alias">取消</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
            <p v-if="data.readOnly" class="hint">停止＝结束该账号本次队列，稍后可恢复；取消＝放弃该账号剩余队列，不再自动继续。</p>
          </template>
          <div class="section-head">
            <div><h2>运行记录</h2><small v-for="item in data.accounts.filter(account => account.busy)" :key="item.id">{{ item.alias }} · {{ item.busy }}</small></div>
            <button v-if="data.busy" @click="api.stop(accountId)">停止当前账号</button>
          </div>
          <div v-if="!history.length" class="empty-row">当前账号还没有运行记录</div>
          <details v-for="(run,index) in history" :key="run.id" :open="index===0">
            <summary>{{ new Date(run.start).toLocaleString('zh-CN') }} · {{ run.mode==='submit'?'正式提交':'预览' }} · {{ statuses[run.state] }} <small>{{ run.note }}</small></summary>
            <table><thead><tr><th>练习</th><th>结果</th><th>成绩</th></tr></thead><tbody><tr v-for="item in run.items" :key="item.id"><td>Unit {{ item.unit }} · {{ item.part }} · {{ item.title }}<small v-if="item.section">{{ item.section }}</small></td><td>{{ statuses[item.state] }}<small>{{ item.note }}</small></td><td>{{ item.score ?? '—' }}</td></tr></tbody></table>
          </details>
        </section>

        <div v-if="modal && draft" class="overlay" @click.self="modal=false">
          <section class="dialog panel" role="dialog" aria-modal="true" aria-labelledby="confirmation-title">
            <h2 id="confirmation-title">核对运行范围</h2>
            <p>{{ current.alias }} · {{ draft.plan.mode==='submit'?'正式提交':'预览' }} · {{ selected.length }} 项练习</p>
            <p v-if="hiddenSelected">其中 {{ hiddenSelected }} 项位于当前筛选结果之外。</p>
            <p v-if="selected.some(item=>item.material)">所选资料页会记录实际学习进度。</p>
            <p v-if="draft.plan.mode==='submit'">已有成绩或曾尝试提交的练习会跳过或等待核验。</p>
            <div class="actions"><button @click="modal=false">取消</button><button class="primary" @click="start" :disabled="!launchable">开始串行运行</button></div>
          </section>
        </div>
      </main>
    </div>
</template>
