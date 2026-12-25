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
