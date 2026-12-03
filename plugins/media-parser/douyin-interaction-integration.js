import { createDouyinInteractionStore } from './douyin-interaction-store.js';
import { createDouyinInteractionService, CONFIG_KEYS, CATEGORY_KEYS } from './douyin-interaction.js';
import { createDouyinInteractionDelivery } from './douyin-interaction-delivery.js';
import { createBiliSendCoordinator } from './bili-interaction-integration.js';
import { noticeError } from './douyin-interaction-contract.js';

const TEXT = Object.freeze({
  DYI_AUTH: '请先登录抖音，或等待现有会话恢复。',
  DYI_STALE: '账号或插件已变化，请重试。',
  DYI_CONFIG: '抖音互动配置格式不合法。',
  DYI_UNAVAILABLE: '抖音互动模块尚未就绪。',
  DYI_DISABLED: '抖音互动已关闭，已有待发内容保留。',
  DYI_RESPONSE: '当前抖音通知结构不受支持，已保留读取进度。',
  DYI_API: '抖音尚未允许该类别的通知读取。',
  DYI_SCHEMA_GAP: '部分通知结构或身份尚不能确认，读取范围受限。',
  DYI_ACCOUNT_CHANGED: '账号代次已变化，旧队列已冻结。',
  DYI_CAPACITY: '互动待发容量已满，请先领取。',
  DYI_WRITE_FAILED: '互动状态保存失败，本页进度未推进。',
  DYI_STATE_CORRUPT: '互动状态文件异常，原文件已保留。',
  DYI_STATE_UNSUPPORTED: '互动状态版本不兼容，原文件已保留。',
  DYI_STATE_READ_FAILED: '无法读取互动状态，请检查本机权限。',
  DYI_OWNER_REQUIRED: '请在机器人主人的普通 QQ 私聊中管理互动。',
  DY_AUTH: '抖音登录失效，请重新登录。',
  DY_CHALLENGE: '请先完成抖音安全验证。',
  DY_NETWORK: '抖音网络暂不可用，稍后重试。',
  DY_TIMEOUT: '抖音请求超时，稍后重试。',
  DY_COOLDOWN: '抖音共享请求正在冷却。',
  DY_BUDGET: '抖音共享请求额度暂不可用。',
  DYI_BUDGET: '共享发送额度暂不可用。',
  DYI_RATE_LIMIT: '共享发送正在冷却。',
  DYI_GROUP_INVALID: '请选择宿主已识别且启用的群。',
  DYI_GROUP_UNAVAILABLE: '所选群暂不可投递，请检查群设置。',
});
export function douyinInteractionErrorText(error) {
  const code = String(typeof error === 'string' ? error : error?.code || '').replace(/^BI_/, 'DYI_');
  return TEXT[code] || '抖音互动操作未完成，请查看本地状态。';
}
export function attachDouyinInteraction({
  runtime, ctx, settings, sharedStore, dmDelivery, groups, dataDir, robotKey,
  isActive, now, autoSchedule, initialBarrier, setTimeoutImpl, clearTimeoutImpl,
}) {
  let service, delivery, store, coordinator, loadError = '';
  const available = () => {
    if (!isActive()) throw noticeError('DYI_STALE');
    if (!service || loadError) throw noticeError(loadError || 'DYI_UNAVAILABLE');
    return service;
  };
  const status = () => ({ ...(service?.status() || { state: 'disabled', categories: {}, queue: {} }),
    available: !!service && !loadError,
    ...(loadError ? { reasonCode: loadError, state: 'unavailable' } : {}),
    config: Object.fromEntries(CONFIG_KEYS.map((key) => [key, settings.current()[key]])),
    login: { state: runtime.getStatus()?.login?.state || 'missing' },
  });
  runtime.interactionStatus = status;
  runtime.interactionErrorText = douyinInteractionErrorText;
  runtime.interactionConfigChanged = () => service?.configChanged();
  runtime.interactionInvalidate = () => service?.invalidate();
  runtime.interactionSaveConfig = async (body) => {
    available();
    const patch = body?.config ?? body;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length
      || Object.keys(patch).some((key) => !CONFIG_KEYS.includes(key))) throw noticeError('DYI_CONFIG');
    await settings.saveConfig(patch, { guard: isActive });
    await service.configChanged();
    return { ok: true, status: status() };
  };
  runtime.interactionSetTarget = async (body) => {
    available();
    if (!['c2c', 'group'].includes(body?.kind)) throw noticeError('DYI_CONFIG');
    await delivery.configureTarget(body, { guard: isActive });
    return { ok: true, status: status() };
  };
  runtime.interactionCheck = async () => { await available().check({ manual: true }); return { ok: true, status: status() }; };
  runtime.interactionTest = async () => {
    available();
    return { ...await delivery.sendTest(), status: status(), note: '示例通知，不对应真实互动。' };
  };
  runtime.interactionStop = () => { service?.deactivate(); delivery?.deactivate(); };
  runtime.interactionFlush = async () => {
    await runtime.interactionReady;
    await coordinator?.flush();
    await service?.flush(); await delivery?.flush(); await store?.flush();
  };
  runtime.interactionReady = (async () => {
    await initialBarrier; await runtime.ready;
    if (!isActive() || !sharedStore) return;
    store = createDouyinInteractionStore({ dataDir, robotKey, now, isActive, initialBarrier });
    await store.ready;
    delivery = createDouyinInteractionDelivery({ store, sharedStore, ctx, groups, now, isActive });
    service = createDouyinInteractionService({ store, runtime, settings, delivery, now, isActive,
      autoSchedule, setTimeoutImpl, clearTimeoutImpl });
    const dmPump = dmDelivery.pump.bind(dmDelivery), interactionPump = delivery.pump.bind(delivery);
    coordinator = createBiliSendCoordinator({
      dmPump, interactionPump, isActive,
      dmEnabled: () => settings.current().douyinDmEnabled === true && runtime.getStatus().account.verified,
      interactionEnabled: () => service.enabled().length > 0 && service.status().account?.verified,
      interactionCategories: service.enabled,
    });
    dmDelivery.pump = (options) => coordinator.pump('dm', options);
    delivery.pump = (options) => coordinator.pump('interaction', options);
    await service.start();
  })().catch((error) => {
    loadError = String(error?.code || 'DYI_UNAVAILABLE').replace(/^BI_/, 'DYI_');
    if (!Object.hasOwn(TEXT, loadError)) loadError = 'DYI_UNAVAILABLE';
    runtime.interactionStop();
    ctx.logger?.info?.(`抖音互动：${douyinInteractionErrorText(loadError)}`);
  });
  const categoryNames = { 点赞: 'like', 回复: 'reply', 粉丝: 'follow' };
  const help = [
    '抖音互动通知（主人私聊管理）',
    '/解析 通知 抖音 状态｜绑定｜开｜关｜检查｜测试｜待发',
    '/解析 通知 抖音 点赞|回复|粉丝 开|关',
    '/解析 通知 抖音 间隔 300｜粉丝间隔 600',
    '/解析 通知 抖音 接收 私聊｜接收 群 <群号>',
    '/解析 通知 抖音 领取 [点赞|回复|粉丝]',
    '/解析 通知 抖音 查看 <DYI-编号> [页码]',
    '登录：/解析 私信 抖音 登录。首次建立可见基线；具体支持范围以各类别状态为准。',
  ].join('\n');
  function statusText() {
    const s = status(), labels = { like: '收到的赞', reply: '评论与回复', follow: '新增关注' };
    return ['抖音互动：' + (s.state === 'disabled' ? '关闭' : s.account?.verified ? '可见范围监听' : '等待登录'),
      ...Object.keys(CATEGORY_KEYS).map((key) => {
        const row = s.categories?.[key] || {};
        return `${labels[key]}：${row.enabled ? '已开启' : '关闭'}，待发 ${row.unfinished || 0}${row.quarantined ? '，部分结构受限' : ''}`;
      }), `接收：${s.target?.kind === 'group' ? '所选群' : '主人私聊'}`,
      ...(s.reasonCode ? [douyinInteractionErrorText(s.reasonCode)] : [])].join('\n');
  }
  runtime.interactionCommand = async (msg, args = []) => {
    const owner = async () => isActive() && msg?.kind === 'c2c' && msg.userId
      && String(msg.chatId ?? msg.userId) === String(msg.userId)
      && await ctx.isOwner(String(msg.userId)) === true;
    const reply = async (text) => { if (await owner()) return msg.reply(text); };
    if (!await owner()) return msg?.reply?.(TEXT.DYI_OWNER_REQUIRED);
    const parts = [...args];
    if (['抖音', 'douyin', 'dy'].includes(String(parts[0]).toLowerCase())) parts.shift();
    const action = parts.shift() || '帮助';
    try {
      if (['帮助', 'help'].includes(action)) return reply(help);
      await runtime.interactionReady;
      available();
      if (action === '状态') return reply(statusText());
      if (action === '绑定') {
        if (typeof sharedStore.bind !== 'function') {
          // The shared owner binding remains the single authority.
          await runtime.bindInteractionOwner?.(msg);
          if (!sharedStore.binding()?.target) throw noticeError('DYI_OWNER_REQUIRED');
        } else await sharedStore.bind(String(msg.userId), { guard: isActive });
        return reply('已绑定主人私聊，互动接收目标可独立选择。');
      }
      if (['开', '关'].includes(action) || categoryNames[action]) {
        const value = categoryNames[action] ? parts[0] : action;
        if (!['开', '关'].includes(value)) return reply('用法：点赞|回复|粉丝 开|关');
        const keys = categoryNames[action] ? [categoryNames[action]] : Object.keys(CATEGORY_KEYS);
        if (value === '开' && !sharedStore.binding()?.target) await sharedStore.bind(String(msg.userId), { guard: isActive });
        await runtime.interactionSaveConfig(Object.fromEntries(keys.map((key) => [CATEGORY_KEYS[key], value === '开'])));
        return reply(value === '开' ? '已开启所选类别；Desktop候选读取与各子类型范围分别确认，首次建立历史基线。' : '已关闭所选类别，已有待发内容保留。');
      }
      if (action === '间隔' || action === '粉丝间隔') {
        await runtime.interactionSaveConfig({ [action === '间隔' ? 'douyinInteractionPollSeconds' : 'douyinFollowerPollSeconds']: Number(parts[0]) });
        return reply('检查间隔已保存。');
      }
      if (action === '接收') {
        if (parts[0] === '私聊') await runtime.interactionSetTarget({ kind: 'c2c' });
        else if (parts[0] === '群' && parts[1]) await runtime.interactionSetTarget({ kind: 'group', groupId: parts[1] });
        else return reply('用法：接收 私聊｜接收 群 <群号>');
        return reply('已保存抖音互动目标；旧批次保留原目标版本。');
      }
      if (action === '检查') { await runtime.interactionCheck(); return reply(statusText()); }
      if (action === '测试') {
        const result = await runtime.interactionTest();
        return reply(result.sent > 0 ? '互动示例已确认发送。' : '示例尚未确认送达，请检查绑定、目标和共享额度。');
      }
      if (action === '待发') { const s = delivery.pendingSummary(); return reply(`待发 ${s.unfinished || 0}；待核对 ${(s.pending || 0) + (s.unknown || 0)}。`); }
      if (action === '领取' || action === '查看') {
        if (action === '领取' && parts[0] && !categoryNames[parts[0]]) return reply('类别：点赞、回复或粉丝。');
        if (action === '查看' && (!/^DYI-[A-Fa-f0-9]{12}$/.test(parts[0] || '') || parts[1] && !/^[1-9]\d{0,5}$/.test(parts[1]))) return reply('用法：查看 <DYI-编号> [页码]');
        const snapshot = await service.verifyAccount();
        const guard = () => isActive() && runtime.interactionSessionCurrent(snapshot);
        const result = action === '领取'
          ? await delivery.claim(msg, { category: categoryNames[parts[0]], guard })
          : await delivery.view(msg, { shortId: parts[0], page: Number(parts[1] || 1), guard });
        if (result.handled || result.sent > 0) return;
        return reply('暂无可发送内容，或目标版本、共享额度及账本暂不允许。');
      }
      return reply(help);
    } catch (error) { return reply(douyinInteractionErrorText(error)); }
  };
}
