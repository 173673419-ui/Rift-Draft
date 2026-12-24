// 界面静态回归测试：零网络，不启动浏览器
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (name) => fs.readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const html = read('index.html');
const app = read('app.js');
const css = read('styles.css');
const htmlIds = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);

function extract(...names) {
  const code = names.map((name) => {
    const start = app.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `缺少函数 ${name}`);
    return app.slice(start, app.indexOf('\n}', start) + 2);
  });
  return vm.runInNewContext(`${code.join('\n')}\n({ ${names.join(', ')} })`);
}

test('app.js 使用的元素都存在于 index.html，且 ID 不重复', () => {
  assert.equal(new Set(htmlIds).size, htmlIds.length);
  const used = new Set([...app.matchAll(/\bel\('([^']+)'\)/g)].map((m) => m[1]));
  assert.ok(used.size > 50);
  assert.deepEqual([...used].filter((id) => !htmlIds.includes(id)), []);
});

test('窗口标题保持不变，托盘与 panel-window.mjs 依赖它查找窗口', () => {
  assert.match(html, /<title>RiftDraft · 国服 BP 助手<\/title>/);
});

test('页面只引用打包内的静态文件，不加载外部脚本、样式或字体', () => {
  const embedded = ['/favicon.ico', '/icon.png', '/styles.css', '/app.js'];
  const refs = [...html.matchAll(/\s(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(refs.filter((r) => !embedded.includes(r)), []);
  assert.doesNotMatch(css, /@import|@font-face|url\(/);
  const build = fs.readFileSync(new URL('../scripts/build-exe.mjs', import.meta.url), 'utf8');
  for (const name of embedded) assert.ok(build.includes(name.slice(1)), `${name} 未被打包`);
});

test('保存偏好所需的全部控件仍然存在', () => {
  const prefs = [
    'onlyMyPoolChk', 'includeNicheChk', 'minPoolGamesSel', 'includeHoveredChk', 'partySynergyChk', 'autoAcceptChk',
    'autoAcceptDelaySel', 'autoStageChk', 'autoPopupChk', 'autoUpdateChk', 'personalWeightRng', 'personalCapRng',
    'riskLevelSel', 'dataSourceSel', 'cnTierSel', 'partnerRole',
  ];
  assert.deepEqual(prefs.filter((id) => !htmlIds.includes(id)), []);
  assert.doesNotMatch(html.match(/<input[^>]*id="autoAcceptChk"[^>]*>/)[0], /\schecked/, '自动接受必须默认关闭');
});

test('弹层具备对话框语义，表单控件都有名称', () => {
  for (const id of ['settingsSheet', 'pickerModal', 'updateModal']) {
    const tag = html.match(new RegExp(`<div id="${id}"[^>]*>`))[0];
    assert.match(tag, /role="dialog"/);
    assert.ok(htmlIds.includes(tag.match(/aria-labelledby="([^"]+)"/)[1]));
  }
  for (const m of html.matchAll(/<(?:input|select)\b[^>]*>/g)) {
    const before = html.slice(0, m.index);
    const insideLabel = before.lastIndexOf('<label') > before.lastIndexOf('</label>');
    assert.ok(insideLabel || m[0].includes('aria-label='), m[0]);
  }
});

test('样式变量都有定义', () => {
  const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
  const used = [...css.matchAll(/var\((--[\w-]+)(,)?/g)].filter((m) => !m[2]).map((m) => m[1]);
  assert.deepEqual([...new Set(used)].filter((v) => !defined.has(v)), []);
});

test('fmtSigned 不显示 -0.0', () => {
  const { fmtSigned } = extract('fmtSigned');
  assert.equal(fmtSigned(-0.04), '0.0');
  assert.equal(fmtSigned(0.04), '0.0');
  assert.equal(fmtSigned(null), '0.0');
  assert.equal(fmtSigned(1.25, 1, '%'), '+1.3%');
  assert.equal(fmtSigned(-2, 0, ' 金/分'), '-2 金/分');
});

test('arrangeByLane 按分路归位，冲突与未知分路补入空行且不丢人', () => {
  const { arrangeByLane } = extract('arrangeByLane');
  const team = [{ id: 'a', role: 4 }, { id: 'b', role: null }, { id: 'c', role: 4 }, { id: 'd', role: 0 }, { id: 'e' }];
  const lanes = arrangeByLane(team, (p) => p.role);
  assert.equal(lanes.map((l) => l.p.id).join(''), 'dbcea');
  assert.equal(lanes.map((l) => Number(l.placed)).join(''), '10001');
  assert.equal(lanes.map((l) => l.idx).join(''), '31240', '保留原始序号，供模拟模式写回');
  assert.equal(arrangeByLane([], () => null).filter(Boolean).length, 0);
});
