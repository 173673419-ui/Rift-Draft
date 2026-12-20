import assert from 'node:assert/strict';
import test from 'node:test';
import { wakePanel } from '../src/lib/panel-window.mjs';
import { createServer } from '../src/server.mjs';

test('进选人时即使前端断连也优先恢复已有窗口', async () => {
  let attempts = 0;
  await wakePanel({
    focus: async () => { attempts++; return true; },
    isOpen: () => false,
    open: () => assert.fail('重复开窗'),
  });
  assert.equal(attempts, 1);
});

test('查找期间面板已打开时不重复创建，关闭到托盘后可立即重开', async () => {
  let connected = false;
  let opened = 0;
  const options = {
    isOpen: () => connected,
    open: () => opened++,
    focus: async () => false,
  };
  const pending = wakePanel(options);
  connected = true;
  await pending;
  assert.equal(opened, 0);
  connected = false;
  await wakePanel(options);
  assert.equal(opened, 1);
});

test('查找窗口出错时不把失败当成窗口已关闭', async () => {
  await assert.rejects(wakePanel({
    focus: async () => { throw new Error('PowerShell failed'); },
    isOpen: () => false,
    open: () => assert.fail('重复开窗'),
  }), /PowerShell failed/);
});

test('面板连接随页面关闭释放，后台停止时也能结束连接', { timeout: 5000 }, async () => {
  const app = createServer({ port: 0, autoConnect: false });
  const { url } = await app.start();
  let live;
  try {
    const connect = () => fetch(url + '/api/panel-presence');
    const first = await connect();
    assert.equal(first.headers.get('content-type'), 'text/event-stream');
    await first.body.cancel();
    live = await connect();
  } finally {
    await app.stop();
  }
  assert.match(await live.text(), /connected/);
});
