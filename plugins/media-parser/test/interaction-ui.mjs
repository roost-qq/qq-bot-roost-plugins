import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const html = await fs.readFile(new URL('../page.html', import.meta.url), 'utf8');
const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
function extract(name) {
  const asyncStart = script.indexOf(`async function ${name}(`);
  const start = asyncStart >= 0 ? asyncStart : script.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing ${name}`);
  let depth = 0;
  const brace = script.indexOf('{', start);
  for (let index = brace; index < script.length; index += 1) {
    if (script[index] === '{') depth += 1;
    if (script[index] === '}' && --depth === 0) return script.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function harness() {
  const state = {
    selectedProviderId: 'bilibili', interactionDirty: false, interactionTargetDirty: false,
    interactionFormLoaded: false, interactionEditRevision: 0, interactionTargetRevision: 0,
    interactionTarget: { kind: 'c2c', groupId: '', version: 0 }, generation: 1,
    interactionSummaryEnabled: null, interactionSummaryRevision: 0,
  };
  const elements = new Map();
  const element = (tag, textContent) => ({
    tag, textContent, value: '', checked: false, disabled: false, children: [], listeners: {},
    append(child) { this.children.push(child); },
    replaceChildren() { this.children = []; },
    addEventListener(type, fn) { this.listeners[type] = fn; },
  });
  const $ = (id) => {
    if (!elements.has(id)) elements.set(id, element('div', ''));
    return elements.get(id);
  };
  const pending = [];
  const actions = [];
  const groups = [{ id: 'group-1', name: '虚构测试群' }];
  const providers = [
    { id: 'bilibili', label: 'B站', enabled: false, statusText: '未启用' },
    { id: 'xiaoheihe', label: '小黑盒', enabled: false, statusText: '未启用' },
    { id: 'douyin', label: '抖音', enabled: false, statusText: '未启用' },
  ];
  const api = (url, method, body) => new Promise((resolve, reject) => pending.push({ url, method, body, resolve, reject }));
  const functions = [
    'interactionStateFor', 'interactionElement', 'interactionPath', 'renderInteractionGroups', 'renderInteractions', 'loadInteractions',
    'providerReminderText', 'updateAccessSummary', 'applyInteractionSummary', 'loadInteractionSummary',
  ].map(extract).join('\n');
  const handlers = script.slice(
    script.indexOf("for (const provider of ['bilibili', 'douyin']) {\n  const state = interactionStateFor(provider);"),
    script.indexOf("$('dm-card').addEventListener('toggle'"),
  );
  const aliases = {
    interactionSummaryEnabled: 'summaryEnabled', interactionSummaryRevision: 'summaryRevision',
    interactionDirty: 'dirty', interactionTargetDirty: 'targetDirty', interactionFormLoaded: 'formLoaded',
    interactionEditRevision: 'editRevision', interactionTargetRevision: 'targetRevision', interactionTarget: 'target',
  };
  const source = ("const interactionState = {}; const interactionPanels = { bilibili: 'bili-interaction-panel', douyin: 'douyin-interaction-panel' };\n" +
    functions + '\n' + handlers).replace(/\bselectedProviderId\b/g, 'envState.selectedProviderId');
  const result = new Function(
    'envState', '$', 'element', 'dmGroups', 'fillForm', 'timeText', 'numberValue', 'textValue',
    'api', 'captureView', 'readStale', 'beginAction', 'viewStale', 'runAction', 'formValues', 'feedback',
    'providerList', 'providerInfo',
    source + '\nreturn { interactionStateFor, loadInteractions, renderInteractions, renderInteractionGroups, loadInteractionSummary, updateAccessSummary };',
  )(
    state, $, element, groups,
    (form, value) => { form.config = structuredClone(value); },
    (value) => String(value || '—'), (value) => Number(value) || 0, (value) => String(value || ''),
    api, () => state.generation, (capture) => capture !== state.generation,
    () => state.generation, (capture) => capture !== state.generation,
    (button, capture, fn) => { const promise = fn(); actions.push(promise); return promise; },
    (form) => structuredClone(form.config), () => {},
    providers, (id) => providers.find((provider) => provider.id === id),
  );
  for (const [alias, key] of Object.entries(aliases)) {
    Object.defineProperty(state, alias, {
      get: () => result.interactionStateFor('bilibili')[key],
      set: (value) => { result.interactionStateFor('bilibili')[key] = value; },
      configurable: true,
    });
  }
  return { state, $, pending, actions, groups, providers, ...result };
}

test('interaction response arriving after a platform switch cannot overwrite the active panel', async () => {
  const env = harness();
  env.$('bili-interaction-status').textContent = '原状态';
  const load = env.loadInteractions();
  env.state.selectedProviderId = 'douyin';
  env.state.generation += 1;
  env.pending[0].resolve({ config: { biliLikeNotifyEnabled: true }, categories: {} });
  assert.equal(await load, null);
  assert.equal(env.$('bili-interaction-status').textContent, '原状态');
  assert.equal(env.$('bili-interaction-form').config, undefined);
  assert.equal(env.state.interactionSummaryEnabled, null);
});

test('status refresh preserves unsaved interaction toggles and the independently edited group target', () => {
  const env = harness();
  env.state.interactionDirty = true;
  env.state.interactionTargetDirty = true;
  env.$('bili-interaction-form').config = { biliLikeNotifyEnabled: true };
  env.$('bili-interaction-group').value = 'group-1';
  env.renderInteractions({ config: { biliLikeNotifyEnabled: false }, target: { kind: 'c2c', version: 0 } });
  assert.equal(env.$('bili-interaction-form').config.biliLikeNotifyEnabled, true);
  assert.equal(env.$('bili-interaction-group').value, 'group-1');
  assert.match(env.$('dm-badge').textContent, /私信未启用 \/ 互动未启用/);
});

test('editing while a save is in flight preserves the newer input when the save completes', async () => {
  const env = harness();
  const form = env.$('bili-interaction-form');
  form.config = { biliLikeNotifyEnabled: true };
  form.listeners.input();
  form.listeners.submit({ preventDefault() {}, submitter: {} });
  assert.equal(env.pending[0].body.config.biliLikeNotifyEnabled, true);
  form.config.biliLikeNotifyEnabled = false;
  form.listeners.input();
  env.pending[0].resolve({ status: { config: { biliLikeNotifyEnabled: true } } });
  await Promise.all(env.actions);
  assert.equal(form.config.biliLikeNotifyEnabled, false);
  assert.equal(env.state.interactionDirty, true);
  assert.match(env.$('dm-badge').textContent, /互动已启用/);
});

test('access summary distinguishes saved private and interaction switches including each independent category', () => {
  const keys = ['biliLikeNotifyEnabled', 'biliReplyNotifyEnabled', 'biliFollowNotifyEnabled'];
  const env = harness();
  for (const dmEnabled of [false, true]) {
    env.providers[0].enabled = dmEnabled;
    for (const selected of [null, ...keys]) {
      const config = Object.fromEntries(keys.map((key) => [key, key === selected]));
      env.renderInteractions({ config });
      const expected = '私信' + (dmEnabled ? '已启用' : '未启用') +
        ' / 互动' + (selected ? '已启用' : '未启用');
      assert.equal(env.$('dm-badge').textContent, 'B站 · ' + expected);
      assert.ok(!env.$('access-summary-status').textContent.includes('B站'));
      assert.match(env.$('access-summary-status').textContent, /小黑盒：私信未启用｜抖音：私信未启用 \/ 互动状态待确认/);
    }
  }
  env.state.selectedProviderId = 'douyin';
  env.updateAccessSummary();
  assert.equal(env.$('dm-badge').textContent, '抖音 · 私信未启用 / 互动状态待确认');
  assert.match(env.$('access-summary-status').textContent, /B站：私信已启用 \/ 互动已启用/);
  assert.ok(!env.$('access-summary-status').textContent.includes('抖音'));
});

test('collapsed access summary loads the saved interaction state using only the local status GET', async () => {
  const env = harness();
  env.updateAccessSummary();
  assert.match(env.$('dm-badge').textContent, /互动状态待确认/);
  const load = env.loadInteractionSummary();
  assert.equal(env.pending.length, 1);
  assert.equal(env.pending[0].url, '/dm/providers/bilibili/notifications/status');
  assert.equal(env.pending[0].method, undefined);
  assert.equal(env.pending[0].body, undefined);
  env.pending[0].resolve({ config: { biliReplyNotifyEnabled: true } });
  await load;
  assert.match(env.$('dm-badge').textContent, /私信未启用 \/ 互动已启用/);
  assert.equal(env.$('bili-interaction-form').config, undefined);
});

test('late aggregate status cannot undo a newer saved interaction state', async () => {
  const env = harness();
  const load = env.loadInteractionSummary();
  env.renderInteractions({ config: { biliFollowNotifyEnabled: true } });
  env.pending[0].resolve({ config: { biliFollowNotifyEnabled: false } });
  await load;
  assert.equal(env.state.interactionSummaryEnabled, true);
  assert.match(env.$('dm-badge').textContent, /互动已启用/);
});

test('a failed interaction summary read reports an unknown state instead of disabled', async () => {
  const env = harness();
  env.renderInteractions({ config: { biliLikeNotifyEnabled: true } });
  const load = env.loadInteractionSummary();
  env.pending[0].reject(new Error('local status unavailable'));
  await load;
  assert.equal(env.state.interactionSummaryEnabled, null);
  assert.match(env.$('dm-badge').textContent, /互动状态待确认/);
});

test('an unmodified default interaction target stays C2C even if DM groups are available', () => {
  const env = harness();
  env.renderInteractions({ config: {}, target: { kind: 'c2c', version: 0 } });
  assert.equal(env.$('bili-interaction-send-group').checked, false);
  assert.equal(env.$('bili-interaction-group').disabled, true);
  assert.equal(env.$('bili-interaction-group').value, '');
});

test('refreshing the group directory updates choices while preserving the unsaved target', () => {
  const env = harness();
  env.state.interactionTargetDirty = true;
  env.$('bili-interaction-send-group').checked = true;
  env.$('bili-interaction-group').value = 'group-1';
  env.groups.push({ id: 'group-2', name: '新识别测试群' });
  env.renderInteractionGroups();
  assert.equal(env.$('bili-interaction-group').children.some((option) => option.value === 'group-2'), true);
  assert.equal(env.$('bili-interaction-group').value, 'group-1');
  assert.equal(env.$('bili-interaction-group').disabled, false);
});

test('Douyin has its own form revisions, target and summary across platform switches', () => {
  const env = harness();
  env.$('bili-interaction-form').config = { biliLikeNotifyEnabled: true };
  env.$('bili-interaction-form').listeners.input();
  env.state.selectedProviderId = 'douyin';
  env.$('douyin-interaction-form').config = { douyinReplyNotifyEnabled: true };
  env.$('douyin-interaction-form').listeners.input();
  env.$('douyin-interaction-send-group').checked = true;
  env.$('douyin-interaction-group').value = 'group-1';
  env.$('douyin-interaction-group').listeners.change();
  env.renderInteractions({ config: { douyinReplyNotifyEnabled: false }, target: { kind: 'c2c', version: 0 } });
  assert.equal(env.$('douyin-interaction-form').config.douyinReplyNotifyEnabled, true);
  assert.equal(env.$('douyin-interaction-group').value, 'group-1');
  assert.equal(env.interactionStateFor('douyin').dirty, true);
  assert.equal(env.interactionStateFor('bilibili').dirty, true);
  assert.equal(env.interactionStateFor('bilibili').targetDirty, false);
  assert.match(env.$('dm-badge').textContent, /抖音.*互动未启用/);
  assert.equal(env.pending.length, 0);
});

test('an in-flight Douyin save cannot clear newer Bili edits or update its badge', async () => {
  const env = harness(); env.state.selectedProviderId = 'douyin';
  env.$('douyin-interaction-form').config = { douyinLikeNotifyEnabled: true };
  env.$('douyin-interaction-form').listeners.input();
  env.$('douyin-interaction-form').listeners.submit({ preventDefault() {}, submitter: {} });
  assert.equal(env.pending[0].url, '/dm/providers/douyin/notifications/config');
  env.state.selectedProviderId = 'bilibili'; env.state.generation++;
  env.$('bili-interaction-form').config = { biliReplyNotifyEnabled: true };
  env.$('bili-interaction-form').listeners.input();
  env.pending[0].resolve({ status: { config: { douyinLikeNotifyEnabled: true } } });
  await Promise.all(env.actions);
  assert.equal(env.$('bili-interaction-form').config.biliReplyNotifyEnabled, true);
  assert.equal(env.interactionStateFor('bilibili').dirty, true);
  assert.equal(env.interactionStateFor('bilibili').summaryEnabled, null);
});

test('both local summaries load into their own platform even in reverse completion order', async () => {
  const env = harness();
  const loads = [env.loadInteractionSummary('bilibili'), env.loadInteractionSummary('douyin')];
  env.pending[1].resolve({ config: { douyinFollowNotifyEnabled: true } });
  env.pending[0].resolve({ config: { biliLikeNotifyEnabled: false } });
  await Promise.all(loads);
  assert.equal(env.interactionStateFor('douyin').summaryEnabled, true);
  assert.equal(env.interactionStateFor('bilibili').summaryEnabled, false);
  assert.match(env.$('access-summary-status').textContent, /抖音：私信未启用 \/ 互动已启用/);
  assert.equal(env.pending.every((request) => request.method === undefined), true);
});

test('Douyin group settings stay collapsed and controls use independent field names', () => {
  assert.match(html, /<details id="douyin-interaction-target-panel" class="target-options">/);
  assert.match(html, /<details id="bili-interaction-target-panel" class="target-options">/);
  assert.match(html, /name="douyinLikeNotifyEnabled"/);
  assert.match(html, /id="douyin-interaction-groups-refresh"/);
  assert.match(html, /<div id="douyin-interaction-panel" hidden>/);
});
