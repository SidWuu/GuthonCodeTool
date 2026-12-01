const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture(id = 'gdpaas_dev_moduleConfigList', { cards = false, platform = 2, version = '', legacyShell = false, treeClass = 'system-tree', wrappedCategory = false, outerTree = true, tip = false, fixed = false } = {}) {
  function element(classes = '', children = []) {
    const names = new Set(classes.split(' ').filter(Boolean));
    const styles = new Map();
    const e = {
      children, hidden: false, scrollTop: 42,
      classList: { contains: c => names.has(c), add: c => names.add(c), remove: c => names.delete(c) },
      style: { getPropertyValue: k => styles.get(k) || '', setProperty: (k,v) => styles.set(k,v), removeProperty: k => styles.delete(k) },
      matches: selector => selector.split(',').some(s => names.has(s.trim().slice(1))),
      getClientRects: () => e.hidden ? [] : [{}],
      getBoundingClientRect: () => ({ top: 80 }),
      contains: node => node === e || children.some(c => c.contains(node)),
      closest: selector => e.matches(selector) ? e : e.parentElement?.closest(selector),
      querySelector: selector => e.querySelectorAll(selector)[0] || null,
      querySelectorAll: selector => children.flatMap(c => [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)])
    };
    for (const c of children) c.parentElement = e;
    return e;
  }
  const tableBody = element('el-table__body-wrapper');
  const fixedBodies = fixed ? [element('el-table__fixed-body-wrapper'), element('el-table__fixed-body-wrapper')] : [];
  const table = element(cards ? 'table-context' : 'el-table', cards ? [] : [
      element('el-table__header-wrapper'), tableBody,
      ...fixedBodies.map((body, index) => element(index === 0 ? 'el-table__fixed' : 'el-table__fixed-right', [body])),
  ]);
  const grid = element(cards ? 'table-free-view' : 'gd-page-data-table', [table]);
  const category = element('tree-box');
  const context = element('context-box', [wrappedCategory ? element('el-col', [category]) : category, element('main-box', [grid])]);
  const systems = element('', [element(treeClass)]);
  const queryColumn = element('', [element('gd-main-search-box'), ...(tip ? [element('tip-box')] : []), context]);
  const split = outerTree ? element('', [systems, queryColumn]) : queryColumn;
  const dialogTable = element('el-table');
  const dialog = element('el-dialog__wrapper', [element('gd-page-data-table', [dialogTable])]);
  const root = element('', [split, dialog]);
  const tab = element();
  tab.id = 'tab-' + id;
  const events = new Map();
  const observedBodies = new Set();
  let notify, pending, disconnected = false, stoppedFrames = 0;
  let reportBodySize;
  const shell = { querySelector: selector => selector === '.gs-version-info'
    ? (version || legacyShell ? { textContent: `版本号：${version}发布日：` } : null)
    : selector === ':scope > .menu-root' ? (platform === 2 ? {} : null)
    : ['.gd-template-menubar', '.layout-ceiling'].includes(selector) ? (legacyShell ? {} : null)
    : selector === '.pageTabs' ? {} : root };
  const sandbox = {
    document: { body: {}, querySelector: () => platform === 0 ? null : shell, querySelectorAll: () => [tab] },
    window: { innerHeight: 800, addEventListener: (k,v) => events.set(k,v), removeEventListener: k => events.delete(k) },
    getComputedStyle: () => ({ visibility: 'visible' }),
    requestAnimationFrame: f => { pending = f; return 1; },
    cancelAnimationFrame: () => { pending = null; stoppedFrames++; },
    MutationObserver: class { constructor(f) { notify=f; } observe() {} disconnect() { disconnected=true; } },
    ResizeObserver: class {
        constructor(callback) { reportBodySize = callback; }
        observe(body) { observedBodies.add(body); }
        unobserve(body) { observedBodies.delete(body); }
        disconnect() { observedBodies.clear(); }
    },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./platform-layout.js'), 'utf8'), sandbox);
  const stop = sandbox.GuthonBridgePlatformLayout.start();
  return {root, grid, table, tab, split, context, systems, queryColumn, dialogTable, events, stop,
    tableBody, fixedBodies, observedBodies,
    resizeBody: () => reportBodySize([{ target: tableBody }]),
    notify: () => notify(), flush: () => { const f=pending; pending=null; f?.(); },
    state: () => ({pending, disconnected, stoppedFrames})};
}

test('only list ancestors are constrained; both trees stay beside the independently scrolling grid', () => {
  const f = fixture();
  assert.ok(f.root.classList.contains('guthon-layout-viewport'));
  assert.ok(f.split.classList.contains('guthon-layout-row'));
  assert.ok(f.context.classList.contains('guthon-layout-row'));
  assert.ok(f.grid.classList.contains('guthon-layout-grid'));
  assert.ok(f.table.classList.contains('guthon-layout-table'));
  assert.equal(f.systems.classList.contains('guthon-layout-column'), false);
  assert.equal(f.dialogTable.classList.contains('guthon-layout-table'), false);
  assert.equal(f.root.style.getPropertyValue('--guthon-layout-height'), '720px');
  assert.equal(f.root.scrollTop, 0);
  f.stop();
});

test('queries and instructions stay above tree/list splits on both platform versions', () => {
  for (const version of ['2.0.0', '1.5.0']) {
    for (const [id, options] of [
      ['gdpaas_sys_tables', {outerTree:false}],
      ['gdpaas_sys_tables', {outerTree:false, cards:true}],
      ['gdpaas_sys_views', {outerTree:false}],
      ['gdpaas_dev_moduleConfigList', {tip:true}],
      ['gdpaas_basesetup_codes', {outerTree:false, wrappedCategory:true}],
    ]) {
      const f = fixture(id, {version, ...options});
      assert.ok(f.queryColumn.classList.contains('guthon-layout-column'), `${version} ${id}: queries above content`);
      assert.equal(f.queryColumn.classList.contains('guthon-layout-row'), false);
      assert.ok(f.context.classList.contains('guthon-layout-row'), `${version} ${id}: tree beside list`);
      if (options.outerTree !== false) assert.ok(f.split.classList.contains('guthon-layout-row'));
      f.events.get('resize')(); f.flush();
      assert.ok(f.queryColumn.classList.contains('guthon-layout-column'));
      assert.equal(f.queryColumn.classList.contains('guthon-layout-row'), false);
      f.stop();
      assert.equal(f.queryColumn.classList.contains('guthon-layout-column'), false);
    }
  }
});

test('table management main list is enhanced without requiring field-specific headers', () => {
  const f = fixture('gdpaas_sys_tables');
  assert.ok(f.grid.classList.contains('guthon-layout-grid'));
  assert.ok(f.table.classList.contains('guthon-layout-table'));
  assert.ok(f.split.classList.contains('guthon-layout-row'));
  assert.equal(f.dialogTable.classList.contains('guthon-layout-table'), false);
  f.stop();
});

test('table catalog cards scroll below the toolbar and release hidden Vue views', () => {
  const f = fixture('gdpaas_sys_tables', { cards: true });
  assert.ok(f.root.classList.contains('guthon-layout-viewport'));
  assert.ok(f.grid.classList.contains('guthon-layout-column'));
  assert.ok(f.table.classList.contains('guthon-layout-scroller'));
  assert.equal(f.table.classList.contains('guthon-layout-table'), false);
  f.grid.parentElement.style.display = 'none';
  f.notify(); f.flush();
  assert.equal(f.grid.classList.contains('guthon-layout-column'), false);
  assert.equal(f.table.classList.contains('guthon-layout-scroller'), false);
  f.grid.parentElement.style.display = '';
  f.notify(); f.flush();
  assert.ok(f.table.classList.contains('guthon-layout-scroller'));
  f.stop();
  assert.equal(f.table.classList.contains('guthon-layout-scroller'), false);
});

test('views, scheduler and bill types share bounded wide grids', () => {
  for (const id of ['gdpaas_sys_views', 'gdpaas_basesetup_scheduler', 'gdpaas_basesetup_billcode', 'gdpaas_basesetup_codes']) {
    const f = fixture(id);
    assert.ok(f.grid.classList.contains('guthon-layout-wide-grid'));
    assert.ok(f.table.classList.contains('guthon-layout-table'));
    f.stop();
    assert.equal(f.grid.classList.contains('guthon-layout-wide-grid'), false);
  }
});

test('fixed columns follow the body viewport and scroll when native scrollbars appear', () => {
    for (const version of ['1.5.0', '2.0.0']) {
        const f = fixture('gdpaas_sys_views', { version, fixed: true });
        assert.deepEqual([...f.observedBodies], [f.tableBody]);
        Object.assign(f.tableBody, { clientHeight: 450, offsetHeight: 450, clientWidth: 900, offsetWidth: 900 });
        f.resizeBody();
        assert.equal(f.table.style.getPropertyValue('--guthon-layout-body-height'), '450px');
        assert.equal(f.table.style.getPropertyValue('--guthon-layout-horizontal-scrollbar'), '0px');
        assert.equal(f.table.style.getPropertyValue('--guthon-layout-vertical-scrollbar'), '0px');

        Object.assign(f.tableBody, { clientHeight: 435, clientWidth: 891, scrollTop: 110 });
        f.resizeBody();
        assert.equal(f.table.style.getPropertyValue('--guthon-layout-body-height'), '435px');
        assert.equal(f.table.style.getPropertyValue('--guthon-layout-horizontal-scrollbar'), '15px');
        assert.equal(f.table.style.getPropertyValue('--guthon-layout-vertical-scrollbar'), '9px');
        assert.deepEqual(f.fixedBodies.map(body => body.scrollTop), [110, 110]);

        f.tab.id = 'tab-gdpaas_dev_modules';
        f.notify(); f.flush();
        assert.equal(f.observedBodies.size, 0);
        f.resizeBody();
        for (const property of ['body-height', 'horizontal-scrollbar', 'vertical-scrollbar']) {
            assert.equal(f.table.style.getPropertyValue('--guthon-layout-' + property), '');
        }

        f.tab.id = 'tab-gdpaas_sys_views';
        f.notify(); f.flush();
        assert.deepEqual([...f.observedBodies], [f.tableBody]);
        f.resizeBody();
        f.stop();
        assert.equal(f.observedBodies.size, 0);
        assert.equal(f.table.style.getPropertyValue('--guthon-layout-body-height'), '');
    }
});

test('bill types preserve the datasource tree beside the query and list column', () => {
  const f = fixture('gdpaas_basesetup_billcode', { treeClass: 'datasource-tree' });
  assert.ok(f.split.classList.contains('guthon-layout-row'));
  assert.equal(f.split.classList.contains('guthon-layout-column'), false);
  assert.ok(f.grid.classList.contains('guthon-layout-wide-grid'));
  f.stop();
});

test('dictionary preserves category trees wrapped in a layout column', () => {
  const f = fixture('gdpaas_basesetup_codes', { wrappedCategory: true });
  assert.ok(f.context.classList.contains('guthon-layout-row'));
  assert.equal(f.context.classList.contains('guthon-layout-column'), false);
  assert.ok(f.grid.classList.contains('guthon-layout-wide-grid'));
  f.stop();
});

test('unknown shells and unsupported versions safely skip every optimized page', () => {
  for (const id of ['gdpaas_sys_tables', 'gdpaas_dev_moduleConfigList', 'gdpaas_dev_systemscript',
    'gdpaas_dev_devLogsList', 'gdpaas_dev_partUpgrade', 'gdpaas_sys_views', 'gdpaas_basesetup_scheduler', 'gdpaas_basesetup_billcode', 'gdpaas_basesetup_codes']) {
    for (const options of [{ platform: 1 }, { platform: 0 }, { version: '1.4.0' }]) {
      const f = fixture(id, options);
      assert.equal(f.root.classList.contains('guthon-layout-viewport'), false);
      f.notify(); f.flush();
      assert.equal(f.table.classList.contains('guthon-layout-table'), false);
      f.stop();
    }
  }
});

test('explicit 1.5 shells reuse compatible controls without assuming a side menu', () => {
  for (const id of ['gdpaas_sys_tables', 'gdpaas_dev_devLogsList', 'gdpaas_dev_partUpgrade',
    'gdpaas_dev_moduleConfigList', 'gdpaas_dev_systemscript', 'gdpaas_sys_views', 'gdpaas_basesetup_scheduler', 'gdpaas_basesetup_billcode', 'gdpaas_basesetup_codes']) {
    const f = fixture(id, { platform: 1, version: '1.5.0' });
    assert.ok(f.table.classList.contains('guthon-layout-table'));
    f.stop();
  }
});

test('1.5 shell enables all scrolling pages even when version metadata is empty after reload', () => {
  for (const id of ['gdpaas_sys_tables', 'gdpaas_dev_devLogsList', 'gdpaas_dev_partUpgrade',
    'gdpaas_dev_moduleConfigList', 'gdpaas_dev_systemscript', 'gdpaas_sys_views', 'gdpaas_basesetup_scheduler', 'gdpaas_basesetup_billcode', 'gdpaas_basesetup_codes']) {
    const f = fixture(id, { platform: 1, legacyShell: true });
    assert.ok(f.table.classList.contains('guthon-layout-table'));
    f.notify(); f.flush();
    assert.ok(f.root.classList.contains('guthon-layout-viewport'));
    f.stop();
  }
  const unsupported = fixture('gdpaas_sys_views', { platform: 1, legacyShell: true, version: '1.4.0' });
  assert.equal(unsupported.root.classList.contains('guthon-layout-viewport'), false);
  unsupported.stop();
});

test('missing table internals are safely released during a dynamic remount', () => {
  const f = fixture('gdpaas_sys_views');
  f.table.children.length = 0;
  f.notify(); f.flush();
  assert.equal(f.table.classList.contains('guthon-layout-table'), false);
  f.stop();
});

test('unsupported development pages are untouched', () => {
  for (const id of ['gdpaas_dev_modules', 'gdpaas_dev_procedure_develop']) {
    const f=fixture(id);
    assert.equal(f.root.classList.contains('guthon-layout-viewport'), false);
    f.stop();
  }
});

test('page hiding and switching release layout; remount and resize restore it without resetting list scroll', () => {
  const f=fixture('gdpaas_dev_systemscript');
  f.root.scrollTop=7;
  f.notify(); f.notify(); f.flush();
  assert.equal(f.root.scrollTop,7);
  f.grid.hidden=true;
  f.notify(); f.flush();
  assert.equal(f.table.classList.contains('guthon-layout-table'),false);
  f.grid.hidden=false;
  f.events.get('resize')(); f.flush();
  assert.ok(f.table.classList.contains('guthon-layout-table'));
  f.tab.id='tab-gdpaas_dev_modules';
  f.notify(); f.flush();
  assert.equal(f.root.classList.contains('guthon-layout-viewport'),false);
  assert.equal(f.root.style.getPropertyValue('--guthon-layout-height'),'');
  f.stop();
});

test('extension cleanup cancels pending work and removes observers, listeners and layout classes', () => {
  const f=fixture('gdpaas_dev_devLogsList');
  f.notify(); f.stop(); f.flush(); f.notify();
  assert.equal(f.state().disconnected,true);
  assert.equal(f.state().stoppedFrames,1);
  assert.equal(f.state().pending,null);
  assert.equal(f.events.size,0);
  assert.equal(f.table.classList.contains('guthon-layout-table'),false);
  assert.equal(f.root.style.getPropertyValue('--guthon-layout-height'),'');
});

test('automatic and manual injection both load layout before content lifecycle starts', () => {
  const manifest = require('./manifest.json');
  const files = manifest.content_scripts[0].js;
  assert.ok(files.indexOf('platform-layout.js') < files.indexOf('content.js'));
  const background=fs.readFileSync(require.resolve('./background.js'),'utf8');
  assert.match(background,/"platform-layout.js", "tab-sorter.js", "content.js"/);
  const content=fs.readFileSync(require.resolve('./content.js'),'utf8');
  assert.ok(content.indexOf('GuthonBridgeHost?.isAllowed') < content.indexOf('GuthonBridgePlatformLayout?.start'));
  assert.match(content,/function stopExtensionLoops\(\) \{\s+stopPlatformLayout\?\.\(\);/);
});
