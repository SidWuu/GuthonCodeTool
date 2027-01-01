'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pubHelpers = require('../src/legacy/database-publication-helpers');
const { PageRecoveryStore } = require('../src/page-editor/recovery-store');
const { mergePageDraft } = require('../src/page-editor/source-merge');
const { PageDraft } = require('../src/page-editor/model');
const { muteWorkspaceSounds, restoreWorkspaceSounds } = require('../src/tool-workspace');
const { formatAiContextSummary } = require('../src/ai-context-export');

test('P1-02: extracted database-publication-helpers format status, evidence, and target labels', () => {
  const result = {
    state: 'VERIFIED',
    operationId: 'op-123',
    platformVersion: 'v2',
    workcopyState: 'CLEAN',
    target: { pageId: 'PG-1', pageAlias: 'demo.page' },
  };
  assert.equal(pubHelpers.mirroredDatabasePublication(result), true);
  assert.equal(pubHelpers.databaseTargetLabel(result.target), 'demo.page (PG-1)');
  assert.match(pubHelpers.databasePublicationLabel(result, { databaseCheckout: true }), /谷神与本地源码均已更新/);
  assert.match(pubHelpers.databasePublicationEvidence(result), /操作编号：op-123/);
});

test('P1-06: PageRecoveryStore prunes old unreferenced archives to stay bounded', async (t) => {
  const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-m4-recovery-'));
  t.after(() => fs.rmSync(storageRoot, { recursive: true, force: true }));
  const store = new PageRecoveryStore({ storageUri: { fsPath: storageRoot } }, { maxRetained: 3 });
  const key = 'guthon.pageDraft.' + 'a'.repeat(64);
  for (let i = 0; i < 6; i++) {
    await store.save(key, { step: i, payload: `data-${i}` });
    await new Promise((r) => setTimeout(r, 5));
  }
  const files = fs.readdirSync(store.directory(key)).filter((f) => f.endsWith('.json'));
  assert.ok(files.length <= 3, `expected <= 3 retained files, got ${files.length}`);
});

test('PAGE retention preserves a v1 chain across the 61st archive', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'page-recovery-'));
  t.after(() => fs.promises.rm(root, {recursive: true, force: true}));
  const context = {storageUri: {fsPath: root}}, key = 'guthon.pageDraft.' + 'a'.repeat(64);
  const oldStore = new PageRecoveryStore(context);
  let legacy = null;
  for (let i = 1; i <= 60; i++) legacy = {sourceHash: String(i), operations: [{value: i}], previous: legacy};
  const oldHead = await oldStore.save(key, legacy);
  assert.deepEqual(await oldStore.expand(key, oldHead), legacy);
  const store = new PageRecoveryStore(context);
  const next = {sourceHash: '61', operations: [{value: 61}], previous: oldHead};
  const saved = await store.save(key, next);
  assert.deepEqual(await new PageRecoveryStore(context).expand(key, saved), {...next, previous: legacy});
  assert.deepEqual(await oldStore.expand(key, oldHead), legacy);
});

test('PAGE retention protects the published recovery until the new workspace state commits', async t => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'page-recovery-'));
  t.after(() => fs.promises.rm(root, {recursive: true, force: true}));
  const key = 'guthon.pageDraft.' + 'b'.repeat(64);
  let published;
  const context = {storageUri: {fsPath: root}, workspaceState: {get: k => k === key ? published : undefined}};
  const store = new PageRecoveryStore(context, {maxRetained: 2});
  const original = {sourceHash: 'B', previous: {sourceHash: 'A', previous: null}};
  published = {recovery: await store.save(key, original)};
  const replacement = await store.save(key, {sourceHash: 'C'});
  assert.deepEqual(await store.expand(key, published.recovery), original);
  published = {recovery: replacement};
  const latest = await store.save(key, {sourceHash: 'D', previous: replacement});
  assert.deepEqual(await store.expand(key, latest), {sourceHash: 'D', previous: {sourceHash: 'C', previous: null}});
  assert.deepEqual((await fs.promises.readdir(store.directory(key))).sort(), [replacement.id+'.json', latest.id+'.json'].sort());
});

test('P1-06: mergePageDraft allows unrelated external region changes on large PAGEs', () => {
  const makePage = (extraFieldInSecond) => {
    const raw = {
      pageId: 'PG-LARGE',
      pageType: 1,
      views: {
        rows: [
          { id: 'r1', component: { fields: [{ fieldId: 'A', label: 'LabelA' }] } },
          { id: 'r2', component: { fields: extraFieldInSecond ? [{ fieldId: 'B', label: 'LabelB' }, { fieldId: 'C', label: 'LabelC' }] : [{ fieldId: 'B', label: 'LabelB' }] } },
        ],
      },
    };
    const model = {
      pageId: 'PG-LARGE',
      collections: [
        {
          pointer: '/views/rows/0/component/fields',
          kind: 'FIELDS',
          label: 'Region 1',
          reorderable: true,
          fields: [{ key: 'fieldId:A', pointer: '/views/rows/0/component/fields/0', label: 'LabelA', editable: true, properties: [{ name: 'label', value: 'LabelA' }] }],
        },
        {
          pointer: '/views/rows/1/component/fields',
          kind: 'FIELDS',
          label: 'Region 2',
          reorderable: true,
          fields: (extraFieldInSecond
            ? [
                { key: 'fieldId:B', pointer: '/views/rows/1/component/fields/0', label: 'LabelB', editable: true, properties: [{ name: 'label', value: 'LabelB' }] },
                { key: 'fieldId:C', pointer: '/views/rows/1/component/fields/1', label: 'LabelC', editable: true, properties: [{ name: 'label', value: 'LabelC' }] },
              ]
            : [{ key: 'fieldId:B', pointer: '/views/rows/1/component/fields/0', label: 'LabelB', editable: true, properties: [{ name: 'label', value: 'LabelB' }] }]),
        },
      ],
      nodes: [],
    };
    return { workspaceKey: 'projects.demo', sourcePath: 'p.json', editable: true, sourceText: JSON.stringify(raw), model };
  };

  const baseline = makePage(false);
  const current = makePage(true); // External addition in Region 2
  const draft = new PageDraft(baseline.model);
  draft.restore([{ kind: 'property', collectionPointer: '/views/rows/0/component/fields', fieldKey: 'fieldId:A', property: 'label', value: 'EditedA' }]); // User edits Region 1

  const merged = mergePageDraft(baseline, draft, current);
  assert.equal(merged.blockedReason, '');
  assert.equal(merged.conflicts.length, 0);
  assert.equal(merged.appliedCount, 1);
});

test('P2-05: muteWorkspaceSounds respects opt-out, snapshots pre-mute settings, and restores them cleanly', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-m4-sound-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  fs.writeFileSync(path.join(home, 'config', 'guthon.json'), JSON.stringify({ schemaVersion: 3, workspaces: {} }));
  const devDir = path.join(home, 'var');
  fs.mkdirSync(devDir, { recursive: true });

  const stateMap = new Map();
  const context = {
    workspaceState: {
      get: (k) => stateMap.get(k),
      update: async (k, v) => { if (v === undefined) stateMap.delete(k); else stateMap.set(k, v); },
    },
  };
  const cfgValues = {
    'gushenCompletion.toolHome': home,
    'gushenCompletion.muteWorkspaceSounds': false,
    'accessibility.signalOptions.volume': 70,
    'accessibility.signals.progress': { sound: 'on' },
    'terminal.integrated.enableBell': true,
  };
  const workspaceOverrides = {
    'accessibility.signalOptions.volume': 70,
    'accessibility.signals.progress': { sound: 'on' },
    'terminal.integrated.enableBell': true,
  };
  const fakeVscode = {
    ConfigurationTarget: { Workspace: 2 },
    workspace: {
      getConfiguration: (section) => ({
        get: (key, def) => {
          const full = section ? `${section}.${key}` : key;
          return Object.hasOwn(cfgValues, full) ? cfgValues[full] : def;
        },
        inspect: (key) => ({
          defaultValue: key === 'accessibility.signalOptions.volume' ? 50 : undefined,
          workspaceValue: workspaceOverrides[key],
        }),
        update: async (key, val) => {
          cfgValues[key] = val;
          workspaceOverrides[key] = val;
        },
      }),
    },
  };

  // Opt-out leaves sounds untouched.
  const optedOut = await muteWorkspaceSounds(fakeVscode, [devDir], context);
  assert.equal(optedOut, false);
  assert.equal(cfgValues['accessibility.signalOptions.volume'], 70);

  // Enabling mute snapshots and mutes; restore brings back 70 & bell=true.
  cfgValues['gushenCompletion.muteWorkspaceSounds'] = true;
  const muted = await muteWorkspaceSounds(fakeVscode, [devDir], context);
  assert.equal(muted, true);
  assert.equal(cfgValues['accessibility.signalOptions.volume'], 0);
  assert.equal(cfgValues['terminal.integrated.enableBell'], false);

  const restored = await restoreWorkspaceSounds(fakeVscode, context);
  assert.equal(restored.hadSnapshot, true);
  assert.equal(cfgValues['accessibility.signalOptions.volume'], 70);
  assert.equal(cfgValues['terminal.integrated.enableBell'], true);
});

test('P2-07: formatAiContextSummary includes token/char estimate and call counts', () => {
  const md = formatAiContextSummary(
    { calls: [{ a: 1 }], incoming: [{ b: 2 }, { c: 3 }], facts: [{ f: 1 }] },
    { workspaceKey: 'projects.demo', sourceMode: 'database', sourcePath: 'SYS/proc/fn.vm' },
  );
  assert.match(md, /# DATABASE 源码上下文/);
  assert.match(md, /tokens/);
  assert.match(md, /下游调用 1 · 上游引用 2 · 事实 1/);
});

test('workspace mute survives JSON persistence and restores inherited settings on a second launch', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-mute-restart-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  fs.mkdirSync(path.join(home, 'config'));
  fs.mkdirSync(path.join(home, 'var'));
  fs.writeFileSync(path.join(home, 'config/guthon.json'), '{"schemaVersion":3}');
  const progress = 'accessibility.signals.progress', bell = 'terminal.integrated.enableBell';
  for (const volume of ['accessibility.signalOptions.volume', 'audioCues.volume']) {
    const inherited = {[volume]:63, [progress]:{sound:'on',announcement:'off'}, [bell]:true};
    const initial = {[progress]:{sound:'auto', announcement:'auto'}, 'editor.tabSize':3};
    const overrides = structuredClone(initial);
    const state = {};
    const restart = () => ({workspaceState:{
      get: key => state[key] && JSON.parse(state[key]),
      update: async (key,value) => { if(value === undefined)delete state[key];else state[key] = JSON.stringify(value); },
    }});
    const settings = {
      inspect: key => key in inherited ? {defaultValue:inherited[key],workspaceValue:overrides[key]} : undefined,
      get: key => overrides[key] ?? inherited[key],
      update: async (key, value, target) => {
        assert.equal(target,2);
        assert.ok(Object.hasOwn(inherited,key), key);
        if (value === undefined) delete overrides[key];else overrides[key] = value;
      },
    };
    const vscode = {ConfigurationTarget:{Workspace:2},workspace:{getConfiguration:section => section
      ? {get:key => key === 'toolHome' ? home : true} : settings}};
    for (let launch = 0; launch < 2; launch++) {
      await muteWorkspaceSounds(vscode, [path.join(home,'var')], restart());
      assert.equal(overrides[volume],0);
      assert.equal(overrides[bell],false);
      assert.equal(overrides[progress].sound,'off');
    }
    await restoreWorkspaceSounds(vscode, restart());
    assert.deepEqual(overrides,initial);
    assert.equal(settings.get(volume),63);
    assert.equal(settings.get(bell),true);
    assert.deepEqual(state,{});
    // Old workspaceState omitted keys whose pre-mute workspace value was undefined.
    state['guthon.preMuteSoundSettings'] = JSON.stringify({[progress]:initial[progress]});
    Object.assign(overrides, {[volume]:0,[bell]:false,[progress]:{sound:'off'}});
    await restoreWorkspaceSounds(vscode, restart());
    assert.deepEqual(overrides,initial);
    assert.deepEqual(state,{});
  }
});

test('modern terminal signals retain announcements and visual bell without writing legacy settings', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-terminal-signals-'));
  t.after(() => fs.rmSync(home, {recursive:true,force:true}));
  fs.mkdirSync(path.join(home,'config'));
  fs.mkdirSync(path.join(home,'var'));
  fs.writeFileSync(path.join(home,'config/guthon.json'), '{"schemaVersion":3}');
  const key = 'accessibility.signals.terminalBell';
  const initial = {sound:'on',announcement:'auto'};
  const values = {[key]:initial,'terminal.integrated.enableVisualBell':true};
  const writes = [];
  let state;
  const context = {workspaceState:{get:()=>state, update: async (_,v) => {state = v && JSON.parse(JSON.stringify(v));}}};
  const settings = {
    inspect: k => ({workspaceValue:values[k]}),
    get: k => values[k],
    update: async (k,v,scope) => {
      assert.equal(scope,2);
      writes.push(k);
      values[k]=v;
    },
  };
  const vscode = {ConfigurationTarget:{Workspace:2},workspace:{getConfiguration:section => section
    ? {get:k => k === 'toolHome' ? home : true} : settings}};
  await muteWorkspaceSounds(vscode,[path.join(home,'var')],context);
  assert.deepEqual(values[key],{sound:'off',announcement:'auto'});
  await restoreWorkspaceSounds(vscode,context);
  assert.deepEqual(values[key],initial);
  assert.equal(values['terminal.integrated.enableVisualBell'],true);
  await restoreWorkspaceSounds(vscode,context);
  assert.deepEqual(writes,[key,key]);
});
