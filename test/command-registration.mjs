/**
 * 使用发布版的 Registry、ctx.command 和 HostBridge，不启动网络监听。
 * ROOST_FRAMEWORK 与插件 CI 的其它集成用例相同。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import dice from '../plugins/dice/index.js';

const framework = process.env.ROOST_FRAMEWORK;
const load = (file) => import(pathToFileURL(resolve(framework, 'src', file)));
async function fixture(t) {
  const { Registry, createContext } = await load('plugin/context.js');
  const { HostBridge } = await load('host/index.js');
  const registry = new Registry();
  const cfg = { commandPrefix: '/' };
  const { extBridge } = new HostBridge({ runtime: { registry, cfg } });
  const dir = mkdtempSync(join(tmpdir(), 'dice-commands-'));
  const ctx = createContext({
    meta: dice, registry, cfg,
    paths: { pluginData: () => join(dir, 'dice.json'), pluginDataDirFor: () => dir, sharedDataDirFor: () => dir },
  });
  t.after(() => {
    ctx.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const register = () => extBridge.register({
    host: { name: 'dsh', commands: [{ name: 'reset', ownerOnly: true, aliases: ['重开'] }] },
  });
  return { ctx, registry, register, commands: registry.commands };
}

const integration = (name, fn) => test(name, { skip: !framework && '需要 ROOST_FRAMEWORK' }, fn);

integration('本地插件先装：外接命令改名、权限保留，重报不覆盖 dice', async (t) => {
  const { ctx, register, commands } = await fixture(t);
  dice.setup(ctx);
  for (let i = 0; i < 2; i++) {
    const report = register();
    assert.deepEqual(report.renamed, [{ plugin: 'dsh', from: 'reset', to: 'dsh-reset' }]);
    assert.deepEqual(report.rejected, []);
    assert.equal(commands.get('reset').pluginId, 'dice');
    assert.equal(commands.get('dsh-reset').ownerOnly, true);
    assert.equal(commands.get('重开').ownerOnly, true);
    assert.equal(commands.get('重开').hidden, true);
  }
});

integration('外接命令先装：本地 reset 二次避让，保留其它命令与管理员检查', async (t) => {
  const { ctx, register, registry, commands } = await fixture(t);
  assert.deepEqual(register().renamed, []);
  registry.addCommand('core', 'dice-reset', {}, () => {});
  dice.setup(ctx);
  assert.equal(commands.get('reset').pluginId, 'ext:dsh');
  assert.equal(commands.get('dice-reset').pluginId, 'core');
  for (const name of ['roll', 'rank', 'dice-reset-2']) assert.equal(commands.get(name).pluginId, 'dice');
  const cmd = commands.get('dice-reset-2');
  assert.equal(cmd.usage, '/dice-reset-2');
  ctx.can = async () => false;
  ctx.storage.all = () => assert.fail('未授权时不应读取排行榜');
  let reply;
  await cmd.handler({ reply: (s) => { reply = s; } });
  assert.match(reply, /管理员权限/);
});

integration('外接备选也被占用时只拒绝冲突项，不覆盖内建命令或丢失别名', async (t) => {
  const { register, registry, commands } = await fixture(t);
  for (const name of ['reset', 'dsh-reset']) registry.addCommand('core', name, {}, () => {});
  const report = register();
  assert.equal(report.rejected.length, 1);
  assert.equal(report.rejected[0].name, 'reset');
  assert.equal(commands.get('reset').pluginId, 'core');
  assert.equal(commands.get('dsh-reset').pluginId, 'core');
  assert.equal(commands.get('重开').pluginId, 'ext:dsh');
});
