const assert = require('node:assert/strict');
const test = require('node:test');
const {
  SvnScmManager,
  changeDiffStatus,
  changeDisplayName,
  changeUri,
  sourceControlId,
  workspaceKeyFromSourceControlId,
} = require('../src/svn/scm-manager');

function fakeVscode() {
  const controls = [];
  return {
    controls,
    ThemeIcon: class ThemeIcon { constructor(id) { this.id = id; } },
    Uri: {
      file: (value) => ({ fsPath: value }),
      from: (value) => value,
    },
    scm: {
      createSourceControl(id, label, rootUri) {
        const control = {
          id,
          label,
          rootUri,
          inputBox: { value: '' },
          disposed: false,
          createResourceGroup(groupId, groupLabel) {
            return { id: groupId, label: groupLabel, resourceStates: [] };
          },
          dispose() { this.disposed = true; },
        };
        controls.push(control);
        return control;
      },
    },
  };
}

function workspace() {
  return {
    workspaceKey: 'projects.demo',
    displayName: 'Demo',
    checkoutPath: '/checkout/demo',
    sourceMode: 'svn', checkoutLayout: 'manifest-working-copies',
    capabilities: {'svn.platform_save':true}, sourceUpload: {enabled:true},
    sourceControlGroups: [
      {
        id: 'subsystem-flat-0008',
        label: '贸易系统',
        dataSourceId: '0008',
        workingCopyIds: ['datasources-0008', 'systems-domestic', 'systems-international'],
      },
    ],
  };
}

test('administrative locks have one recovery entry and directories cannot open file diffs', () => {
  const manager = new SvnScmManager({ vscode: fakeVscode(), backend: {} });
  const record = manager.ensure(workspace());
  manager._applyStatus(record, {
    changes: [{ path: 'datasources/0008/procedures', diffable: false }],
    groups: { EXTERNAL_MODIFIED: [{ path: 'datasources/0008/procedures', item: 'normal', diffable: false, workingCopyId: 'datasources-0008' }] },
    workingCopies: [{ id: 'datasources-0008', needsCleanup: true }],
  });
  const resources = record.groups.get('subsystem-flat-0008').resourceStates;
  assert.equal(resources[0].command, undefined);
  assert.equal(resources[0].contextValue, 'guthonSvn.NONFILE');
  const lock = resources.find((item) => item.contextValue === 'guthonSvn.LOCKED');
  assert.equal(lock.decorations.iconPath.id, 'lock');
  assert.equal(new URLSearchParams(lock.resourceUri.query).get('workingCopyId'), 'datasources-0008');
  assert.deepEqual(lock.command.arguments, [{ guthonWorkspaceKey: 'projects.demo', guthonWorkingCopyIds: ['datasources-0008'] }]);
  assert.doesNotThrow(() => JSON.stringify(lock.command.arguments));
  assert.equal(record.sourceControl.count, 1);
  manager.dispose();
});

function inlineCommands(contextValue) {
  const manifest = require('../package.json');
  return manifest.contributes.menus['scm/resourceState/context'].filter((item) => {
    if (!item.group.startsWith('inline@') || !item.when.includes('/^guthon-svn-/')) return false;
    const clause = item.when.split(' && ').find((part) => part.startsWith('scmResourceState '));
    const regex = clause.match(/^scmResourceState =~ \/(.*)\/$/);
    if (regex) return new RegExp(regex[1]).test(contextValue);
    const equal = clause.match(/^scmResourceState == (\S+)$/);
    return equal && equal[1] === contextValue;
  }).map((item) => item.command);
}

test('all SVN SCM inline actions declare theme icons so titles do not occupy the file row', () => {
  const { menus, commands } = require('../package.json').contributes;
  for (const [menu, primary] of [['scm/title', 'navigation@'], ['scm/resourceGroup/context', 'inline@'], ['scm/resourceState/context', 'inline@']]) {
    const svnActions = menus[menu].filter(item => item.group.startsWith(primary) && item.when.includes('/^guthon-svn-/'));
    if (menu !== 'scm/resourceState/context') assert.deepEqual(svnActions.map(item => item.command), [
      'gushenCompletion.updateAllSvnChanges', 'gushenCompletion.revertSvnChanges', 'gushenCompletion.saveSvnToGuthon',
    ]);
    for (const action of svnActions) {
      assert.match(commands.find(command => command.command === action.command)?.icon || '', /^\$\([a-z-]+\)$/, action.command);
    }
  }
});

test('subset and empty status refreshes preserve other registered repositories', async () => {
  const calls = [];
  const manager = new SvnScmManager({ vscode: fakeVscode(), backend: {
    scmStatus: async (key) => {
      calls.push(key);
      return { ok: true, changes: [], groups: {} };
    },
  } });
  const first = workspace();
  const second = { ...workspace(), workspaceKey: 'products.demo' };
  manager.syncWorkspaces([first, second]);
  const secondRecord = manager.record(second.workspaceKey);
  await manager.refreshAll([first]);
  await manager.refreshAll([]);
  assert.deepEqual(calls, [first.workspaceKey]);
  assert.equal(manager.record(second.workspaceKey), secondRecord);
  assert.equal(secondRecord.sourceControl.disposed, false);
  manager.syncWorkspaces([first]);
  assert.equal(manager.record(second.workspaceKey), undefined);
  assert.equal(secondRecord.sourceControl.disposed, true);
  manager.dispose();
});

test('an in-flight status refresh cannot remove a newly registered repository', async () => {
  let finish;
  const manager = new SvnScmManager({ vscode: fakeVscode(), backend: {
    scmStatus: () => new Promise(resolve => { finish = resolve; }),
  } });
  const first = workspace();
  const second = { ...workspace(), workspaceKey: 'products.demo' };
  manager.syncWorkspaces([first]);
  const pending = manager.refreshAll([first]);
  manager.syncWorkspaces([first, second]);
  const secondRecord = manager.record(second.workspaceKey);
  finish({ ok: true, changes: [], groups: {} });
  await pending;
  assert.equal(manager.record(second.workspaceKey), secondRecord);
  assert.equal(secondRecord.sourceControl.disposed, false);
  manager.dispose();
});

test('SVN SCM updates the submit command when upload permissions change', () => {
  const vscode = fakeVscode();
  const manager = new SvnScmManager({ vscode, backend: {} });
  const record = manager.ensure(workspace());
  assert.equal(record.sourceControl.id, 'guthon-svn-v3-projects.demo');
  const trade = record.groups.get('subsystem-flat-0008');
  assert.equal(trade.label, '贸易系统');
  assert.equal(trade.guthonWorkspaceKey, 'projects.demo');
  assert.equal(trade.hideWhenEmpty, false);
  assert.deepEqual(trade.guthonWorkingCopyIds, [
    'datasources-0008', 'systems-domestic', 'systems-international',
  ]);
  assert.equal(record.sourceControl.acceptInputCommand.command, 'gushenCompletion.saveSvnToGuthon');
  assert.match(record.sourceControl.inputBox.placeholder, /提交说明（可选）/);

  manager.ensure({...workspace(),sourceUpload:{enabled:false}});
  assert.equal(record.sourceControl.acceptInputCommand, undefined);
  manager.ensure({...workspace(),sourceUpload:undefined});
  assert.equal(record.sourceControl.acceptInputCommand, undefined);
  manager.ensure(workspace());
  assert.equal(record.sourceControl.acceptInputCommand.command, 'gushenCompletion.saveSvnToGuthon');
  manager.dispose();
});

test('keeps workspace routing compatible with current and legacy SCM provider IDs', () => {
  assert.equal(sourceControlId('products.demo'), 'guthon-svn-v3-products.demo');
  assert.equal(workspaceKeyFromSourceControlId('guthon-svn-v2-products.demo'), 'products.demo');
  assert.equal(workspaceKeyFromSourceControlId('guthon-svn-products.demo'), 'products.demo');
  assert.equal(workspaceKeyFromSourceControlId('git-demo'), '');
});

test('registers native Quick Diff for physical and virtual SVN documents', () => {
  const vscode = fakeVscode();
  const quickDiffProvider = {
    workspaces: [],
    statuses: [],
    setWorkspace(value) { this.workspaces.push(value.workspaceKey); },
    setStatus(workspaceKey, value) { this.statuses.push([workspaceKey, value]); },
  };
  const manager = new SvnScmManager({ vscode, backend: {}, quickDiffProvider });
  const record = manager.ensure(workspace());

  assert.equal(record.sourceControl.quickDiffProvider, quickDiffProvider);
  assert.equal(record.sourceControl.rootUri, undefined);
  assert.deepEqual(quickDiffProvider.workspaces, ['projects.demo']);
  manager._applyStatus(record, {
    ok: true,
    workspaceKey: 'projects.demo',
    clean: true,
    workingCopies: [],
    changes: [],
    groups: {},
  });
  assert.equal(quickDiffProvider.statuses[0][0], 'projects.demo');
  manager.dispose();
});

test('reconciles saves with backend status, including saves that restore clean SVN BASE', async () => {
  const vscode = fakeVscode();let scans=0;
  const manager = new SvnScmManager({ vscode, backend: {scmStatus:async()=>{scans+=1;return {ok:true,workspaceKey:'projects.demo',clean:true,workingCopies:[{id:'systems-domestic',clean:true}],changes:[],groups:{}};}} });
  const record = manager.ensure(workspace());
  manager._applyStatus(record,{ok:true,workspaceKey:'projects.demo',clean:false,workingCopies:[{id:'systems-domestic',clean:false}],changes:[{path:'pages/SYS-1/0/PG-1.json',workingCopyId:'systems-domestic'}],groups:{}});
  assert.equal(await manager.applySaved({changed:true,workspaceKey:'projects.demo',workingCopyId:'systems-domestic',sourcePath:'pages/SYS-1/0/PG-1.json'}),true);
  assert.equal(scans,1);assert.equal(record.status.clean,true);assert.equal(record.status.changes.length,0);
  manager.dispose();
});

test('shows SVN added, deleted and modified status decorations per resource', () => {
  const vscode = fakeVscode();
  const manager = new SvnScmManager({ vscode, backend: {} });
  const record = manager.ensure(workspace());
  manager._applyStatus(record, {
    ok: true,
    workspaceKey: 'projects.demo',
    clean: false,
    workingCopies: [],
    changes: [],
    groups: {
      LOCAL_MODIFIED: [{
        path: 'procedures/DS-1/demo/pkg/save.gss',
        item: 'modified',
        workingCopyId: 'datasources-0008',
        sourceType: 'procedure',
        sourceId: 'demo.pkg#save',
        funId: 'save',
        sourceName: '保存业务数据',
      }],
      EXTERNAL_MODIFIED: [{
        path: 'pages/SYS-1/PG-1.json',
        item: 'added',
        workingCopyId: 'systems-domestic',
        sourceType: 'page',
        sourceId: 'PG-1',
      }, {
        path: 'pages/SYS-1/deleted.json',
        item: 'deleted',
        workingCopyId: 'systems-domestic',
      }],
      CONFLICT: [{
        path: 'procedures/DS-1/demo/pkg/conflict.gss',
        item: 'conflicted',
        conflictKind: 'text',
        workingCopyId: 'datasources-0008',
      }],
    },
  });

  const resources = record.groups.get('subsystem-flat-0008').resourceStates;
  const modified = resources.find((item) => item.resourceUri.query.includes('save.gss'));
  const added = resources.find((item) => item.resourceUri.query.includes('PG-1.json'));
  const deleted = resources.find((item) => item.resourceUri.query.includes('deleted.json'));
  const conflict = resources.find((item) => item.resourceUri.query.includes('conflict.gss'));

  assert.equal(changeDiffStatus({ item: 'added' }).id, 'ADDED');
  assert.equal(changeDiffStatus({ item: 'deleted' }).id, 'DELETED');
  assert.equal(changeDiffStatus({ item: 'modified' }).id, 'MODIFIED');
  assert.equal(modified.decorations.iconPath.id, 'diff-modified');
  assert.match(modified.decorations.tooltip, /修改/);
  assert.equal(modified.contextValue, 'guthonSvn.LOCAL_MODIFIED.nexus');
  assert.equal(new URLSearchParams(modified.resourceUri.query).get('sourceType'), 'procedure');
  assert.equal(new URLSearchParams(modified.resourceUri.query).get('documentName'), null);
  const serviceComponent = changeUri(vscode, 'projects.demo', {
    path: 'pages/SYS-1/PG-GSS-1.gss',
    sourceType: 'page',
    sourceId: 'PG-GSS-1',
    sourceName: '拉取记录',
  }, 'LOCAL_MODIFIED');
  assert.equal(new URLSearchParams(serviceComponent.query).get('documentName'), '拉取记录.gss');
  assert.equal(added.decorations.iconPath.id, 'diff-added');
  assert.match(added.decorations.tooltip, /新增/);
  assert.equal(added.contextValue, 'guthonSvn.EXTERNAL_MODIFIED.nexus');
  assert.equal(deleted.decorations.iconPath.id, 'diff-removed');
  assert.match(deleted.decorations.tooltip, /删除/);
  assert.equal(deleted.contextValue, 'guthonSvn.EXTERNAL_MODIFIED');
  assert.equal(conflict.contextValue, 'guthonSvn.CONFLICT.text');
  assert.equal(conflict.command.command, 'gushenCompletion.openSvnConflictMerge');
  assert.equal(conflict.command.title, '打开 SVN 三方合并');
  assert.equal(conflict.command.arguments[0], conflict.resourceUri);
  manager.dispose();
});

test('opens legacy text conflicts in the merge editor when conflictKind is absent', () => {
  const vscode = fakeVscode();
  const manager = new SvnScmManager({ vscode, backend: {} });
  const record = manager.ensure(workspace());
  manager._applyStatus(record, {
    ok: true,
    workspaceKey: 'projects.demo',
    clean: false,
    workingCopies: [],
    changes: [],
    groups: {
      CONFLICT: [{
        path: 'pages/SYS-1/PG-1.json',
        item: 'conflicted',
        workingCopyId: 'systems-domestic',
      }],
    },
  });

  const [conflict] = record.groups.get('subsystem-flat-0008').resourceStates;
  assert.equal(conflict.contextValue, 'guthonSvn.CONFLICT.text');
  assert.equal(conflict.command.command, 'gushenCompletion.openSvnConflictMerge');
  manager.dispose();
});

test('keeps subsystem groups visible beside another SCM repository when the SVN workspace is clean', () => {
  const vscode = fakeVscode();
  const manager = new SvnScmManager({ vscode, backend: {} });
  const record = manager.ensure(workspace());

  manager._applyStatus(record, {
    ok: true,
    workspaceKey: 'projects.demo',
    clean: true,
    workingCopies: [],
    changes: [],
    groups: {},
    remoteChecked: true,
    remoteChanges: [],
  });

  const resources = record.groups.get('subsystem-flat-0008').resourceStates;
  assert.equal(resources.length, 1);
  assert.equal(resources[0].contextValue, 'guthonSvn.PLACEHOLDER');
  assert.equal(resources[0].command, undefined);
  assert.equal(record.sourceControl.count, 0);
  manager.dispose();
});

test('uses index-derived Chinese names and includes the module for generic main pages', () => {
  assert.equal(changeDisplayName({
    path: 'systems/SYS-1/pages/PG-1.json',
    sourceType: 'page',
    treePath: ['期现产品', '策略方案'],
    treeLabel: '主页面',
  }), '策略方案 · 主页面.json');
  assert.equal(changeDisplayName({
    path: 'datasources/DS-1/procedures/demo/pkg/save.gss',
    sourceType: 'procedure',
    funId: 'save',
    sourceName: '保存业务数据',
    treeLabel: 'save · 保存业务数据',
  }), 'save · 保存业务数据.gss');
});

test('keeps remote changes across local refreshes and replaces them after a remote check', async () => {
  const vscode = fakeVscode();
  const responses = [
    {
      ok: true,
      workspaceKey: 'projects.demo',
      changes: [],
      groups: {},
      remoteChecked: true,
      remoteChanges: [{ path: 'pages/SYS-1/PG-1.json', item: 'modified', workingCopyId: 'systems-domestic' }],
    },
    {
      ok: true,
      workspaceKey: 'projects.demo',
      changes: [],
      groups: {},
      remoteChecked: false,
      remoteChanges: [],
    },
  ];
  const backend = { scmStatus: async () => responses.shift() };
  const manager = new SvnScmManager({ vscode, backend });
  const record = manager.ensure(workspace());

  await manager.refreshRemote(workspace());
  assert.equal(record.groups.get('subsystem-flat-0008').resourceStates.length, 1);
  assert.deepEqual(record.groups.get('subsystem-flat-0008').resourceStates[0].command.arguments, [
    'projects.demo', 'pages/SYS-1/PG-1.json', true,
  ]);
  await manager.refresh(workspace());
  assert.equal(record.groups.get('subsystem-flat-0008').resourceStates.length, 1);
  assert.equal(record.sourceControl.count, 1);
  manager.dispose();
});

test('local and remote changes to the same indexed file retain distinct diff targets and actions', async () => {
  const vscode = fakeVscode();
  const change = {
    path: 'pages/SYS-1/PG-1.json', item: 'modified', workingCopyId: 'systems-domestic',
    sourceType: 'page', sourceId: 'PG-1', sourceName: '示例页面', selectable: true,
  };
  const manager = new SvnScmManager({ vscode, backend: {
    scmStatus: async () => ({ changes: [change], groups: { LOCAL_MODIFIED: [change] }, remoteChecked: false }),
  } });
  const record = manager.ensure(workspace());
  manager._applyStatus(record, {
    changes: [change], groups: { LOCAL_MODIFIED: [change] },
    remoteChecked: true, remoteChanges: [change],
  });
  // Local refreshes after cancelling the update must preserve remote rows.
  await manager.refresh(workspace());
  const [local, remote] = record.groups.get('subsystem-flat-0008').resourceStates;
  assert.equal(local.contextValue, 'guthonSvn.LOCAL_MODIFIED.nexus.selectable');
  assert.equal(remote.contextValue, 'guthonSvn.REMOTE');
  assert.notEqual(local.resourceUri.query, remote.resourceUri.query);
  assert.equal(local.command.arguments[2], false);
  assert.equal(remote.command.arguments[2], true);
  assert.equal(local.decorations.iconPath.id, 'diff-modified');
  assert.equal(remote.decorations.iconPath, undefined);
  assert.match(remote.decorations.tooltip, /远程变更/);
  assert.deepEqual(inlineCommands(remote.contextValue), ['gushenCompletion.updateSingleSvnChange']);
  assert.deepEqual(inlineCommands(local.contextValue), [
    'gushenCompletion.openSvnChangeInNexus',
    'gushenCompletion.revertSingleSvnChange', 'gushenCompletion.saveSelectedSvnNexusChanges',
  ]);
  manager.dispose();
});

for (const state of ['LOCAL_MODIFIED', 'EXTERNAL_MODIFIED']) {
  for (const indexed of [false, true]) {
    test(`safe ${state} file exposes submit, revert and view without requiring index identity (${indexed})`, () => {
      const manager = new SvnScmManager({ vscode: fakeVscode(), backend: {} });
      const record = manager.ensure(workspace());
      const change = {
        path: 'procedures/save.gss', item: 'modified', workingCopyId: 'datasources-0008',
        selectable: true, sessionManaged: state === 'LOCAL_MODIFIED',
        ...(indexed ? { sourceType: 'procedure', sourceId: 'demo#save' } : {}),
      };
      manager._applyStatus(record, { changes: [change], groups: { [state]: [change] } });
      const [resource] = record.groups.get('subsystem-flat-0008').resourceStates;
      const commands = inlineCommands(resource.contextValue);
      assert.ok(commands.includes('gushenCompletion.saveSelectedSvnNexusChanges'));
      assert.ok(commands.includes('gushenCompletion.revertSingleSvnChange'));
      assert.ok(commands.includes(indexed ? 'gushenCompletion.openSvnChangeInNexus' : 'gushenCompletion.showSvnDiff'));
      assert.equal(commands.includes('gushenCompletion.updateSingleSvnChange'), false);
      manager.dispose();
    });
  }
}

test('blocked local files, conflicts, untracked files and placeholders never expose submit or revert', () => {
  const manager = new SvnScmManager({ vscode: fakeVscode(), backend: {} });
  const record = manager.ensure(workspace());
  const groups = Object.fromEntries(['LOCAL_MODIFIED', 'EXTERNAL_MODIFIED', 'CONFLICT', 'UNTRACKED'].map((state) => [state, [{
    path: `${state}.gss`, item: state === 'CONFLICT' ? 'conflicted' : 'modified',
    selectable: false, workingCopyId: 'datasources-0008', sourceType: 'procedure', sourceId: state,
  }]]));
  manager._applyStatus(record, { changes: Object.values(groups).flat(), groups });
  for (const item of record.groups.get('subsystem-flat-0008').resourceStates) {
    assert.equal(inlineCommands(item.contextValue).includes('gushenCompletion.saveSelectedSvnNexusChanges'), false);
    assert.equal(inlineCommands(item.contextValue).includes('gushenCompletion.revertSingleSvnChange'), false);
  }
  manager._applyStatus(record, { changes: [], groups: {} });
  const [placeholder] = record.groups.get('subsystem-flat-0008').resourceStates;
  assert.deepEqual(inlineCommands(placeholder.contextValue), []);
  manager.dispose();
});

test('scoped remote refresh keeps other local changes but only displays selected remote changes', async () => {
  const vscode = fakeVscode();
  const calls = [];
  const backend = {
    scmStatus: async (workspaceKey, remote, options) => {
      calls.push({ workspaceKey, remote, options });
      if(!remote)return {ok:true,workspaceKey,clean:false,workingCopies:[{id:'systems-domestic',clean:false},{id:'datasources-0008',clean:false}],
        changes:[{path:'pages/SYS-1/local-page.json',item:'modified',workingCopyId:'systems-domestic'},{path:'procedures/DS-1/local.gss',item:'modified',workingCopyId:'datasources-0008'}],
        groups:{LOCAL_MODIFIED:[{path:'pages/SYS-1/local-page.json',item:'modified',workingCopyId:'systems-domestic'},{path:'procedures/DS-1/local.gss',item:'modified',workingCopyId:'datasources-0008'}]},remoteChecked:false};
      return {
        ok: true,
        workspaceKey,
        clean: false,
        workingCopies: [{ id: 'datasources-0008', clean: false }],
        changes: [{
          path: 'procedures/DS-1/local.gss',
          item: 'modified',
          workingCopyId: 'datasources-0008',
        }],
        groups: {
          LOCAL_MODIFIED: [{
            path: 'procedures/DS-1/local.gss',
            item: 'modified',
            workingCopyId: 'datasources-0008',
          }],
        },
        remoteChecked: true,
        remoteChanges: [{
          path: 'procedures/DS-1/remote.gss',
          item: 'modified',
          workingCopyId: 'datasources-0008',
        }],
      };
    },
  };
  const manager = new SvnScmManager({ vscode, backend });
  const record = manager.ensure(workspace());
  manager._applyStatus(record, {
    ok: true,
    workspaceKey: 'projects.demo',
    clean: false,
    workingCopies: [
      { id: 'datasources-0008', clean: true },
      { id: 'systems-domestic', clean: false },
    ],
    changes: [{
      path: 'pages/SYS-1/local-page.json',
      item: 'modified',
      workingCopyId: 'systems-domestic',
    }],
    groups: {
      LOCAL_MODIFIED: [{
        path: 'pages/SYS-1/local-page.json',
        item: 'modified',
        workingCopyId: 'systems-domestic',
      }],
    },
    remoteChecked: true,
    remoteChanges: [{
      path: 'pages/SYS-1/old-remote.json',
      item: 'modified',
      workingCopyId: 'systems-domestic',
    }],
  });

  await manager.refreshRemote(workspace(), { workingCopyIds: ['datasources-0008'] });

  assert.deepEqual(calls[0], {
    workspaceKey: 'projects.demo',
    remote: true,
    options: { workingCopyIds: ['datasources-0008'] },
  });
  assert.deepEqual(record.status.workingCopies.map((item) => item.id), [
    'systems-domestic', 'datasources-0008',
  ]);
  assert.deepEqual(record.status.changes.map((item) => item.path), [
    'pages/SYS-1/local-page.json', 'procedures/DS-1/local.gss',
  ]);
  assert.deepEqual(record.status.remoteChanges.map((item) => item.path), [
    'procedures/DS-1/remote.gss',
  ]);
  assert.equal(record.groups.get('subsystem-flat-0008').resourceStates.length, 3);
  manager.dispose();
});

test('deduplicates concurrent SCM reads and ignores an older response after a newer scope', async () => {
  const manager=new SvnScmManager({vscode:fakeVscode(),backend:{}});
  const pending=[];manager.backend.scmStatus=async()=>new Promise(resolve=>pending.push(resolve));
  const first=manager.refresh(workspace());const same=manager.refresh(workspace());
  assert.equal(pending.length,1);
  const latest=manager.refreshRemote(workspace());assert.equal(pending.length,2);
  pending[1]({ok:true,workspaceKey:'projects.demo',clean:true,changes:[],workingCopies:[],groups:{},remoteChecked:true,remoteChanges:[]});
  await latest;
  pending[0]({ok:true,workspaceKey:'projects.demo',clean:false,changes:[{path:'stale.gss'}],workingCopies:[],groups:{}});
  await Promise.all([first,same]);assert.equal(manager.record('projects.demo').status.clean,true);manager.dispose();
});

test('scoped refresh rereads all local working copies instead of retaining removed changes', async () => {
  let scans=0;const manager=new SvnScmManager({vscode:fakeVscode(),backend:{scmStatus:async()=>{scans+=1;return {ok:true,workspaceKey:'projects.demo',clean:true,workingCopies:[],changes:[],groups:{}};}}});
  const record=manager.ensure(workspace());manager._applyStatus(record,{ok:true,workspaceKey:'projects.demo',clean:false,workingCopies:[],changes:[{path:'old.gss',workingCopyId:'other'}],groups:{}});
  await manager.refresh(workspace(),{workingCopyIds:['selected']});assert.equal(scans,2);assert.deepEqual(record.status.changes,[]);manager.dispose();
});

for (const remoteFinishesFirst of [true, false]) {
  test(`remote empty response clears cached files during newer local refresh (${remoteFinishesFirst ? 'remote' : 'local'} finishes first)`, async () => {
    const pending = [];
    const manager = new SvnScmManager({ vscode: fakeVscode(), backend: {
      scmStatus: async (_key, remote) => new Promise(resolve => pending.push({ remote, resolve })),
    } });
    const record = manager.ensure(workspace());
    const clean = { ok: true, clean: true, changes: [], workingCopies: [], groups: {} };
    manager._applyStatus(record, { ...clean, remoteChecked: true,
      remoteChanges: [{ path: 'old.json', workingCopyId: 'systems-domestic', item: 'modified' }] });
    const remote = manager.refreshRemote(workspace());
    const local = manager.refresh(workspace());
    const remoteResult = { ...clean, remoteChecked: true, remoteChanges: [] };
    const change = { path: 'new-local.gss', workingCopyId: 'systems-domestic', item: 'modified' };
    const localResult = { ...clean, clean: false, changes: [change], groups: { LOCAL_MODIFIED: [change] }, remoteChecked: false };
    if (remoteFinishesFirst) {
      pending[0].resolve(remoteResult); await remote;
      pending[1].resolve(localResult); await local;
    } else {
      pending[1].resolve(localResult); await local;
      pending[0].resolve(remoteResult); await remote;
    }
    assert.deepEqual(record.status.remoteChanges, []);
    assert.deepEqual(record.status.changes, [change]);
    assert.equal(record.sourceControl.count, 1);
    assert.ok([...record.groups.values()].every(group => group.resourceStates.every(item => !item.contextValue.startsWith('guthonSvn.REMOTE'))));
    manager.dispose();
  });
}

test('explicit remote clearing invalidates an in-flight pre-update response', async () => {
  let finish;
  const manager = new SvnScmManager({ vscode: fakeVscode(), backend: {
    scmStatus: async () => new Promise(resolve => { finish = resolve; }),
  } });
  const record = manager.ensure(workspace());
  manager._applyStatus(record, { ok: true, clean: true, changes: [], workingCopies: [], groups: {}, remoteChecked: true, remoteChanges: [] });
  const remote = manager.refreshRemote(workspace());
  manager.clearRemote('projects.demo');
  finish({ ok: true, clean: true, changes: [], workingCopies: [], groups: {}, remoteChecked: true,
    remoteChanges: [{ path: 'old.json', workingCopyId: 'systems-domestic', item: 'modified' }] });
  await remote;
  assert.deepEqual(record.status.remoteChanges, []);
  assert.equal(record.sourceControl.count, 0);
  manager.dispose();
});
