'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const uiPrefs = require('./ui-preferences');

test('P2-06: ui-preferences normalizes defaults, persists patches, and stays consistent in manifest & background', async () => {
  assert.deepEqual(uiPrefs.normalizeUiPrefs(null), {
    enableLayout: true,
    enableTabSorter: true,
    toolbarHidden: false,
  });
  assert.deepEqual(uiPrefs.normalizeUiPrefs({ enableLayout: false, toolbarHidden: true, unknown: 123 }), {
    enableLayout: false,
    enableTabSorter: true,
    toolbarHidden: true,
  });

  const store = {};
  const fakeStorage = {
    get: (keys, cb) => cb(store),
    set: (obj, cb) => { Object.assign(store, obj); cb(); },
  };
  await uiPrefs.saveUiPrefs(fakeStorage, { enableLayout: false, enableTabSorter: false, toolbarHidden: true });
  const loaded = await uiPrefs.readUiPrefs(fakeStorage);
  assert.deepEqual(loaded, { enableLayout: false, enableTabSorter: false, toolbarHidden: true });

  // Verify both automatic (manifest.json) and manual (background.js) injection include ui-preferences.js before content.js.
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'));
  const manifestJs = manifest.content_scripts[0].js;
  assert.ok(manifestJs.indexOf('ui-preferences.js') !== -1);
  assert.ok(manifestJs.indexOf('ui-preferences.js') < manifestJs.indexOf('content.js'));

  const bgText = fs.readFileSync(path.join(__dirname, 'background.js'), 'utf8');
  assert.match(bgText, /"ui-preferences\.js",\s*"platform-layout\.js"/);
});

test('P1-04: page-bridge.js isolates single-capability DOM failure without breaking sibling capabilities', () => {
  const source = fs.readFileSync(path.join(__dirname, 'page-bridge.js'), 'utf8');
  const listeners = new Map();
  const posted = [];
  const doc = {
    body: null,
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll(sel) {
      // Simulate platform DOM breaking ONLY checkout table selectors while everything else works.
      if (String(sel).includes('checkout')) throw new Error('Simulated checkout DOM break');
      return [];
    },
    querySelector() { return null; },
  };
  const win = {
    location: { origin: 'https://demo.invalid', href: 'https://demo.invalid/guthon/' },
    document: doc,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener() {},
    postMessage(msg) { posted.push(msg); },
    setTimeout,
    clearTimeout,
  };
  const ctx = vm.createContext({
    GuthonBridgeHost: { isAllowed: () => true },
    window: win,
    document: doc,
    location: win.location,
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(source, ctx);
  assert.ok(win.GuthonProcedureNavigation);
  const ok = win.GuthonProcedureNavigation.runIsolatedCapability('checkoutLinks', () => {
    throw new Error('DOM structure drifted');
  });
  assert.equal(ok, false);
  const health = win.GuthonProcedureNavigation.getCapabilityHealth();
  assert.equal(health.checkoutLinks.ok, false);
  assert.match(health.checkoutLinks.lastError, /DOM structure drifted/);
  // Sibling capabilities remain healthy!
  assert.equal(health.legacyLocators.ok, true);
  assert.equal(health.scriptEditorNav.ok, true);
  assert.equal(health.scriptMinimize.ok, true);

  // Verify pingPageBridge exposes capability health over window.postMessage.
  const onMessage = listeners.get('message');
  assert.ok(onMessage);
  onMessage({
    source: win,
    origin: 'https://demo.invalid',
    data: { source: 'guthon-extension', requestId: 'ping-1', command: 'pingPageBridge', payload: {} },
  });
  return new Promise((resolve) => setImmediate(() => {
    const reply = posted.find((m) => m.requestId === 'ping-1');
    assert.ok(reply && reply.ok);
    assert.equal(reply.data.capabilities.checkoutLinks.ok, false);
    assert.equal(reply.data.capabilities.legacyLocators.ok, true);
    win.__guthonPageBridgeCleanup?.();
    resolve();
  }));
});

test('toolbar shortcut handles Option characters once and ignores synthetic input', () => {
  const code = fs.readFileSync(path.join(__dirname, 'content.js'), 'utf8');
  const start = code.indexOf('function handleQuickShortcut(');
  const end = code.indexOf('listenDocument("click"', start);
  const saved = [];
  const context = vm.createContext({
    currentUiPrefs: { toolbarHidden: false },
    applyUiPrefs(prefs) { context.currentUiPrefs = prefs; },
    getStorageLocal() { return {}; },
    GuthonBridgeUiPrefs: { saveUiPrefs(storage, prefs) { saved.push(prefs.toolbarHidden); } },
  });
  vm.runInContext(code.slice(start, end), context);
  const event = { altKey: true, shiftKey: true, code: 'KeyG', key: '˝', isTrusted: true, preventDefault() {} };
  context.handleQuickShortcut(event);
  for (const flag of [{ repeat: true }, { ctrlKey: true }, { isComposing: true }, { isTrusted: false }]) {
    context.handleQuickShortcut({ ...event, ...flag });
  }
  context.handleQuickShortcut({ ...event, key: 'G' });
  assert.deepEqual(saved, [true, false]);
});
