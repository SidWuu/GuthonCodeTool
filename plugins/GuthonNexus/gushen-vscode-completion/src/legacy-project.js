const path = require('node:path');
const { operationTimer, limitedResultLines } = require('./output-logging');
const {randomUUID} = require('node:crypto');
const { ToolJsonClient } = require('./tool-json-client');
const { SvnBackendClient } = require('./svn/backend-client');
const { SvnCatalogTreeProvider, fragmentLabel } = require('./svn/catalog-tree');
const { SvnScmManager, isTextConflict } = require('./svn/scm-manager');
const { SvnVirtualFileSystem, SCHEME, fragmentIdentity,decodeIdentity } = require('./svn/virtual-fs');
const { SvnSourceWatcher } = require('./svn/source-watcher');
const { updateRemoteChanges } = require('./svn/remote-update');
const { ReadonlyDiffEditor } = require('./source/readonly-diff-editor');
const {SvnInheritanceView,SCHEME:SVN_INHERITANCE_SCHEME}=require('./svn/inheritance-view');
const { showPullHistory } = require('./pull-history-view');
const { createDatabaseSourceTree } = require('./database-source-tree');
const {DatabaseSourceEditor,SCHEME:DATABASE_SCHEME,databaseEditIdentity,ownsWorkcopyDocument}=require('./database-source-editor');
const {handleExcludedSource} = require('./database-excluded');
const { DatabaseScm, changeLabel, changeState, sameSource } = require('./database-scm');
const { UPLOAD_DISABLED } = require('./workspace-source-upload');
const { showWorkspaceSearch } = require('./workspace-search');
const { filterChildren } = require('./api/tree-filter');
const { selectUploadFiles } = require('./api/upload-review');
const { configureSourceConnection, configureSourceScope, parseSourceDatabaseUrl, validateRepositoryUrl } = require('./project-source-settings');

const categoryLabels = {page:'页面', procedure:'过程函数', 'system-script':'系统脚本', table:'表', view:'视图', skill:'Skill', public:'公共源码'};
const manifest = workspace => workspace?.sourceMode === 'svn' && workspace.checkoutLayout === 'manifest-working-copies';

function describeDatabaseConflicts(merge) {
    const labels = {collection:'集合成员或顺序', inheritance:'继承脚本', identity:'对象身份', value:'双方修改同一属性', script:'脚本修改重叠'};
    const rows = merge.conflicts.map(conflict => {
        if (conflict.kind === 'component_id') {
            return `控件 ID 重复 ${JSON.stringify(conflict.componentId)} · ${conflict.path} · ${conflict.otherPath}`;
        }
        const lines = conflict.lines?.length ? ` · 基线行 ${conflict.lines.join('、')}` : '';
        return `${conflict.path || '正文'} · ${labels[conflict.kind] || '内容冲突'}${lines}`;
    });
    const omitted = merge.conflictCount - rows.length;
    return [`发现 ${merge.conflictCount} 处三方合并冲突`, ...rows, ...(omitted > 0 ? [`另有 ${omitted} 处，打开差异继续核对`] : [])].join('\n');
}

function overwriteSummary(check) {
    const lines = [];
    if (check.manual) lines.push('当前内容由手动合并产生，请核对冲突位置。');
    if (check.warning) lines.push(check.warning);
    if (check.liveRevision) {
        const {version, author, time} = check.liveRevision;
        lines.push(`平台当前正文匹配签入记录 ${version} · ${author || '未知账号'} · ${time}`);
    }
    if (check.count) {
        lines.push(`有 ${check.count} 处改动可能退回历史值，涉及版本 ${check.versions.join('、')}`);
        for (const {path, start, end} of check.locations.slice(0, 8)) {
            const range = start ? ` · 平台第 ${start}${end > start ? '–' + end : ''} 行` : '';
            lines.push((path || '正文') + range);
        }
        if (check.count > 8) lines.push('其余位置请查看差异。');
    }
    return lines.join('\n');
}

function registerLegacyProjects({ vscode, context, getTool, processClient, databaseStatusProcessClient, sourceTree, getWorkspaces, getSelected, refreshProjects, runTool, getOutput, openToolDiagnostic, onStatus, databaseBridgeRequest, databasePublicationRequest, databasePublicationMode, reviewDatabaseUpload = selectUploadFiles }) {
  const client = new ToolJsonClient({ getTool, processClient });
  const backend = new SvnBackendClient({ getTool, processClient });
  const catalog = new SvnCatalogTreeProvider({ vscode, backend, listSvnWorkspaces: async () => {
    const selected = await getSelected();
    return manifest(selected) ? [selected] : [];
  } });
  let selected;
  const scopedScm = new SvnScmManager({ vscode, backend, onStatusChanged(key, status, workspace) {
    catalog.setStatus(key, status);
    onStatus?.(key, status, workspace);
  } });
  const documentHomes = new Map();
  const svnDiffEditor = new ReadonlyDiffEditor(vscode, 'guthon-svn-review-diff');
  const databaseDiffEditor = new ReadonlyDiffEditor(vscode, 'guthon-database-review-diff');
  const databasePageDiffEditor = new ReadonlyDiffEditor(vscode, 'guthon-database-page-diff');
  const inheritedSource=new SvnInheritanceView({vscode,backend});
  const virtualFs = new SvnVirtualFileSystem({ vscode, backend, onLoaded(uri) {
    if (!documentHomes.has(uri.toString())) documentHomes.set(uri.toString(), getTool()?.toolHome);
  }, onWillSave(key, sourcePath, uri) {
    if (documentHomes.get(uri.toString()) !== getTool()?.toolHome) throw new Error('数据目录已切换，请从所属项目重新打开 SVN 源码');
    pageEditors.get('svn')?.beforeCodeSave(uri);
    watcher.suppress(key, sourcePath);
  }, onSaved: async (key, result, uri, wasInherited) => {
    if (wasInherited && result.written) await backend.reindexFile(key, result.sourcePath);
    virtualFs.invalidate(key, false, uri);
    catalog.refresh(key);
    inheritedSource.invalidate(key);
    if (selected?.workspaceKey === key) await scopedScm.refresh(selected);
  } });
  const watcher = new SvnSourceWatcher({ vscode, backend, state: context.workspaceState, onChanged: async key => {
    catalog.refresh(key);
    virtualFs.invalidate(key, true);
    inheritedSource.invalidate(key);
    if (selected?.workspaceKey === key) await scopedScm.refresh(selected);
  } });
  const productDecoration=vscode.window.createTextEditorDecorationType?.({isWholeLine:true,
    backgroundColor:new vscode.ThemeColor('diffEditor.insertedLineBackground'),
    borderLeft:'2px solid rgba(120, 151, 181, 0.65)'});
  function decorateInheritance(editor) {
    if(!productDecoration || editor?.document.uri.scheme!==SCHEME)return;
    const fragment=virtualFs.cache.get(editor.document.uri.toString())?.inheritance;
    editor.setDecorations(productDecoration,fragment?[new vscode.Range(
      editor.document.positionAt(fragment.start),editor.document.positionAt(fragment.end))]:[]);
  }
  const subscriptions = [
    productDecoration,
    vscode.window.onDidChangeActiveTextEditor?.(decorateInheritance),
    vscode.workspace.onDidChangeTextDocument?.(event=>{
      if(event.document.uri.scheme!==SCHEME)return;
      virtualFs.trackDocumentChange(event);
      if(vscode.window.activeTextEditor?.document===event.document)decorateInheritance(vscode.window.activeTextEditor);
    }),
    vscode.workspace.registerTextDocumentContentProvider?.(SVN_INHERITANCE_SCHEME,inheritedSource),
    vscode.workspace.onDidCloseTextDocument?.(doc => documentHomes.delete(doc.uri.toString())),
    vscode.workspace.registerFileSystemProvider?.(SCHEME, virtualFs, { isCaseSensitive: true }),
    vscode.window.registerFileDecorationProvider?.(catalog),
    catalog.onDidChangeTreeData(() => sourceTree.refresh()),
  ];
  const run = (workspace, command, args, input) => client.run(workspace.workspaceKey, command, args, input);
  const databaseScope = (workspace,home = getTool()?.toolHome) => JSON.stringify([home,workspace.workspaceKey,workspace.root]);
  const databaseSyncs = new Set();
  const databaseReads = new Map();
  async function databaseRead(workspace, action) {
    const scope = databaseScope(workspace);
    if (databaseSyncs.has(scope)) throw new Error('当前 DATABASE 项目正在更新源码');
    const reads = databaseReads.get(scope) || new Set();
    databaseReads.set(scope, reads);
    const request = action();
    reads.add(request);
    try {
      return await request;
    } finally {
      reads.delete(request);
      if (!reads.size) databaseReads.delete(scope);
    }
  }
  const readDatabaseChanges = async workspace => (await databaseRead(workspace,
    () => run(workspace, 'legacy-source', ['review-workcopies']))).items;
  const databaseStatusClient = databaseStatusProcessClient && new ToolJsonClient({getTool,processClient:databaseStatusProcessClient});
  const readDatabaseStatus = databaseStatusClient && (async workspace => {
    const action = workspace.databaseCheckout ? 'review-workcopies' : 'local-changes';
    return (await databaseRead(workspace,
      () => databaseStatusClient.run(workspace.workspaceKey, 'legacy-source', [action]))).items;
  });
  const databaseScm = new DatabaseScm(vscode, async workspace=>workspace.databaseCheckout && readDatabaseStatus
    ? readDatabaseStatus(workspace) : readDatabaseChanges(workspace));
  let databaseEditor,databaseRegistration,databaseWatch,svnCodeSaved;
  const pageEditors=new Map();
  async function refreshDatabaseScm(key) {
    const scope = databaseScm.scope;
    if (!scope || scope.workspace.workspaceKey !== key || scope.home !== getTool()?.toolHome
        || databaseSyncs.has(databaseScope(scope.workspace,scope.home))) return;
    try {
        if(!readDatabaseStatus || !scope.workspace.databaseCheckout) {
            await databaseScm.refresh(scope);
            return;
        }
        const version=++scope.version;
        const status=await databaseTree.loadChanges(scope.workspace);
        if(databaseScm.scope!==scope || scope.version!==version)return;
        if(status.diagnostic)throw new Error(status.diagnostic);
        databaseScm.render(scope,status.items);
    }
    catch (error) { getOutput?.()?.appendLine(`DATABASE 源代码管理刷新：${error.message}`); }
  }
  function refreshDatabaseChanges(key,paths) {
    if (selected?.workspaceKey === key && databaseSyncs.has(databaseScope(selected))) return;
    databaseTree.refreshChanges(key,paths);
    sourceTree.refresh();
    return refreshDatabaseScm(key);
  }
  async function databaseChangesChanged(key,paths) {
    await Promise.all([
      refreshDatabaseChanges(key,paths),
      databaseEditor?.refresh(key,paths,error=>getOutput?.()?.appendLine(`DATABASE 差异刷新：${error.message}`)),
    ]);
  }
  async function withDatabaseSync(workspace, action) {
    const scope = databaseScope(workspace);
    if (databaseSyncs.has(scope)) throw new Error('当前 DATABASE 项目正在更新源码');
    databaseSyncs.add(scope);
    try {
      if (databaseWatch?.scope === scope) await databaseWatch.pause();
      const reads = databaseReads.get(scope);
      if (reads) await Promise.allSettled([...reads]);
      if (databaseScope(workspace) !== scope) throw new Error('数据目录已切换，请重新选择项目');
      if ((vscode.workspace.textDocuments || []).some(doc => doc.isDirty && doc.uri.scheme === 'file'
          && workspace.sourceRoots?.some(root => within(root.path, doc.uri.fsPath)))) {
        throw new Error('请先保存当前项目相关草稿，再更新源码');
      }
      return await action();
    } finally {
      databaseSyncs.delete(scope);
      if (databaseWatch?.scope === scope) databaseWatch.resume();
      else if (selected && databaseScope(selected) === scope) await refreshDatabaseChanges(workspace.workspaceKey);
    }
  }
  function watchDatabase(workspace) {
    const roots=workspace?.sourceMode==='database'
      ? [...new Set((workspace.databaseCheckout ? [workspace.checkoutPath] : [workspace.readonlyDir,workspace.workcopyDir]).filter(Boolean))] : [];
    const watchKey=roots.length ? JSON.stringify([getTool()?.toolHome,workspace.workspaceKey,roots]) : null;
    if(databaseWatch?.key===watchKey)return;
    databaseWatch?.dispose();databaseWatch=undefined;
    if(!watchKey || !vscode.workspace.createFileSystemWatcher || !vscode.RelativePattern)return;
    const pending=new Set();
    const pendingIndex=new Map();
    const home=getTool()?.toolHome;
    const scope=databaseScope(workspace,home);
    const paused=()=>databaseSyncs.has(scope);
    const current=()=>!disposed && home===getTool()?.toolHome && databaseWatch?.key===watchKey;
    let timer,active,refreshAfterSync=false,disposed=false;
    function schedule() {
      if (!current() || paused() || active || timer || (!pending.size && !refreshAfterSync)) return;
      timer=setTimeout(()=>{
        timer=undefined;
        if (paused() || !current()) return;
        const paths=new Set(pending);pending.clear();
        const events=new Map(pendingIndex);pendingIndex.clear();
        const synchronized=refreshAfterSync;refreshAfterSync=false;
        active=(async()=>{
          const files=[...events].filter(([,event])=>event!=='delete').map(([file])=>({path:file}));
          try {
            if (files.length) {
              const inspected=await run(workspace,'source-direct-edit',['inspect'],{files});
              if (!current()) return;
              if (paused()) {
                for (const [file,event] of events) if(!pendingIndex.has(file)) pendingIndex.set(file,event);
                return;
              }
              const versions=[];
              for (const item of inspected.files) {
                if (item.ok && item.indexedHash!==item.sourceHash) versions.push({path:item.path,sourceHash:item.sourceHash});
                else if (!item.ok && !synchronized && events.get(item.path)==='change')
                  getOutput?.()?.appendLine(`DATABASE 本地源码索引：${item.path} · ${item.error}`);
              }
              if (versions.length) {
                const result=await run(workspace,'source-direct-edit',['refresh'],{files:versions});
                for (const item of result.files) if(!item.ok)
                  getOutput?.()?.appendLine(`DATABASE 本地源码索引：${item.path} · ${item.error}`);
              }
            }
          } catch(error) {
            if (error.code!=='ENOENT') getOutput?.()?.appendLine(`DATABASE 本地源码索引刷新：${error.message}`);
          } finally {
            if (current() && paused()) for (const file of paths) pending.add(file);
          }
          if (current() && !paused()) await Promise.all([
            databaseChangesChanged(workspace.workspaceKey,paths),
            pageEditors.get('database')?.statusChanged(workspace.workspaceKey),
          ]);
        })().catch(error=>getOutput?.()?.appendLine(`DATABASE 本地源码刷新：${error.message}`))
          .finally(()=>{active=undefined;schedule();});
      },150);
    }
    const watched=workspace.databaseCheckout ? '**/{raw.json,source.vm}' : '**/{raw.json,source.vm,source.css,*.js,*.sql,*.vm}';
    // Subscriptions only collect paths while paused. Disposing them here
    // would lose edits made by other applications during a long pull.
    const watchers = roots.map(root=>{
      const watcher=vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root,watched));
      const changed=(uri,event)=>{
        if(!current() || !within(root,uri.fsPath))return;
        pending.add(path.relative(root,uri.fsPath).split(path.sep).join('/'));
        const filename=path.basename(uri.fsPath);
        const scriptProjection=path.basename(path.dirname(uri.fsPath))==='scripts';
        const eligible=workspace.databaseCheckout ? filename==='source.vm' && !scriptProjection
          : root===workspace.workcopyDir && (['source.vm','source.css','source.js'].includes(filename)
            || scriptProjection && /\.(js|sql|vm)$/i.test(filename));
        if (eligible) pendingIndex.set(uri.fsPath,event);
        schedule();
      };
      watcher.onDidCreate(uri=>changed(uri,'create'));
      watcher.onDidChange(uri=>changed(uri,'change'));
      watcher.onDidDelete(uri=>changed(uri,'delete'));
      return watcher;
    });
    databaseWatch={key:watchKey,scope,
      pause(){clearTimeout(timer);timer=undefined;return active;},
      resume(){refreshAfterSync=true;schedule();},
      dispose(){disposed=true;clearTimeout(timer);for(const watcher of watchers)watcher.dispose();}};
  }
  function assertSavedDatabaseWorkcopy(workspace, identity, includeEditor = true) {
    if (vscode.workspace.textDocuments.some(doc=>doc.isDirty && (ownsWorkcopyDocument(workspace,identity,doc)
        || includeEditor && databaseEditor?.owns(identity,doc)))) {
      throw new Error(workspace.databaseCheckout ? '本地源码有未保存的修改，请先保存并核对' : '工作副本中有未保存的修改，请先保存并核对');
    }
    if (includeEditor && pageEditors.get('database')?.hasUnsavedDrafts(identity.workspaceKey, identity.home, identity.sourcePath)) {
      throw new Error('此页面有未保存的草稿，请先保存并核对');
    }
  }
  async function databaseRequest(identity,action,payload) {
    const workspace=(await getWorkspaces()).find(value=>value.workspaceKey===identity.workspaceKey);
    if(workspace?.sourceMode!=='database' || workspace.root!==identity.root || identity.home!==getTool()?.toolHome)
      throw new Error('DATABASE 项目来源已变化，请重新打开源码');
    const publishing=action==='publish-preview' || action==='publish-confirm';
    const reverting=action==='revert-preview' || action==='revert-confirm';
    const merging=action==='merge-preview' || action==='merge-confirm';
    const reapplying=action==='reapply-preview' || action==='reapply-confirm';
    if (action.startsWith('excluded-') || action==='edit-save' || publishing || reverting || merging || reapplying) assertSavedDatabaseWorkcopy(workspace, identity, action!=='edit-save');
    const {recordId,sourceId,sourcePath}=identity;
    const result = await run(workspace,'legacy-source',[action],{recordId,sourceId,sourcePath,...payload});
    if (result.receiptWarning) vscode.window.showWarningMessage(result.receiptWarning);
    return result;
  }
  function databaseCodeEditor() {
    if(!databaseEditor) {
      databaseEditor=new DatabaseSourceEditor({vscode,getTool,request:databaseRequest,
        beforeSave:uri=>pageEditors.get('database')?.beforeCodeSave(uri),
        onSave:async (uri,identity)=>{
          try {
            await databaseChangesChanged(identity.workspaceKey,new Set([identity.sourcePath]));
            await pageEditors.get('database')?.codeSaved(uri);
          }
          catch(error){vscode.window.showErrorMessage(error.message);}
        }});
      databaseRegistration=vscode.workspace.registerFileSystemProvider(DATABASE_SCHEME,databaseEditor,{isCaseSensitive:true});
    }
    return databaseEditor;
  }
  function pageEditorFor(mode) {
    if(pageEditors.has(mode))return pageEditors.get(mode);
    const {PageEditorController}=require('./page-editor/controller');
    const database=mode==='database';
    const editor=new PageEditorController({vscode,context,platformReference:false,
      baselineLabel:database?'DATABASE 同步基线':'SVN BASE',
      showSourceDiff:database ? identity=>compareDatabaseIdentity(identity,true) : undefined,
      copySavedFragment:database ? async (identity,pointer,sourceHash)=>{
        const result=await databaseRequest(identity,'edit-read',{pointer});
        if(result.sourceHash!==sourceHash || !result.editable || typeof result.content!=='string')
          throw new Error('本地片段已变化或为继承只读内容，请重新比较');
        await vscode.env.clipboard.writeText(result.content);
      } : undefined,
      copySavedFieldBatch:database ? async (identity,fieldBatchPointer,sourceHash,baseRevision)=>{
        const result=await databaseRequest(identity,'edit-comparison',{design:true,fieldBatchPointer,sourceHash,baseRevision});
        if (result.sourceHash!==sourceHash || typeof result.clipboard!=='string')
          throw new Error('字段改动已变化，请重新比较');
        await vscode.env.clipboard.writeText(result.clipboard);
      } : undefined,
      virtualFs:database?databaseCodeEditor():{open:(identity,options)=>virtualFs.open({...identity,sourceNamespace:undefined},options)},
      ownsDocument:(identity,document)=>{
        if(database) {
          if(document.uri.scheme===DATABASE_SCHEME)return databaseCodeEditor().owns(identity,document);
          return ownsWorkcopyDocument({workcopyDir:identity.workcopyDir},identity,document);
        }
        if(document.uri.scheme==='file')return path.resolve(document.uri.fsPath)===path.resolve(identity.checkoutPath,identity.sourcePath);
        if(document.uri.scheme!==SCHEME)return false;
        const other=decodeIdentity(document.uri);
        return other.workspaceKey===identity.workspaceKey && other.sourceId===identity.sourceId
          && other.workingCopyId===identity.workingCopyId;
      },
      requestPage:async (identity,request)=>{
        if(identity.home!==getTool()?.toolHome)throw new Error('本地数据目录已切换，请重新打开页面');
        const {action,sourceHash,editToken,operations,idempotencyKey}=request;
        if(database)return databaseRequest(identity,`edit-${{open:'read',comparison:'comparison',preview:'preview',save:'save'}[action]}`,
          {design:true,sourceHash:sourceHash || editToken,operations});
        const workspace=(await getWorkspaces()).find(value=>value.workspaceKey===identity.workspaceKey);
        if(workspace?.sourceMode!=='svn' || workspace.checkoutPath!==identity.checkoutPath)
          throw new Error('SVN 项目来源已变化，请重新打开页面');
        const payload=action==='open'||action==='comparison' ? {action,sourceNamespace:identity.sourceNamespace,
          sourceId:identity.sourceId,...(sourceHash?{sourceHash}:{})} : {action,editToken,operations,...(idempotencyKey?{idempotencyKey}:{})};
        return backend.run(identity.workspaceKey,['page-editor'],payload);
      },
      onSaved:async (key,sourcePath)=>{
        if(database)return databaseChangesChanged(key,new Set([sourcePath]));
        catalog.refresh(key);virtualFs.invalidate(key,true);
        sourceTree.refresh();
      }});
    pageEditors.set(mode,editor);
    if(!database)svnCodeSaved=vscode.workspace.onDidSaveTextDocument?.(doc=>{
      if(doc.uri.scheme===SCHEME)void editor.codeSaved(doc.uri).catch(error=>vscode.window.showErrorMessage(error.message));
    });
    return editor;
  }
  async function editDatabase(workspace,item) {
    const identity=databaseEditIdentity(workspace,item,getTool()?.toolHome);
    let pointer=item.pointer;
    if (identity.sourceType==='page' && !pointer) {
      const {defaultFragment}=await databaseRequest(identity,'edit-read',{resolveDefaultFragment:true});
      if (!defaultFragment) return pageEditorFor('database').open(identity);
      pointer=defaultFragment.pointer;
    }
    return databaseCodeEditor().open({...identity,jsonPointer:pointer},{lineNumber:item.line});
  }
  function editSvnPage(workspace,object) {
    const identity={...object,workspaceKey:workspace.workspaceKey,checkoutPath:workspace.checkoutPath,
      home:getTool()?.toolHome,workingCopyId:object.workingCopyId || object.scopeEntryId};
    return pageEditorFor('svn').open(identity);
  }
  async function showRawDatabaseDiff({identity, before, after, title, extension, editable, editorOptions}) {
    const rightUri = editable ? await databaseCodeEditor().uriFor({
        ...identity, ...(identity.sourceType === 'page' && extension === 'gss' ? {jsonPointer:'/compScript'} : {}),
    }) : undefined;
    await databaseDiffEditor.show(before, after, {
        beforeName:`baseline.${extension}`, afterName:`workcopy.${extension}`, title, rightUri, editorOptions,
    });
    return rightUri;
  }
  async function showDatabaseRawPageDiff() {
    const input = vscode.window.tabGroups?.activeTabGroup?.activeTab?.input;
    const snapshot = databasePageDiffEditor.contextFor(input?.original);
    if (!snapshot) throw new Error('请先打开 DATABASE PAGE 可读差异');
    const {identity} = snapshot;
    const workspace = await getSelected();
    if (identity.home !== getTool()?.toolHome || workspace?.workspaceKey !== identity.workspaceKey
        || workspace.root !== identity.root || workspace.sourceMode !== 'database') {
      throw new Error('当前 DATABASE 项目已切换，请重新打开比较');
    }
    if (snapshot.editable && snapshot.sourceHash) {
      const current = await databaseRequest(identity, 'edit-read', {});
      if (current.sourceHash !== snapshot.sourceHash) throw new Error('工作副本已变化，请重新打开比较');
    }
    return showRawDatabaseDiff({...snapshot, title:`${snapshot.title} · 原始源码对比`});
  }
  async function showDatabaseDiff(identity, result, title, {editable = false, editorOptions, raw = false} = {}) {
    const isPage = identity.sourceType === 'page';
    const snapshot = {identity, before:result.baseContent, after:result.content, title,
      extension:isPage ? 'json' : 'gss', editable, editorOptions, sourceHash:result.sourceHash};
    if (isPage) {
      let models = [];
      try { models = [snapshot.before, snapshot.after].map(content => JSON.parse(content)); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      if (models.length && models.every(model => String(model?.pageType) === '0')) {
        const [before, after] = models.map(model => model.compScript ?? '');
        return showRawDatabaseDiff({...snapshot, before, after, extension:'gss'});
      }
      if (raw) return showRawDatabaseDiff(snapshot);
      const {before, after} = snapshot;
      const projection = await databaseRequest(identity, 'page-diff', {before, after, ...(identity.pageAlias ? {pageAlias:identity.pageAlias} : {})});
      if (projection.view === 'readable') {
        return databasePageDiffEditor.show(projection.before, projection.after, {
          beforeName:'baseline.md', afterName:'candidate.md', title:`${title} · PAGE 可读差异`, editorOptions, context:snapshot,
        });
      }
      if (projection.message) void vscode.window.showWarningMessage(projection.message);
    }
    return showRawDatabaseDiff(snapshot);
  }
  function compareDatabaseSource(workspace,item, compareMirror = false, editable = false, editorOptions) {
    return compareDatabaseIdentity(databaseEditIdentity(workspace,item,getTool()?.toolHome),compareMirror,editable,editorOptions);
  }
  async function compareDatabaseIdentity(identity, compareMirror, editable = false, editorOptions) {
    const result=await databaseRequest(identity,'edit-comparison',
      {publicationDiff:identity.sourceType === 'page', compareMirror, ...(identity.sourceType === 'page' ? {pageSnapshots:true} : {})});
    if (!result.available) {
      void vscode.window.showWarningMessage('同步基线不可用，无法比较本地源码');
      return;
    }
    if (!result.changed) {
      void vscode.window.showInformationMessage('没有本地源码差异');
      return;
    }
    const base=identity.databaseCheckout ? '谷神同步基线'
      : compareMirror?'当前同步镜像':result.trustedBaseline?'编辑基线':'当前同步镜像（历史基线未知）';
    await showDatabaseDiff(identity, result, `${identity.documentName} · ${base} ↔ 本地源码`, {editable, editorOptions});
    return result;
  }
  async function resolveDatabaseMerge(workspace, record) {
      const home = getTool()?.toolHome;
      const checkScope = async () => {
          const current = await getSelected();
          if (home !== getTool()?.toolHome || current?.workspaceKey !== workspace.workspaceKey
              || current.root !== workspace.root || current.sourceMode !== 'database') {
              throw new Error('当前 DATABASE 项目已切换，请重新选择源码');
          }
      };
      await checkScope();
      const fresh = (await readDatabaseChanges(workspace)).find(item => item.sourcePath === record.sourcePath
          && item.sourceId === record.sourceId && item.sourceType === record.sourceType);
      if (fresh?.outOfScope) {
          await checkScope();
          const identity = databaseEditIdentity(workspace, {record:fresh}, home);
          return handleExcludedSource({
              vscode, workspace, record:fresh, checkScope, diffEditor:databaseDiffEditor,
              request:(operation, payload) => databaseRequest(identity, operation, payload),
              configure:() => action(workspace, 'scope'),
              refresh:async () => {
                  databaseTree.refresh();
                  sourceTree.refresh();
                  await refreshDatabaseScm(workspace.workspaceKey);
              },
          });
      }
      if (!fresh || !(fresh.needsMerge || fresh.needsReview)) {
          return vscode.window.showInformationMessage('此源码没有需要处理的双边改动');
      }
      await checkScope();
      const identity = databaseEditIdentity(workspace, {record:fresh}, home);
      const item = {record:fresh};
      const comparison = await compareDatabaseSource(workspace, item, true);
      if (!comparison) return;
      await checkScope();
      const keep = '保留本地内容';
      const mirror = '采用同步镜像内容';
      const edit = '打开原始源码手工合并';
      const picked = await vscode.window.showQuickPick([
          {label:keep, action:'manual', description:'使用已保存的本地源码，并将当前同步源码设为编辑基线'},
          {label:mirror, action:'mirror', description:'以当前同步源码覆盖本地源码'},
          {label:edit, action:'edit', description:'在右侧编辑并保存本地源码'},
          {label:'自动合并', action:'auto', description:'根据编辑基线合并两边的改动，预览后保存到本地源码'},
      ], {title:`处理 DATABASE 源码冲突 · ${changeLabel(record)}`, placeHolder:'左侧为当前同步源码，右侧为已保存的本地源码'});
      if (!picked) return;
      await checkScope();
      let resolution = picked.action;
      let preview;
      if (resolution !== 'edit') {
          preview = await databaseRequest(identity, 'merge-preview', {resolution,
              expectedMirrorHash:comparison.baseHash, expectedSourceHash:comparison.sourceHash});
          if (preview.state === 'CONFLICT' || preview.state === 'NO_BASELINE') {
              const detail = preview.state === 'CONFLICT' ? describeDatabaseConflicts(preview) : '缺少可核验的编辑基线';
              if (await vscode.window.showWarningMessage('此源码需要人工合并', {modal:true, detail}, edit) !== edit) return;
              resolution = 'edit';
          }
      }
      const manualEditing = resolution === 'edit';
      if (manualEditing) {
          await checkScope();
          const rightUri = await showDatabaseDiff(identity, comparison,
              `${identity.documentName} · 当前同步源码 ↔ 本地源码 · 手工合并`, {editable:true, raw:true});
          if (!comparison.baseHash) return;
          if (await vscode.window.showInformationMessage(`${changeLabel(record)} · 在右侧保存合并结果后，选择保留本地内容`, keep) !== keep) return;
          await checkScope();
          resolution = 'manual';
          const expectedSourceHash = databaseCodeEditor().record(rightUri).value.sourceHash;
          preview = await databaseRequest(identity, 'merge-preview', {resolution, expectedMirrorHash:comparison.baseHash, expectedSourceHash});
      }
      if (preview.state !== 'READY') {
          await refreshDatabaseChanges(workspace.workspaceKey);
          return vscode.window.showInformationMessage('此源码没有需要处理的双边改动');
      }
      if (!manualEditing) {
          await checkScope();
          if (resolution === 'mirror') {
              if (await vscode.window.showWarningMessage(
                  `${changeLabel(record)} · 使用当前同步源码覆盖本地已保存内容？`, {modal:true}, mirror) !== mirror) return;
          } else {
              if (resolution === 'auto') await showDatabaseDiff(identity, preview, `${identity.documentName} · 本地源码 ↔ 自动合并候选`);
              const confirm = resolution === 'auto' ? '保存自动合并结果' : keep;
              if (await vscode.window.showInformationMessage(`${changeLabel(record)} · 核对差异后确认本地合并`, confirm) !== confirm) return;
          }
      }
      await checkScope();
      const result = await databaseRequest(identity, 'merge-confirm', {resolution, reviewId:preview.reviewId});
      if (!['MERGED','BASELINE_PENDING'].includes(result.state)) throw new Error('同步镜像或工作副本已变化，请重新审阅后合并');
      await databaseChangesChanged(workspace.workspaceKey, new Set([record.sourcePath]));
      await pageEditors.get('database')?.sourceChanged(workspace.workspaceKey, [record.sourcePath]);
      if (result.state === 'MERGED') return vscode.window.showInformationMessage('本地合并已完成');
  }
  const databaseTree=createDatabaseSourceTree({vscode,sourceTree,getWorkspaces,getSelected,getTool,
    run:(workspace,command,args,input)=>databaseRead(workspace,()=>run(workspace,command,args,input)),
    readStatus:readDatabaseStatus,onStatusChanged:workspace=>{
        if(selected?.workspaceKey===workspace.workspaceKey && selected?.root===workspace.root)sourceTree.refresh();
    },
    edit:editDatabase,compareSource:compareDatabaseSource,resolveConflict:resolveDatabaseMerge,
    openCopy:(workspace,item)=>databaseCodeEditor().open(databaseEditIdentity(workspace,item,getTool()?.toolHome))});
  function sourceSettingsRequest(workspace) {
    const home = getTool()?.toolHome;
    return payload => {
      const tool = getTool();
      if (!home || tool?.toolHome !== home) throw new Error('数据目录已切换，请重新打开项目卡片或项目设置');
      return run(workspace,'workspace-source-settings',[],payload);
    };
  }

  async function login(workspace, {serverUrl, userId, password}) {
    if (!['database','svn'].includes(workspace.sourceMode) || workspace.configuration?.schemaVersion!==3) {
      throw new Error('当前项目不支持卡片登录');
    }
    if (typeof serverUrl!=='string' || typeof userId!=='string' || !userId.trim()
        || typeof password!=='string' || !password) throw new Error('请填写连接地址、用户名和密码');
    let connection;
    if (workspace.sourceMode==='database') connection=parseSourceDatabaseUrl(serverUrl);
    else {
      const error=validateRepositoryUrl(serverUrl,false);
      if(error) throw new Error(error);
      connection={repositoryUrl:serverUrl.trim()};
    }
    const request=sourceSettingsRequest(workspace);
    const current=await request({action:'show'});
    if(current?.ok!==true || current.workspaceKey!==workspace.workspaceKey || current.sourceMode!==workspace.sourceMode) {
      throw new Error('源码连接设置与当前项目不一致');
    }
    const saved=await request({action:'login',sourceMode:current.sourceMode,revision:current.revision,
      connection:{...connection,username:userId.trim(),password}});
    if(saved?.ok!==true) throw new Error('后端未确认登录和连接设置保存');
    await refreshProjects();
  }
  const report = async (value, language = 'json') => {
    const content = language === 'json' ? JSON.stringify(value, null, 2) : value;
    return vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language, content }), { preview: true });
  };
  function showSourceResult(workspace, title, lines) {
    const name = workspace.displayName;
    const key = workspace.workspaceKey;
    getOutput?.()?.showResult?.(title, [`工作区：${name && name !== key ? `${name} · ${key}` : key}`, ...lines]);
  }

  async function pickChange(workspace) {
    const status = manifest(workspace) ? await backend.scmStatus(workspace.workspaceKey)
      : (await backend.run(workspace.workspaceKey, ['status'])).status;
    const entries = status.changes || [];
    if (!entries.length) return vscode.window.showInformationMessage('当前项目没有 SVN 本地变更');
    const choice = await vscode.window.showQuickPick(entries.map(item => ({
      label:item.path, description:item.state || item.item, item,
    })), { title: workspace.displayName + ' · SVN 本地变更' });
    if (!choice) return;
    if (manifest(workspace)) {
      const operations = [{label:'查看差异', value:'diff'}];
      if (workspace.capabilities?.['svn.revert']) operations.push({label:'审阅并撤销修改', value:'revert'});
      if (choice.item.state === 'CONFLICT' && workspace.capabilities?.['svn.edit']) {
        operations.push({label:'标记人工合并已完成', value:'resolve'});
      }
      const operation = await vscode.window.showQuickPick(operations, { title: choice.item.path });
      if (operation?.value === 'diff') return diff(workspace, choice.item.path);
      if (operation?.value === 'revert') return review(workspace, 'revert', { sourcePath: choice.item.path });
      if (operation?.value === 'resolve') return resolveConflict(workspace, choice.item.path);
      return;
    }
    return report((await backend.run(workspace.workspaceKey, ['status', '--diff'])).status.diff || '', 'diff');
  }

  async function diff(workspace, sourcePath, { remote = false, raw = false } = {}) {
    if (!sourcePath) throw new Error('请选择一个 SVN 变更文件');
    const difference = await backend.diff(workspace.workspaceKey, sourcePath, remote);
    const [before, after, readableBefore, readableAfter] = remote
      ? [difference.localContent, difference.remoteContent, difference.readableLocalContent, difference.readableRemoteContent]
      : [difference.baseContent, difference.workingContent, difference.readableBaseContent, difference.readableWorkingContent];
    if (difference.workspaceKey !== workspace.workspaceKey || difference.path !== sourcePath
      || typeof before !== 'string' || typeof after !== 'string') {
      throw new Error('SVN 差异响应与当前文件不一致或缺少源码');
    }
    const readable = !raw && readableBefore !== readableAfter
      && typeof readableBefore === 'string' && (readableBefore !== '' || before === '')
      && typeof readableAfter === 'string' && (readableAfter !== '' || after === '');
    const extension = readable ? '.md' : (path.posix.extname(sourcePath) || '.txt');
    const beforeLabel = remote ? '工作副本' : 'SVN BASE';
    const afterLabel = remote ? 'SVN HEAD' : '工作副本';
    await svnDiffEditor.show(readable ? readableBefore : before, readable ? readableAfter : after, {
      beforeName: `${beforeLabel}${extension}`,
      afterName: `${afterLabel}${extension}`,
      title: `${sourcePath} · ${readable ? 'PAGE 可读差异' : 'SVN 原始差异'} · ${beforeLabel} ↔ ${afterLabel}`,
      editorOptions: { preview: false },
    });
  }

  async function review(workspace, action, { sourcePath, workingCopyIds, scopeLabel } = {}) {
    if (action === 'platform-save' && workspace.sourceUpload?.enabled === false) throw new Error(UPLOAD_DISABLED);
    const key = workspace.workspaceKey;
    const toolHome = getTool()?.toolHome;
    if (workingCopyIds?.length === 0) return vscode.window.showInformationMessage('当前 SVN 分组没有工作副本');
    const dirty = (vscode.workspace.textDocuments || []).some(doc => doc.isDirty &&
      (doc.uri.scheme === SCHEME && doc.uri.authority === key || doc.uri.scheme === 'file' &&
        workspace.sourceRoots?.some(root => within(root.path, doc.uri.fsPath))));
    if (dirty) throw new Error('请先保存当前 SVN 项目的草稿，再审阅文件');
    const session = await backend.run(key, ['scm-session']);
    const preview = await backend.preview(key, action, session.sessionId, { workingCopyIds });
    let candidates = (preview.candidates || []).filter(item =>
      (!sourcePath || item.path === sourcePath) && (!workingCopyIds || workingCopyIds.includes(item.workingCopyId)));
    if (preview.blockers?.length || preview.pendingDeliveries?.length) {
      showSourceResult(workspace, 'SVN 源码审阅结果', [
        ...limitedResultLines(preview.blockers || [], item => [item.path, item.state || item.item].filter(Boolean).join(' · ')),
        ...limitedResultLines(preview.pendingDeliveries || [], item => `待核对回执 ${item.deliveryId} · ${item.status}`),
      ]);
      if (preview.pendingDeliveries?.length) throw new Error('存在待核对的 SVN 提交记录，请先查看操作记录');
    }
    if (!candidates.length) return vscode.window.showInformationMessage('当前没有符合条件的 SVN 文件');
    const scope = scopeLabel ? `${workspace.displayName} · ${scopeLabel}` : workspace.displayName;
    if (sourcePath) {
      if (candidates.length !== 1) throw new Error('所选路径对应多个 SVN 候选，请刷新后重试');
    } else {
      const task = action === 'platform-save' ? '选择本次提交到 SVN 的文件' : '选择本次撤回的文件';
      const choices = await vscode.window.showQuickPick(candidates.map(item => ({
        label: item.path, description: item.workingCopyId, item,
      })), { canPickMany: true, title: `${scope} · ${task}` });
      if (!choices?.length) return;
      candidates = choices.map(choice => choice.item);
    }
    if (action === 'revert') {
      for (const candidate of candidates) await diff(workspace, candidate.path);
    }
    const ids = candidates.map(candidate => candidate.id);
    const confirmation = action === 'platform-save' ? '提交 SVN' : '撤回修改';
    let message;
    if (action === 'platform-save') {
      message = await vscode.window.showInputBox({title:'输入 SVN 提交说明',validateInput:value=>value.trim()?'':'请输入提交说明'});
      if (!message?.trim()) return;
    }
    if (await vscode.window.showWarningMessage(
      `${scope} · ${confirmation} ${ids.length} 个文件`,
      { modal: true, detail: candidates.map(candidate => candidate.path).join('\n') }, confirmation) !== confirmation) return;
    if (toolHome !== getTool()?.toolHome) throw new Error('数据目录已切换，请重新审阅 SVN 修改');
    const title = action === 'platform-save' ? 'SVN 提交结果' : 'SVN 撤回结果';
    const output = getOutput?.();
    const options = { onOutput: value => output?.append(value) };
    let result;
    try {
      result = action === 'platform-save'
        ? await backend.platformSave(key, preview, ids, message, options)
        : await backend.revert(key, preview, ids, options);
    } catch (error) {
      showSourceResult(workspace, title, ['未完成', error.message]);
      throw error;
    }
    const revisions = result.revisions || (result.revision ? [result.revision] : []);
    showSourceResult(workspace, title, [
      `${action === 'platform-save' ? '已提交' : '已撤回'} ${ids.length} 个文件`,
      result.deliveryId && `回执编号：${result.deliveryId}`,
      revisions.length && `SVN revision：${revisions.map(revision => `r${revision}`).join('、')}`,
      candidates.length === 1 && candidates[0].path,
    ]);
    await refreshProjects();
  }

  async function update(workspace, sourcePath, nodePaths) {
    const key = workspace.workspaceKey;
    const dirty = (vscode.workspace.textDocuments || []).some(doc => doc.isDirty &&
      (doc.uri.scheme === SCHEME && doc.uri.authority === key ||
       doc.uri.scheme === 'file' && workspace.sourceRoots?.some(root => within(root.path,doc.uri.fsPath))));
    if (dirty) throw new Error('请先保存当前项目相关草稿，再更新源码');
    if (workspace.sourceMode === 'database') {
      const synchronized = await withDatabaseSync(workspace, async () => {
        const completed = await runTool('sync-all', [], true, key);
        await refreshProjects();
        return completed;
      });
      if (synchronized) await reviewDatabaseMerge(workspace);
      return;
    } else {
      const args = nodePaths ? ['refresh-node'] : sourcePath ? ['refresh','--path',sourcePath] : [manifest(workspace) && !workspace.scopeManifestReady ? 'sync-from-config'
        : manifest(workspace) && !workspace.workingCopies?.length ? 'init'
        : !manifest(workspace) && !workspace.index?.ready ? 'init' : 'refresh'];
      const output = getOutput();
      output.show(true);
      output.appendLine(`SVN · ${workspace.displayName} · ${args[0]} · ${workspace.checkoutPath}`);
      try {
        await backend.run(key, args, nodePaths?{paths:nodePaths}:undefined, {onOutput: value => output.append(value)});
        showSourceResult(workspace, 'SVN 源码更新结果', [
          '源码与索引已更新', sourcePath,
          nodePaths?.length && `同步范围 ${nodePaths.length} 项`,
        ]);
      } catch (error) {
        output.appendLine(`SVN · ${workspace.displayName} · 更新失败：${error.message}`);
        throw error;
      }
      catalog.refresh(key);
      virtualFs.invalidate(key, true);
      inheritedSource.invalidate(key);
      vscode.window.showInformationMessage(`${workspace.displayName}：SVN 源码与索引已更新`);
    }
    await refreshProjects();
  }

  async function updateNode(workspace,item) {
    if(workspace.sourceMode==='database') {
      const payload=databaseTree.syncTarget(workspace,item);
      const output=getOutput();output.show(true);
      output.appendLine(`DATABASE · ${workspace.displayName} · 同步 ${item.label}`);
      await withDatabaseSync(workspace, async () => {
        try {
          await client.run(workspace.workspaceKey,'legacy-source',['sync-node'],payload,{
            onOutput:value=>output.append(value),timeoutMs:1800000});
        } catch(error) {output.appendLine(error.message);throw error;}
        databaseTree.refresh();
        await refreshProjects();
      });
      if (await reviewDatabaseMerge(workspace, item)) return;
      return vscode.window.showInformationMessage(`${workspace.displayName}：源码节点已同步`);
    }
    if(!manifest(workspace))throw new Error('当前 SVN 项目没有按源码节点更新的能力');
    const node=item.svnNode;
    if(!node || node.workspaceKey!==workspace.workspaceKey)throw new Error('请重新选择当前 SVN 源码节点');
    if(!['category','directory'].includes(node.kind))throw new Error('请在源码分类、目录或过程包上同步');
    const collect=element=>element.object || element.sourceObject ? [(element.object || element.sourceObject).sourcePath] : element.referenceFiles
      ? element.referenceFiles.map(object=>object.sourcePath)
      : (element.children || []).flatMap(collect);
    let paths=[...new Set(collect(node).filter(Boolean))];
    const scopes=node.kind==='category' || node.parent?.kind==='category';
    if(scopes && ['pages','procedures','system-script','tables','views'].includes(node.category || node.parent.category)) {
      paths=[...new Set(paths.map(value=>{
        const parts=value.split('/');
        return parts.slice(0,['systems','datasources'].includes(parts[0])?3:2).join('/');
      }))];
    } else if(node.kind==='directory' && paths.length) {
      const parent=path.posix.dirname(paths[0]);
      const leafName=path.posix.basename(parent);
      const ownerName=node.label.split(' · ')[0];
      if(parent!=='.' && paths.every(value=>path.posix.dirname(value)===parent)
        && (ownerName===leafName || parent.endsWith('/'+ownerName.replace(/\./g,'/'))))paths=[parent];
    }
    if(!paths.length)throw new Error('当前节点没有可同步的 SVN 文件');
    return update(workspace,undefined,paths);
  }

  async function updateRemote(workspace, sourcePath, workingCopyIds) {
    if(!manifest(workspace)) throw new Error('当前 SVN 项目没有工作副本远端检查能力');
    if (workingCopyIds?.length === 0) return vscode.window.showInformationMessage('当前 SVN 分组没有工作副本');
    const key=workspace.workspaceKey;
    const output=getOutput();
    output.show(true);
    return updateRemoteChanges({
      vscode,backend,scm:scopedScm,workspace,sourcePath:sourcePath || '',workingCopyIds,
      log:message=>output.appendLine(`SVN · ${workspace.displayName} · ${message}`),
      onOutput:value=>output.append(value),
      saveDirtyDocuments:async()=>{
        const documents=vscode.workspace.textDocuments.filter(doc=>doc.isDirty
          && doc.uri.scheme===SCHEME && doc.uri.authority===key);
        if(documents.length && await vscode.window.showWarningMessage(
          `更新前先将 ${documents.length} 个 SVN 虚拟文档保存到本地工作副本？`,{modal:true},'保存并继续'
        )!=='保存并继续') return false;
        for(const doc of documents) if(!await doc.save())return false;
        await pageEditors.get('svn')?.saveDirty(key);
        return true;
      },
      onUpdated:()=>{
        catalog.refresh(key);
        virtualFs.invalidate(key,true);
        inheritedSource.invalidate(key);
      },
    });
  }

  async function sourceMenuAction(action,item) {
    const node=item.svnNode;
    const owner=item.workspace || node?.workspace;
    const key=node?.workspaceKey || owner?.workspaceKey;
    const home=getTool()?.toolHome;
    const workspace=await getSelected();
    if(!workspace || workspace.workspaceKey!==key || (node ? workspace.sourceMode!=='svn'
      : workspace.sourceMode!==owner?.sourceMode || workspace.root!==owner?.root))
      throw new Error('当前项目已切换，请重新选择源码');
    const record=node?.object || node?.sourceObject || node?.parent?.object || item.record;
    if(!record?.sourcePath)throw new Error('请选择具有明确路径的源码');
    const {sourceType,sourceId,funId,sourcePath}=record;
    const alias=record.sourceAliasId || record.alias;
    const target={workspaceKey:key,sourceType,sourceId,sourceAliasId:alias,funId,sourcePath,
      sourceName:record.sourceName || record.name || ''};
    const ensureHome=()=>{
      if(home!==getTool()?.toolHome)throw new Error('本地数据目录已切换，请重新选择源码');
    };
    if(action==='identity')return target;
    if(action==='file' || action==='open') {
      const file=await run(workspace,'legacy-source',['file','--source-id='+sourceId,'--source-path='+sourcePath,
        ...(record.exportKey?['--export-key='+record.exportKey]:['--record-id',String(record.recordId)])]);
      ensureHome();
      if(action==='file')return file;
      const document=await vscode.workspace.openTextDocument(vscode.Uri.file(file.absolutePath));
      ensureHome();
      if(workspace.sourceMode==='database')return sourceTree.openReadonly(key,'database/'+sourcePath,document.getText());
      return vscode.window.showTextDocument(document,{preview:false});
    }
    if(action==='references' || action==='context') {
      const result=['page','procedure'].includes(sourceType)
        ? await run(workspace,'legacy-source',['callers','--locations','--alias='+(alias || ''),
          ...(sourceType==='page'?['--type','page','--source-id='+sourceId]:['--fun-id='+funId])])
        : {callers:[],truncated:false};
      ensureHome();
      const {callers,truncated}=result;
      if(action==='context') {
        return {source:target,incoming:callers.map(({recordId,workingCopyId,groups,scopeCode,...caller})=>caller),truncated};
      }
      if(!callers.length)return vscode.window.showInformationMessage('当前同步范围内没有已索引的静态引用');
      const picked=await vscode.window.showQuickPick(callers.map(caller=>({label:caller.name || caller.funId || caller.sourceId,
        description:`${caller.sourcePath}:${caller.line || 1}`,caller})),{
        title:`静态索引引用${truncated?'（仅显示前 100 条）':''}`,
      });
      if(!picked)return;
      ensureHome();
      const caller=picked.caller;
      if(workspace.sourceMode==='database')return databaseTree.open({...caller,record:caller,workspace});
      if(!manifest(workspace))return openLocal({workspace,record:caller});
      const fragment=(await backend.fragments(key,caller)).fragments?.find(value=>value.jsonPointer===caller.pointer);
      ensureHome();
      if(caller.pointer && !fragment)throw new Error('引用所在源码分块已变化，请刷新索引');
      return virtualFs.open(fragmentIdentity(key,caller,fragment),{lineNumber:caller.line});
    }
    if(action==='inheritance')return showSourceInheritance(workspace,item,record,ensureHome);
    throw new Error('未知的源码菜单操作');
  }

  async function showSourceInheritance(workspace,item,record,ensureHome) {
    const {workspaceKey:key}=workspace;
    const {sourceType,sourceId,sourcePath}=record;
    const node=item.svnNode;
    if(node && record.sourceNamespace) {
      let fragment=node.fragment;
      if(!fragment && sourceType==='page' && /\.json$/i.test(sourcePath)) {
        const fragments=(await backend.fragments(key,record)).fragments.filter(value=>['gss','vm','js'].includes(value.scriptType));
        if(!fragments.length)return vscode.window.showInformationMessage('当前页面没有可查看的继承脚本');
        fragment=fragments.length===1 ? fragments[0] : (await vscode.window.showQuickPick(fragments.map(value=>
          ({label:fragmentLabel(value),value})),{title:'选择要查看的继承脚本'}))?.value;
        if(!fragment)return;
      }
      ensureHome();
      return inheritedSource.open({...fragmentIdentity(key,record,fragment),sourceNamespace:record.sourceNamespace});
    }
    if(workspace.sourceMode!=='database')throw new Error('当前 SVN 工作区没有继承源码视图');
    const args=['--record-id',String(record.recordId),'--source-id='+sourceId];
    let pointer=item.pointer;
    if(sourceType==='page' && !pointer) {
      const result=await run(workspace,'legacy-source',['fragments',...args]);
      const inherited=result.fragments.filter(fragment=>fragment.inherited);
      if(!inherited.length)return vscode.window.showInformationMessage(result.diagnostic || '当前页面没有已解析的继承源码');
      pointer=inherited.length===1 ? inherited[0].pointer : (await vscode.window.showQuickPick(inherited.map(fragment=>
        ({label:fragment.label,description:fragment.pointer,fragment})),{title:'选择要查看的继承脚本'}))?.fragment.pointer;
      if(!pointer)return;
    }
    const result=await run(workspace,'legacy-source',['read',...args,...(pointer?['--pointer='+pointer]:[])]);
    ensureHome();
    if(result.inheritanceStatus==='INACTIVE')return vscode.window.showInformationMessage('当前过程函数没有继承源码');
    if (sourceType === 'procedure' && workspace.databaseCheckout && result.inheritanceStatus === 'ACTIVE') {
        const identity = databaseEditIdentity(workspace, {record}, getTool()?.toolHome);
        const openView = (name, content) => sourceTree.openReadonly(key, 'database/' + sourcePath + '/' + name + '.gss', content);
        const effective = await databaseRequest(identity, 'edit-read', {procedureSourceView:'effective'});
        await openView('有效源码', effective.content);
        const project = '打开项目源码';
        const product = '查看产品源码';
        const expand = '展开到项目源码';
        const picked = await vscode.window.showInformationMessage('已打开过程函数的有效源码',
            project, product, ...(effective.activeInheritance ? [expand] : []));
        ensureHome();
        if (picked === project) return databaseCodeEditor().open(identity);
        if (picked === product) {
            const parent = await databaseRequest(identity, 'edit-read', {procedureSourceView:'product'});
            return openView('产品源码', parent.content);
        }
        if (picked !== expand) return;
        assertSavedDatabaseWorkcopy(workspace, identity);
        const candidate = await databaseRequest(identity, 'edit-read', {materializeInheritedProcedure:true});
        await openView('展开候选', candidate.content);
        const confirm = candidate.controlFlowReviewRequired ? '已核对控制流并展开' : '保存展开候选到本地';
        const detail = candidate.controlFlowReviewRequired
            ? '请核对 return inherit() 展开后的返回值、执行顺序和后续语句。确认后将候选保存为本地项目实现。'
            : '请核对已打开的展开候选。确认后将正文保存为本地项目实现，后续可编辑并从「上传源码」审阅。';
        if (await vscode.window.showWarningMessage('将继承正文展开到项目源码？', {modal:true, detail}, confirm) !== confirm) return;
        ensureHome();
        const active = await getSelected();
        if (active?.workspaceKey !== key || active.root !== workspace.root) throw new Error('当前项目已切换，请重新审阅');
        assertSavedDatabaseWorkcopy(workspace, identity);
        const payload = {materializeInheritedProcedure:true, sourceHash:candidate.sourceHash, content:candidate.content,
            expectedProductHash:candidate.productHash, controlFlowConfirmed:candidate.controlFlowReviewRequired};
        const preview = await databaseRequest(identity, 'edit-preview', payload);
        assertSavedDatabaseWorkcopy(workspace, identity);
        await databaseRequest(identity, 'edit-save', {...payload, candidateSourceHash:preview.candidateSourceHash});
        await databaseChangesChanged(key, new Set([sourcePath]));
        return databaseCodeEditor().open(identity);
    }
    if(result.truncated)await vscode.window.showInformationMessage('继承源码预览已截断');
    const extension=result.language==='javascript'?'js':result.language==='sql'?'sql':'gss';
    const title=sourceType==='procedure' && (!result.inheritanceStatus || workspace.databaseCheckout)
        ? '同步源码（继承来源待核对）' : '继承展开';
    return sourceTree.openReadonly(key,`database/${sourcePath}/${encodeURIComponent(pointer || '')}/${title}.${extension}`,result.content);
  }

  async function resolveSvnSourceConflict(item) {
    const target=await sourceMenuAction('identity',item);
    const workspace=await getSelected();
    if(workspace?.workspaceKey!==target.workspaceKey || workspace.sourceMode!=='svn')throw new Error('请重新选择当前 SVN 源码');
    const change=catalog.changeStates.get(target.workspaceKey)?.get(target.sourcePath);
    if(change?.state!=='CONFLICT')throw new Error('该文件已无 SVN 冲突，请刷新源码树');
    if(!isTextConflict(change,change.state) || change.diffable===false) {
      await vscode.commands.executeCommand('workbench.view.scm');
      return vscode.window.showInformationMessage('请在源代码管理核对 SVN 树或属性冲突，并用 SVN 客户端处理。');
    }
    const choice=await vscode.window.showQuickPick(['查看三方合并','标记为已解决'],{title:'处理 SVN 源码冲突'});
    if(choice==='查看三方合并')return conflict(workspace,target.sourcePath);
    if(choice==='标记为已解决')return resolveConflict(workspace,target.sourcePath);
  }

  async function resolveConflict(workspace, sourcePath) {
    if (!sourcePath || await vscode.window.showWarningMessage('确认已人工检查并保存合并结果',
      { modal:true }, '标记为已解决') !== '标记为已解决') return;
    await backend.resolveConflict(workspace.workspaceKey, sourcePath);
    showSourceResult(workspace, 'SVN 冲突处理结果', [`已标记为已解决 · ${sourcePath}`]);
    await refreshProjects();
  }

  async function openSvnChange(workspace, sourcePath, identity) {
    const sourceType = identity.get('sourceType'), sourceId = identity.get('sourceId');
    const sourceWorkingCopyId = identity.get('sourceWorkingCopyId');
    if (!sourcePath || !sourceType || !sourceId) throw new Error('SVN 变更缺少源码身份');
    const node = await catalog.locate({workspaceKey:workspace.workspaceKey,sourcePath});
    const object = node?.object;
    if (object?.sourceType!==sourceType || object.sourceId!==sourceId || (object.funId || '')!==(identity.get('funId') || '')
        || sourceWorkingCopyId && sourceWorkingCopyId!==(object.workingCopyId || object.scopeEntryId))
      throw new Error('SVN 变更不在当前源码目录，请刷新或重建索引后重试');
    return sourceTree.openSourceNode(workspace.workspaceKey,{kind:'legacy-svn',svnNode:node},()=>openFragments(workspace,object));
  }

  async function openFragments(workspace, object) {
    const result = await backend.fragments(workspace.workspaceKey,object);
    const fragments = result.fragments || [];
    if (!fragments.length) {
      if(object.sourceType==='page')throw new Error('没有可打开的 SVN 源码分块');
      return virtualFs.open({...fragmentIdentity(workspace.workspaceKey,object),documentName:object.sourceName});
    }
    const fragment = fragments.length === 1 ? fragments[0] : (await vscode.window.showQuickPick(
      fragments.map(value => ({label:fragmentLabel(value),value})),{title:'选择 SVN 源码分块'}))?.value;
    if (fragment) return virtualFs.open({...fragmentIdentity(workspace.workspaceKey,object,fragment),
      ...(fragment.scriptType==='json'?{documentName:fragment.label}:{})});
  }

  async function conflict(workspace, sourcePath) {
    const value = await backend.conflict(workspace.workspaceKey,sourcePath);
    return vscode.commands.executeCommand('_open.mergeEditor', {
      base:vscode.Uri.file(value.basePath),
      input1:{uri:vscode.Uri.file(value.input1Path),title:'本地修改'},
      input2:{uri:vscode.Uri.file(value.input2Path),title:'SVN 远程修改'},
      output:vscode.Uri.file(value.resultPath),
    });
  }

  const databasePublicationLabels = {
    NOT_WRITTEN:'未保存到谷神', PLATFORM_UNKNOWN:'尚未确认谷神是否保存成功',
    MIRROR_PENDING:'谷神已保存，本地只读源码待更新', VERIFIED:'谷神与本地只读源码均已更新',
    SAVED_WITH_DIFFERENCES:'谷神已保存，本地镜像已更新，保存结果与上传候选不同',
    CLOSED_UNATTRIBUTED:'已归档未确认记录，未判定本次上传成功或失败',
    CLOSED_UNCHANGED:'上传记录已关闭，谷神源码仍是上传前的版本',
  };
  const mirroredDatabasePublication = result => ['VERIFIED', 'SAVED_WITH_DIFFERENCES'].includes(result?.state);
  const databasePublicationLabel = (result, workspace) => {
      if (result.state === 'PLATFORM_UNKNOWN' && result.platformVersion) return '谷神已返回保存版本，等待回读核对';
      if (workspace?.databaseCheckout && result.state === 'MIRROR_PENDING') return '谷神已保存，本地源码待核验更新';
      if (workspace?.databaseCheckout && (result.state === 'VERIFIED'
          || result.state === 'SAVED_WITH_DIFFERENCES' && result.pageDifferences?.reviewCount === 0)) {
          return '谷神与本地源码均已更新';
      }
      if (result.state === 'MIRROR_PENDING' && result.platformDiffers) return '谷神已保存有差异的版本，本地只读源码待更新';
      return databasePublicationLabels[result.state];
  };
  const databaseUploadAvailability = {
      'bridge-stopped':'Nexus 中的 Guthon Bridge 还没启动。请在命令面板运行「Guthon Nexus: 启动 Guthon Bridge」。',
      'bridge-unreachable':'Nexus 无法通过 Guthon Bridge 检查上传。请重启桥接服务，并确认 Chrome 扩展使用同一端口和配对令牌。',
      closed:UPLOAD_DISABLED,
  };
  const databaseTargetLabel = target => target.pageId
    ? target.pageAlias === target.pageId ? target.pageId : `${target.pageAlias} (${target.pageId})`
    : `${target.procedureAlias}/${target.funId}`;

  function databasePublicationMessage(result, workspace) {
    const reasons = {
      VERSION_RESERVED:'此版本已有上传记录。请在「本地修改 → 继续检查上传结果」查看原来的结果',
      DISPATCH_NOT_RECORDED:'上传在发送保存请求前中断。请重新查看差异，再确认上传',
      PLATFORM_BASE_CHANGED_OR_READONLY:'谷神源码或保存权限与确认上传时不同。请核对平台上的最新源码和签出状态',
      CHECKOUT_REQUIRED:'谷神要求当前账号签出该函数。请核对 Chrome 中登录的账号和签出状态',
      CHECKED_OUT_BY_OTHER:'这个函数已被其他账号签出。请与签出人核对，待其释放后再同步并上传',
      PROCEDURE_INHERITED:'谷神当前的继承关系与本地审阅不一致，请同步该过程包后重新审阅',
      PROCEDURE_PRODUCT_CHANGED:'谷神的产品层源码与审阅基线不同，请同步过程包并重新核对两层源码',
      CHECKOUT_UNVERIFIED:'工具未能确认签出成功。请在谷神「过程函数」检查签出人和当前账号权限',
      PLATFORM_LOGIN_REQUIRED:'Chrome 已连接，但当前页签没有有效的谷神登录。请重新登录并刷新页签',
      PLATFORM_VERSION_CHANGED:'谷神上的源码版本与审阅时不同。请在源码树右键文件所在分组，选择「同步此节点源码」后再查看差异',
      PLATFORM_CONTENT_CHANGED:'谷神上的源码正文与审阅时不同。请同步此节点并重新比较',
      PLATFORM_SAVE_REJECTED:`谷神拒绝保存${result.platformCode === undefined ? '' : `（返回码 ${result.platformCode}）`}，且回读确认源码未变${result.target.pageId ? '' : '。请核对谷神中的签出和保存权限后再上传'}`,
      PAGE_FIRST_SAVE_REJECTED:`谷神拒绝空版本 PAGE 的首次保存${result.platformCode === undefined ? '' : `（返回码 ${result.platformCode}）`}，且回读确认源码未变。请保留本地修改，在谷神原生设计器核对保存权限。若该环境要求先生成版本，请用原生设计器保存当前平台正文，确认版本已生成后同步该节点，再审阅本地差异`,
      PLATFORM_BASE_UNCHANGED:result.state === 'CLOSED_UNCHANGED'
          ? '可从「上传源码」重新审阅' : '已回读谷神，当前版本和正文仍与上传前一致',
      READ_ACCESS_DENIED:'谷神拒绝回读，请在配对的 Chrome 页签重新登录并核对读取权限',
      READ_TIMEOUT:'谷神回读超时，请检查网络、Chrome 页签和 Bridge 连接',
      READ_TARGET_MISMATCH:'回读对象或页签与原记录不符，请核对项目、数据源和平台对象',
      READ_INVALID_SOURCE:'缺少有效的谷神版本或正文，请在平台核对源码和读取权限',
      READ_FAILED:'无法回读谷神源码，请确认配对页签已登录且能打开该对象',
      JOURNAL_FAILED:'无法核对本地上传凭据，请检查磁盘及数据目录权限，保留原记录并联系维护者',
      RECEIPT_BASE_VERSION:'已有保存回执，但平台仍返回原版本。请核对平台保存历史和同步延迟，勿重复上传',
      SAME_VERSION_DIFFERENT_CONTENT:'平台版本未变但正文改变，请核对平台版本历史和签出状态，勿重复上传',
      NO_MATCHING_RECEIPT:'缺少可匹配的保存回执，无法确认当前版本是否由这次上传产生',
      RECEIPT_VERSION_CHANGED:'当前版本与保存回执不同，请核对平台是否已有后续修改',
      READBACK_DIFFERS:'谷神已应答，但回读正文与上传候选不同，请核对平台修改历史',
      BRIDGE_CHECK_REQUIRED:'Bridge 未返回核查原因，请重启 Guthon Bridge 并核对 Nexus 构建标识',
      PAGE_DRAFT_PENDING:'谷神页面设计器里还有未保存的编辑。请先处理设计器中的草稿，再同步并审阅',
      MIRROR_FAILED:result.mirrorMessage || '源库核验与本地更新失败',
      MIRROR_VERSION_MISSING:'源库未查到谷神保存的版本，请检查源码连接、同步延迟及是否已有后续版本',
      MIRROR_CONTENT_CHANGED:'源库正文与谷神回读不一致，请核对保存版本及源码差异',
      MIRROR_VERSION_CHANGED:workspace?.databaseCheckout ? '本地已同步到其他版本。请比较当前本地源码与同步基线'
        : '本地已同步到其他版本。请比较当前只读源码和本地工作副本',
      MIRROR_PATH_CHANGED:'该对象的本地源码路径已变化。请在当前项目重新查找该对象并核对同步范围',
    };
    const pending = result.state === 'MIRROR_PENDING'
      ? '无需重新上传。处理后可重新核验，或从「本地修改 → 继续检查上传结果」恢复'
      : result.state === 'CLOSED_UNATTRIBUTED' ? '请先同步此节点源码，再核对本地差异。不要直接重传'
      : result.state === 'PLATFORM_UNKNOWN' && !result.checked
      ? '请在「本地修改 → 继续检查上传结果」选择这次上传'
      : result.archiveDeclined ? '已保留原记录，请核对谷神修改历史，勿重复上传' : '';
    const observation = result.observedVersion !== undefined
      ? `上传前版本 ${result.baseVersion || '空'}，回读版本 ${result.observedVersion || '空'}，正文与上传候选${result.matchesCandidate ? '一致' : '不同'}` : '';
    const differences = result.pageDifferences;
    const differenceSummary = Number.isSafeInteger(differences?.reviewCount) && Number.isSafeInteger(differences?.formatCount)
      ? `回读需核对 ${differences.reviewCount} 项，平台格式整理 ${differences.formatCount} 项`
      : differences?.total ? `回读正文有 ${differences.total} 项差异` : '';
    const pageRejection = result.target.pageId && ['PLATFORM_SAVE_REJECTED', 'PAGE_FIRST_SAVE_REJECTED'].includes(result.reason)
      ? result.platformMessage ? `谷神提示：${result.platformMessage}` : '请结合本次上传时间和 PAGE 编码查询谷神服务端日志'
      : '';
    const detail = [result.saveBaseVersion ? `保存前正文一致，采用谷神版本 ${result.saveBaseVersion}` : '', reasons[result.reason], observation, pending,
      pageRejection, differenceSummary,
      result.state === 'SAVED_WITH_DIFFERENCES' && result.workcopyState !== 'ABSENT' && differences?.reviewCount !== 0
        ? workspace?.databaseCheckout ? '请查看上传回读差异，再处理需要保留的改动' : '请在「本地修改」比较实际保存源码和保留的 Workcopy，再处理剩余差异' : '',
      result.workcopyState === 'CONFLICT' && !result.platformDiffers
        ? workspace?.databaseCheckout ? '请处理本地源码与谷神保存版本的冲突' : '请比较本地工作副本和更新后的只读源码' : '',
      result.workcopyState === 'EDITED' && !result.platformDiffers ? '上传后新增的本地修改已保留' : ''].filter(Boolean).join('。');
    return [databaseTargetLabel(result.target), databasePublicationLabel(result, workspace), detail].filter(Boolean).join(' · ');
  }

  function databasePublicationEvidence(result) {
      return [
          result.operationId && `操作编号：${result.operationId}`,
          result.reason && `原因 ${result.reason}`,
          result.platformVersion && `谷神版本 ${result.platformVersion}`,
          result.workcopyState && `本地状态 ${result.workcopyState}`,
      ].filter(Boolean).join(' · ');
  }

  async function refreshPublications(workspace, results) {
      const updated = results.filter(mirroredDatabasePublication);
      if (!updated.length) return;
      const paths = new Set(updated.map(result => result.sourcePath).filter(Boolean));
      if (!paths.size) return refreshDatabaseChanges(workspace.workspaceKey);
      await databaseChangesChanged(workspace.workspaceKey, paths);
      await pageEditors.get('database')?.sourceChanged(workspace.workspaceKey, [...paths]);
  }

  async function showDatabasePublication(workspace, result, title, timing, scmScope) {
      const message = databasePublicationMessage(result, workspace);
      showSourceResult(workspace, title, [message, [databasePublicationEvidence(result), timing].filter(Boolean).join(' · ')]);
      await refreshPublications(workspace, [result]);
      // A non-modal notification can remain in the notification center indefinitely.
      const notify = () => notifyDatabasePublication(workspace, result, message, scmScope);
      if (!scmScope) return notify();
      return {notify};
  }

  async function notifyDatabasePublication(workspace, result, message, scmScope) {
      const pending = result.state === 'MIRROR_PENDING';
      const retry = '重新核验并更新本地源码';
      const compare = '查看上传回读差异';
      const actions = pending ? [retry] : [];
      if (workspace.databaseCheckout && result.canCompareReadback) actions.push(compare);
      const home = getTool()?.toolHome;
      if (!actions.length) return void vscode.window.showInformationMessage(message);
      const choice = await vscode.window.showInformationMessage(message, ...actions);
      if (!choice) return;
      if (scmScope && databaseScm.scope !== scmScope) throw new Error('当前 DATABASE 项目已切换，请重新选择源码');
      if (choice === compare) {
          if (home !== getTool()?.toolHome) throw new Error('本地数据目录已切换，请重新查看上传回读差异');
          return showDatabasePublicationDifferences(workspace, result);
      }
      if (!pending || choice !== retry) return;
      const verify = async () => {
          await checkRecoveryScope(workspace, home, result);
          const verified = await databasePublicationRequest(home, '/databaseProcedureVerify',
              {workspaceKey:workspace.workspaceKey, operationId:result.operationId});
          return showDatabasePublication(workspace, verified, 'DATABASE 上传核查结果', undefined, scmScope);
      };
      if (scmScope) return runDatabaseScmOperation(scmScope, 'verify', verify);
      try { return await verify(); }
      catch (error) { return vscode.window.showErrorMessage('处理上传记录失败 · ' + error.message); }
  }

  async function showDatabasePublicationDifferences(workspace, operation) {
      const home = getTool()?.toolHome;
      const checkScope = async () => {
          const current = await getSelected();
          if (home !== getTool()?.toolHome || current?.workspaceKey !== workspace.workspaceKey
              || current.root !== workspace.root || current.checkoutPath !== workspace.checkoutPath) {
              throw new Error('当前项目已切换，请重新查看上传回读差异');
          }
      };
      const input = {workspaceKey:workspace.workspaceKey, operationId:operation.operationId};
      const result = await databasePublicationRequest(home, '/databaseProcedureDifferences', input);
      await checkScope();
      const extension = result.target.pageId ? 'json' : 'gss';
      const showRawReadback = () => databaseDiffEditor.show(result.submittedContent, result.actualContent, {
          beforeName:`submitted.${extension}`, afterName:`saved.${extension}`,
          title:`${databaseTargetLabel(result.target)} · 上传候选 ↔ 谷神实际保存`,
      });
      const comparison = result.target.pageId ? result.pageComparison : null;
      const readback = comparison?.readback;
      let differences = result.pageDifferences;
      let reapplicable;
      if (readback) {
          differences = readback;
          reapplicable = readback.changes.filter(change => change.canReapply === true && typeof change.pointer === 'string');
          const renderChanges = changes => {
              const kinds = {added:'新增', removed:'缺失', modified:'变更', collection:'集合内容或顺序变化'};
              return changes.flatMap(change => [`\n${change.label || change.pointer || '/'} · ${change.pointer || '/'} · ${kinds[change.kind] || '差异'}`,
                  `  之前：${change.before}`, `  之后：${change.after}`]);
          };
          const renderComparison = (title, section) => {
              if (!section) return `${title}\n上传前平台正文未记录，无法展示本次提交的差异。`;
              const lines = [title, `需核对 ${section.total} 项，平台格式整理 ${section.formatCount} 项`, ...renderChanges(section.changes)];
              const remaining = Math.max(0, section.total - section.changes.length);
              if (remaining) lines.push(`\n另有 ${remaining} 项差异未列出，请查看原始 JSON。`);
              return lines.join('\n');
          };
          const options = [
              {label:'查看可读差异', action:'summary'},
              {label:'查看上传候选与实际保存的原始 JSON', action:'readback'},
              ...(comparison.submitted ? [{label:'查看上传前与上传候选的原始 JSON', action:'submitted'}] : []),
              ...(comparison.submitted?.formatCount || readback.formatCount ? [{label:'查看平台格式整理', action:'format'}] : []),
              ...(result.sourceIdentity && reapplicable.length ? [{label:'重新应用所选差异', action:'reapply'}] : []),
          ];
          const choice = await vscode.window.showQuickPick(options, {title:'上传回读差异', placeHolder:'选择要查看或处理的内容'});
          if (!choice) return;
          await checkScope();
          if (choice.action === 'summary') return report([
              databaseTargetLabel(result.target),
              renderComparison('本次提交 · 上传前平台版本 → 上传候选', comparison.submitted),
              renderComparison('实际保存 · 上传候选 → 谷神实际保存', readback),
          ].join('\n\n'), 'plaintext');
          if (choice.action === 'readback') return showRawReadback();
          if (choice.action === 'submitted') {
              const {baseContent} = await databasePublicationRequest(home, '/databaseProcedureDifferences', {...input, includeBefore:true});
              await checkScope();
              return databaseDiffEditor.show(baseContent, result.submittedContent, {
                  beforeName:'platform-before.json', afterName:'submitted.json',
                  title:`${databaseTargetLabel(result.target)} · 上传前平台版本 ↔ 上传候选`,
              });
          }
          if (choice.action === 'format') {
              const sections = [['本次提交', comparison.submitted], ['实际保存', readback]];
              return report(sections.filter(([, section]) => section).map(([title, section]) => {
                  const changes = section.formatChanges || [];
                  const lines = [`${title} · 平台格式整理 ${section.formatCount} 项`, ...renderChanges(changes)];
                  if (section.formatCount > changes.length) lines.push(`\n另有 ${section.formatCount - changes.length} 项未列出，请查看原始 JSON。`);
                  return lines.join('\n');
              }).join('\n\n'), 'plaintext');
          }
          if (choice.action !== 'reapply') return;
      } else {
          await showRawReadback();
          reapplicable = differences?.changes.filter(change => change.kind !== 'collection') || [];
          if (!result.sourceIdentity || !reapplicable.length) return;
          const action = '重新应用所选差异';
          if (await vscode.window.showInformationMessage('已打开上传候选与谷神实际保存的比较。', action) !== action) return;
      }
      const {total} = differences;
      const kinds = {added:'谷神新增', removed:'谷神缺失', modified:'内容不同'};
      const selected = await vscode.window.showQuickPick(reapplicable.map(change => ({
          label:change.label || change.pointer || '/', description:kinds[change.kind], detail:change.label ? change.pointer : undefined, change,
      })), {title:'选择要从上传候选重新应用的差异', canPickMany:true,
          placeHolder:total > reapplicable.length ? `显示 ${reapplicable.length} / ${total} 项可重新应用的差异` : '可多选差异'});
      if (!selected?.length) return;
      const identity = {...result.sourceIdentity, workspaceKey:workspace.workspaceKey, root:workspace.root, home,
          workcopyDir:workspace.checkoutPath, sourceType:'page', pageAlias:result.target.pageAlias,
          documentName:databaseTargetLabel(result.target)};
      await checkScope();
      const request = {operationId:operation.operationId, paths:selected.map(item => item.change.pointer)};
      const preview = await databaseRequest(identity, 'reapply-preview', request);
      if (preview.state === 'CONFLICT') {
          const detail = (preview.conflicts || []).map(conflict => `${conflict.path || conflict.pointer || '正文'} · ${conflict.kind || '内容冲突'}`).join('\n');
          return vscode.window.showWarningMessage('所选差异与当前本地源码冲突，请手工处理', {modal:true, detail});
      }
      if (preview.state === 'CLEAN') return vscode.window.showInformationMessage('所选差异已体现在当前本地源码中');
      if (preview.state !== 'READY' || !preview.reviewId) throw new Error('所选差异无法重新应用，请检查当前源码和原上传记录');
      await showDatabaseDiff(identity, preview, `${identity.documentName} · 当前本地源码 ↔ 重新应用候选`, {raw:true});
      const confirm = '保存到本地源码';
      if (await vscode.window.showWarningMessage('确认将所选差异重新应用到本地源码？',
          {modal:true, detail:'请先审阅已打开的本地差异。保存后可在「本地修改」中继续审阅和上传。'}, confirm) !== confirm) return;
      await checkScope();
      const saved = await databaseRequest(identity, 'reapply-confirm', {...request, reviewId:preview.reviewId});
      if (typeof saved.sourceHash !== 'string' || !saved.sourceHash) throw new Error('后端未确认重新应用结果，请检查本地源码');
      await databaseChangesChanged(workspace.workspaceKey, new Set([identity.sourcePath]));
      await pageEditors.get('database')?.sourceChanged(workspace.workspaceKey, [identity.sourcePath]);
      return vscode.window.showInformationMessage('所选差异已重新应用到本地源码');
  }

  async function selectDatabasePublicationDifferences(workspace) {
      const home = getTool()?.toolHome;
      const {operations} = await databasePublicationRequest(home, '/databaseProcedureOperations', {workspaceKey:workspace.workspaceKey});
      const items = operations.filter(item => item.canCompareReadback);
      if (!items.length) return vscode.window.showInformationMessage('这个项目没有已核验的上传回读差异。');
      const selected = await vscode.window.showQuickPick(items.map(item => ({
          label:databaseTargetLabel(item.target), description:databasePublicationLabel(item, workspace), detail:item.operationId, item,
      })), {title:'选择上传记录'});
      if (selected) return showDatabasePublicationDifferences(workspace, selected.item);
  }

  async function pendingDatabaseUploads(workspace, home) {
      const {operations} = await databasePublicationRequest(home, '/databaseProcedureOperations',
          {workspaceKey:workspace.workspaceKey, pendingOnly:true});
      return operations.filter(item => ['PLATFORM_UNKNOWN','MIRROR_PENDING'].includes(item.state)
          && (!item.workspaceKey || item.workspaceKey === workspace.workspaceKey));
  }

  function uploadsForRecord(operations, record) {
      return operations.filter(({target}) => {
          if (record.sourceType === 'page') return target.pageId === record.sourceId;
          if (record.sourceType !== 'procedure' || target.pageId || !record.funId || target.funId !== record.funId) return false;
          return target.sourceId ? target.sourceId === record.sourceId : !!record.alias && target.procedureAlias === record.alias;
      });
  }

  function uploadState(workspace, record, matches) {
      if (matches.length > 1) return '多条上传记录待核验';
      if (matches.length) return databasePublicationLabel(matches[0], workspace);
      return changeState(record);
  }

  async function checkRecoveryScope(workspace, home, item) {
      const current = getSelected ? await getSelected() : workspace;
      if (home !== getTool()?.toolHome || current?.workspaceKey !== workspace.workspaceKey
          || current.root !== workspace.root || current.checkoutPath !== workspace.checkoutPath
          || current.sourceMode !== 'database') throw new Error('项目已切换，请回到原项目核验上传记录');
      if (databaseSyncs.has(databaseScope(workspace, home))) throw new Error('当前项目正在同步，请稍后核验上传记录');
      if (item.sourcePath) {
          const record = {sourceId:item.target.sourceId || item.target.pageId, sourcePath:item.sourcePath,
              sourceType:item.target.pageId ? 'page' : 'procedure'};
          assertSavedDatabaseWorkcopy(workspace, databaseEditIdentity(workspace, {record}, home));
      }
  }

  async function verifyDatabaseUploads(workspace, candidates, home = getTool()?.toolHome, scmScope) {
      const {workspaceKey} = workspace;
      const request = (route, input) => {
          if (home !== getTool()?.toolHome) throw new Error('本地数据目录已切换，请重新核对上传结果');
          return databasePublicationRequest(home, route, input);
      };
      const pending = candidates ?? await pendingDatabaseUploads(workspace, home);
      if (!pending.length) return void vscode.window.showInformationMessage(candidates
          ? '所选源码没有待核验记录。若谷神已包含本地改动，请同步所在节点后核对差异。'
          : '这个项目没有等待检查的上传记录。');
      const selected = candidates?.length === 1 ? [{item:candidates[0]}] : await vscode.window.showQuickPick(pending.map(item => ({
          label:databaseTargetLabel(item.target), description:databasePublicationLabel(item, workspace),
          detail:[item.platformVersion && '谷神版本 ' + item.platformVersion, item.operationId].filter(Boolean).join(' · '), item,
      })), {title:'选择要继续检查的上传记录', placeHolder:'勾选后按回车核验原记录，不会重新上传', canPickMany:true});
      if (!selected?.length) return;

      const results = [];
      for (const {item} of selected) {
          const {target, operationId, state} = item;
          const input = {workspaceKey, operationId};
          const outcome = {item, input};
          results.push(outcome);
          try {
              if (state === 'PLATFORM_UNKNOWN') {
                  const tab = await selectDatabaseTab(workspace, route => databaseBridgeRequest(home, route),
                      {origins:[target.origin], systemId:target.systemId, dataSourceId:target.pageId ? undefined : target.dataSourceId});
                  input.contextId = tab.contextId;
              }
              await checkRecoveryScope(workspace, home, item);
              const result = await request('/databaseProcedureVerify', input);
              if (result.operationId !== operationId || (result.workspaceKey && result.workspaceKey !== workspaceKey)) {
                  throw new Error('原上传核验返回的项目或操作编号不一致');
              }
              outcome.result = result.state === 'PLATFORM_UNKNOWN'
                  ? {...result, checked:true, reason:result.reason || 'BRIDGE_CHECK_REQUIRED'} : result;
          } catch (error) {
              outcome.error = error.message;
          }
      }

      for (const outcome of results) {
          const {result, item, input} = outcome;
          if (result?.state !== 'PLATFORM_UNKNOWN' || !result.archiveProof) continue;
          try {
              if (result.workspaceKey !== workspaceKey || !input.contextId || !result.observedVersion
                  || result.observedVersion === result.baseVersion || !/^[a-f0-9]{64}$/.test(result.archiveProof)
                  || !Object.keys(item.target).every(key => item.target[key] === result.target[key])) {
                  throw new Error('归档核查结果与原上传记录不一致');
              }
              const archive = '归档这条未确认记录';
              const choice = await vscode.window.showWarningMessage('谷神版本已变化，无法确认这次上传的结果。是否仅归档本地记录？',
                  {modal:true, detail:[databasePublicationMessage(result, workspace),
                    '操作编号：' + item.operationId, '',
                    '请先核对谷神修改历史。归档会移出待核验列表，保留原记录，不会再次上传、改动本地文件或推进基线。',
                    '归档后请先同步此节点源码，再核对差异。无法判断时请取消。'].join('\n')}, archive);
              if (choice !== archive) {
                  outcome.result = {...result, archiveDeclined:true};
                  continue;
              }
              await checkRecoveryScope(workspace, home, item);
              const closed = await request('/databaseProcedureVerify', {...input, archiveProof:result.archiveProof});
              if (closed.operationId !== item.operationId || closed.workspaceKey !== workspaceKey || closed.state !== 'CLOSED_UNATTRIBUTED') {
                  throw new Error('归档状态未确认，请核对原操作编号');
              }
              outcome.result = closed;
          } catch (error) {
              outcome.result = undefined;
              outcome.error = error.message;
          }
      }

      const unchanged = results.filter(({result}) => result?.state === 'PLATFORM_UNKNOWN'
          && result.reason === 'PLATFORM_BASE_UNCHANGED');
      if (unchanged.length) {
          const close = unchanged.length === 1 ? '关闭这次上传记录' : '关闭这些上传记录';
          const targets = unchanged.map(({item}) => databaseTargetLabel(item.target));
          const choice = await vscode.window.showWarningMessage(
              `谷神上有 ${targets.length} 项仍是上传前的版本和正文。是否关闭对应记录？`,
              {modal:true, detail:[...targets, '', '关闭记录只更新本地状态。之后可在「上传源码」重新审阅。'].join('\n')},
              close);
          if (choice === close) {
              for (const outcome of unchanged) {
                  try {
                      await checkRecoveryScope(workspace, home, outcome.item);
                      outcome.result = await request('/databaseProcedureVerify', {...outcome.input, closeUnchanged:true});
                  } catch (error) {
                      outcome.error = `未关闭上传记录 · ${error.message}`;
                  }
              }
          }
      }

      if (results.length === 1 && !results[0].error) return showDatabasePublication(workspace, results[0].result, 'DATABASE 上传核查结果', undefined, scmScope);
      await refreshPublications(workspace, results.map(outcome => outcome.result));
      showSourceResult(workspace, 'DATABASE 上传核查结果', [
          `核对 ${results.length} 项 · ${results.filter(({error}) => error).length} 项未能完成检查`,
          ...limitedResultLines(results, ({item, result, error}) => [
              result ? databasePublicationMessage(result, workspace) : `${databaseTargetLabel(item.target)} · 未能检查`,
              error, result?.operationId || item.operationId,
          ].filter(Boolean).join(' · ')),
      ]);
  }

  async function selectDatabaseTab(workspace, request, {origins, systemId, dataSourceId}) {
      const {contexts} = await request(`/pageContext?${new URLSearchParams({workspaceKey:workspace.workspaceKey})}`);
      const tabs = contexts.filter(tab => origins.includes(tab.pageOrigin));
      if (tabs.length === 1) return tabs[0];
      const preferred = tabs.filter(tab => dataSourceId === undefined
          ? tab.mode === 'page-source' && tab.systemId === systemId
          : tab.mode === 'procedure' && tab.dataSourceId === dataSourceId);
      if (preferred.length === 1) return preferred[0];
      if (tabs.length) {
          throw new Error(`Chrome 有 ${tabs.length} 个与项目平台地址匹配的页签。请保留一个已登录的谷神页签再重试。`);
      }
      if (contexts.length) {
          const connected = [...new Set(contexts.map(tab => tab.pageOrigin))].join('、');
          throw new Error(`Chrome 当前连接的是 ${connected}，这个项目使用 ${origins.join('、')}。请打开项目对应的谷神地址后重试。`);
      }
      throw new Error(`Nexus 没有收到这个项目的谷神页签。请在 Chrome 打开 ${origins.join('、')}，登录后刷新页面，并确认 Guthon Bridge 已配对。`);
  }

  async function reviewDatabaseMerge(workspace, node) {
      if (getSelected && (await getSelected())?.workspaceKey !== workspace.workspaceKey) return false;
      const items = await readDatabaseChanges(workspace);
      const candidates = items.filter(record => record.needsMerge && (!node ||
          node.sourceType === record.sourceType && (node.groups || []).every((part, index) => record.groups?.[index] === part)));
      if (!candidates.length) return false;
      const picked = candidates.length === 1 ? {record:candidates[0]} : await vscode.window.showQuickPick(
          candidates.map(record => ({label:record.name || record.funId, detail:record.sourcePath, record})),
          {title:'与同步后的源码比较并合并'}
      );
      if (picked) await compareDatabaseSource(workspace, picked, true, true);
      return true;
  }

  async function prepareDatabaseUpload(workspace, {identity, preview}, threeWay) {
      const {system_id:systemId, data_source_id:dataSourceId} = preview.databaseIdentity;
      const key = workspace.workspaceKey;
      const isPage = identity.sourceType === 'page';
      if (isPage && !systemId) throw new Error('无法核对页面所属子系统，请同步页面所在目录后重新审阅');
      if (!isPage && !dataSourceId) throw new Error('无法核对过程函数所属数据源，请同步所在过程包后重新审阅');
      const request = (route, payload) => {
          if (identity.home !== getTool()?.toolHome) throw new Error('本地数据目录已切换，请重新审阅');
          return databaseBridgeRequest(identity.home, route, payload);
      };
      const origins = preview.uploadOrigin ? [preview.uploadOrigin] : preview.pageOrigins ?? [];
      if (!origins.length) throw new Error('这个项目还没有登记上传用的谷神地址。请在项目设置中核对项目配置，为此项目登记实际登录的地址（含协议和端口）。');
      const tab = await selectDatabaseTab(workspace, request, {origins, systemId, dataSourceId:isPage ? undefined : dataSourceId});
      const approval = {reviewId:preview.reviewId, sourceHash:preview.sourceHash, compareMirror:true};
      const input = {workspaceKey:key, contextId:tab.contextId, recordId:identity.recordId,
          sourceId:identity.sourceId, sourcePath:identity.sourcePath, ...approval};
      const {native: {latestContent, merge, ...native}} = await request('/databaseSourcePreflight', {
          ...input, includeLatest:true, threeWay,
      });
      if (preview.requiresOverwriteCheck && !native.overwriteChecked) {
          throw new Error('当前 Bridge 不支持防覆盖检查，请更新 Nexus 并重启本地 Bridge 后重新审阅');
      }
      return {identity, approval, input, native, latestContent, merge};
  }

  async function uploadDatabaseSources(workspace, records, mode, { checkScope, scmScope, staged } = {}) {
      if (!records.length) {
          void vscode.window.showInformationMessage('当前项目没有已保存的本地源码修改。');
          return;
      }
      const output = getOutput?.();
      const diagnostic = openToolDiagnostic?.('database-upload') ?? null;
      const elapsed = operationTimer();
      const label = `谷神 DATABASE · 上传源码 · ${workspace.workspaceKey}`;
      const log = (message, sourcePath, channel = output) => channel?.appendLine(
          [label, sourcePath && JSON.stringify(sourcePath), message].filter(Boolean).join(' · '));
      const trace = (message, sourcePath) => log(message, sourcePath, diagnostic);
      const logFailure = (message, sourcePath) => {
          log(message, sourcePath);
          trace(message, sourcePath);
      };
      const failureText = (stage, error) => [
          stage, /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code) && error.code,
          String(error?.message || error).replace(/[\r\n]+/g, ' '),
      ].filter(Boolean).join(' · ');
      output?.show?.(true);
      const start = `开始审阅 · 候选 ${records.length} 项`;
      log(diagnostic ? `${start} · 诊断文件 ${diagnostic.url}` : start);
      trace(start);
      const home = getTool()?.toolHome;
      const byPath = new Map(records.map(record => [record.sourcePath, record]));
      let stagingChanged = false;
      const clearUploadedStage = (sourcePath, sourceHash) => {
          const snapshot = staged?.get(sourcePath);
          if (snapshot && snapshot.sourceHash === sourceHash && scmScope.staged.get(sourcePath) === snapshot) {
              scmScope.staged.delete(sourcePath);
              stagingChanged = true;
          }
      };
      const platformReview = async (sourcePath, threeWay = true) => {
          const reviewElapsed = operationTimer();
          await checkScope?.();
          if (databaseUploadAvailability[mode]) throw new Error(databaseUploadAvailability[mode]);
          const record = byPath.get(sourcePath);
          if (!record) throw new Error('上传选择不属于当前项目的修改清单');
          const identity = databaseEditIdentity(workspace, {record}, home);
          trace('读取已保存的本地候选及同步基线', sourcePath);
          const preview = await databaseRequest(identity, 'publish-preview', {compareMirror:true});
          if (staged?.has(sourcePath) && preview.sourceHash !== staged.get(sourcePath).sourceHash) {
              throw new Error(`暂存源码已变化，请重新暂存：${sourcePath}`);
          }
          const platformElapsed = operationTimer();
          trace(`请求 Bridge 平台预检 · 本地核对耗时 ${reviewElapsed()}`, sourcePath);
          const review = await prepareDatabaseUpload(workspace, {identity, preview}, threeWay);
          trace(`Bridge 预检已返回 · 谷神版本 ${JSON.stringify(review.native.version)} · 耗时 ${platformElapsed()}`, sourcePath);
          return {record, preview, ...review, preflightTime:reviewElapsed()};
      };
      const showReview = ({identity, preview, latestContent, merge, overwriteChoice}) => {
          const merged = merge?.state === 'READY';
          const compare = {
              baseContent:latestContent ?? preview.baseContent,
              content:overwriteChoice === 'protect' ? merge.overwrite.protectedContent : merged ? merge.content : preview.content,
              sourceHash:preview.sourceHash,
          };
          const label = overwriteChoice === 'protect' ? '保留平台改动的候选' : merge?.overwrite ? '待核对覆盖的候选'
              : merged ? '三方合并候选' : workspace.databaseCheckout ? '本地源码' : 'Workcopy';
          const title = `${identity.documentName} · 谷神最新源码 ↔ ${label}`;
          return showDatabaseDiff(identity, compare, title, {editable:!merged && (latestContent !== undefined || merge?.state === 'CONFLICT')});
      };
      const pending = ['manual','closed'].includes(mode) && databasePublicationRequest
          ? await pendingDatabaseUploads(workspace, home) : [];
      const bySource = new Map(records.map(record => [record.sourcePath, uploadsForRecord(pending, record)]));
      let chosen = [...byPath.keys()];
      if (!scmScope) {
          const entries = records.map(record => ({path:record.sourcePath, name:record.name || record.funId,
              type:categoryLabels[record.sourceType], state:uploadState(workspace, record, bySource.get(record.sourcePath))}));
          chosen = await reviewDatabaseUpload(vscode, entries, async sourcePath => {
                  try {
                      if (bySource.get(sourcePath)?.length) {
                          return await compareDatabaseSource(workspace, {record:byPath.get(sourcePath)}, true);
                      }
                      const review = await platformReview(sourcePath);
                      await showReview(review);
                      if (review.merge?.state === 'CONFLICT') {
                          showSourceResult(workspace, 'DATABASE 上传审阅结果', [
                              review.identity.sourcePath, ...describeDatabaseConflicts(review.merge).split('\n'),
                          ]);
                      }
                  } catch (error) {
                      logFailure(failureText('无法查看上传差异', error), sourcePath);
                      throw error;
                  }
              }, {selectAll:records.length === 1});
      }
      if (!chosen?.length) {
          log(`已取消选择 · 耗时 ${elapsed()}`);
          return;
      }

      const ready = [];
      const outcomes = new Map();
      const recordReviewOutcome = (sourcePath, message) => {
          outcomes.set(sourcePath, message);
          logFailure(message, sourcePath);
      };
      const recovered = [];
      const completed = new Set();
      const paths = [...new Set(chosen)];
      for (const sourcePath of paths) {
          try {
              const record = byPath.get(sourcePath);
              if (!record) throw new Error('上传选择不属于当前项目的修改清单');
              const matches = bySource.get(sourcePath);
              if (matches.length) {
                  const [item] = matches;
                  if (matches.length !== 1 || item.state !== 'MIRROR_PENDING'
                      || (item.sourcePath && item.sourcePath !== sourcePath) || !item.target.sourceId) {
                      recordReviewOutcome(sourcePath, '存在未核验的原上传记录，未重新上传。请在「本地修改 → 继续检查上传结果」核对');
                      continue;
                  }
                  await checkScope?.();
                  await checkRecoveryScope(workspace, home, {...item, sourcePath});
                  const result = await databasePublicationRequest(home, '/databaseProcedureVerify',
                      {workspaceKey:workspace.workspaceKey, operationId:item.operationId});
                  if (result.operationId !== item.operationId || result.workspaceKey !== workspace.workspaceKey) {
                      throw new Error('原上传核验返回的项目或操作编号不一致');
                  }
                  const message = databasePublicationMessage(result, workspace);
                  outcomes.set(sourcePath, message);
                  log('仅核验原记录，未重新上传 · ' + message, sourcePath);
                  if (mirroredDatabasePublication(result)) {
                      if (result.state === 'VERIFIED' && result.workcopyState === 'CLEAN'
                          && !result.pageDifferences?.reviewCount) {
                          clearUploadedStage(sourcePath, record.sourceHash);
                          completed.add(sourcePath);
                      }
                      recovered.push(result);
                  }
                  if (paths.length === 1) return await showDatabasePublication(workspace, result, 'DATABASE 上传核查结果', undefined, scmScope);
                  continue;
              }
              // Re-read the local candidate and the platform after any earlier diff was opened.
              let review = await platformReview(sourcePath);
              if (review.merge?.state === 'ALREADY_CURRENT') {
                  recordReviewOutcome(sourcePath, '谷神已包含本地改动，未重新上传。没有匹配的待核验记录，请在源码树同步此节点后核对本地差异');
                  continue;
              }
              if (review.merge?.overwrite && paths.length !== 1) {
                  const check = review.merge.overwrite;
                  recordReviewOutcome(sourcePath, `防覆盖检查未通过，请单独审阅此项 · ${overwriteSummary(check).replaceAll('\n', ' · ')}`);
                  continue;
              }
              if (paths.length === 1 || review.latestContent !== undefined || review.merge) await showReview(review);
              if (review.merge?.state === 'CONFLICT') {
                  const detail = describeDatabaseConflicts(review.merge);
                  if (paths.length !== 1 || review.latestContent !== undefined) {
                      recordReviewOutcome(sourcePath, `未进入本次上传 · ${detail.replaceAll('\n', ' · ')}`);
                      continue;
                  }
                  const manual = workspace.databaseCheckout ? '审阅已手动合并的本地源码' : '审阅已手动合并的 Workcopy';
                  const choice = await vscode.window.showWarningMessage('此项存在三方合并冲突',
                      {modal:true, detail:`${detail}\n\n如已在${workspace.databaseCheckout ? '本地源码' : ' Workcopy '}中处理冲突，可单独审阅当前内容并确认上传。`}, manual);
                  if (choice !== manual) {
                      recordReviewOutcome(sourcePath, `未进入本次上传 · ${detail.replaceAll('\n', ' · ')}`);
                      continue;
                  }
                  review = await platformReview(sourcePath, false);
                  if (workspace.databaseCheckout && !review.merge?.overwrite?.manual) {
                      throw new Error('手动合并核查未完成，请核对最新平台源码后重新审阅');
                  }
                  await showReview(review);
              }
              if (review.latestContent !== undefined && review.merge?.state !== 'READY') {
                  const reason = review.merge?.state === 'NO_BASELINE' ? '缺少可核验的共同基线。' : '';
                  throw new Error(`${reason}已打开与谷神最新源码的比较。请保留所需本地改动，合并后同步此节点并重新上传`);
              }
              const risk = review.merge?.overwrite;
              if (risk) {
                  const protect = '保留平台改动并查看合并结果';
                  const replace = risk.count ? '我已核对，仍要回退这些改动' : '已逐项核对平台差异';
                  const stop = '返回检查差异';
                  const summary = overwriteSummary(risk);
                  const choice = await vscode.window.showWarningMessage(
                      risk.count ? '这次上传可能覆盖近期改动' : '本次上传需要单独核对差异',
                      {modal:true, detail:[databaseTargetLabel(review.native), summary, '',
                       '左侧是谷神当前源码，右侧是待上传内容。尚未保存，取消后保留本地修改。'].join('\n')},
                      ...(risk.protectedContent !== undefined ? [protect] : []), stop, replace);
                  if (choice !== replace && !(choice === protect && risk.protectedContent !== undefined)) {
                      recordReviewOutcome(sourcePath, '已停止上传，请核对差异后重新审阅');
                      continue;
                  }
                  review.overwriteChoice = choice === protect ? 'protect' : 'replace';
                  if (review.overwriteChoice === 'protect') await showReview(review);
              }
              const comparison = risk ? '已单独核对覆盖风险' : review.merge?.state === 'READY' ? '已生成三方合并候选' : '与同步镜像一致';
              const version = review.native.version === '' ? '空版本' : review.native.version;
              log(`预检通过 · 谷神版本 ${version} · ${comparison} · 耗时 ${review.preflightTime}`, sourcePath);
              ready.push(review);
          } catch (error) {
              recordReviewOutcome(sourcePath, failureText('未进入本次上传', error));
              if (paths.length === 1) throw error;
          }
      }
      const showResults = () => showSourceResult(workspace, 'DATABASE 上传结果', [
          `已完成 ${completed.size} 项 · 其余结果 ${paths.length - completed.size} 项 · 总耗时 ${elapsed()}`,
          ...limitedResultLines([...outcomes], ([sourcePath, message]) => sourcePath + ' · ' + message),
      ]);
      if (recovered.length) await refreshPublications(workspace, recovered);
      else if (stagingChanged) await refreshDatabaseScm(workspace.workspaceKey);
      if (!ready.length) return showResults();

      const confirm = mode === 'manual' ? '保存到谷神平台' : '确认模拟上传';
      const edit = '比较并合并';
      const canEdit = paths.length === 1 && !ready[0].merge && (ready[0].record.needsMerge || ready[0].record.needsReview);
      const details = ready.flatMap(({identity, record, native, merge, overwriteChoice}) => [
          [identity.documentName, native.origin, native.dataSourceId && `数据源 ${native.dataSourceId}`,
              databaseTargetLabel(native), native.version === '' ? '谷神源码版本为空（首次保存）' : `谷神源码版本 ${native.version}`].filter(Boolean).join(' · '),
          ...(paths.length > 1 ? [identity.sourcePath] : []),
          ...(identity.sourceType === 'procedure' ? ['未签出的函数会先由当前配对账号签出。'] : []),
          ...(native.procedureInheritance === 'preserve' ? ['保留继承标记，保存项目侧脚本。']
              : native.procedureInheritance === 'materialize' ? ['保存为独立的项目实现，该函数后续使用项目正文。'] : []),
          ...(overwriteChoice === 'protect' ? ['已选择保留平台改动。请核对右侧合并结果。']
              : overwriteChoice === 'replace' ? [overwriteSummary(merge.overwrite), '将按右侧已审阅内容保存，覆盖对应平台内容。']
              : merge?.state === 'READY' ? [`使用共同基线 ${merge.baseVersion} 生成的三方合并候选。`]
              : record.needsMerge ? ['本地源码与当前同步版本有差异。请确认右侧已经合并所需改动。']
                  : record.needsReview ? ['历史基线未知。请确认要上传的改动已与当前谷神源码核对。'] : []),
      ]);
      if (outcomes.size) details.push('', ...[...outcomes].map(([sourcePath, reason]) => `${sourcePath} · ${reason}`));
      const choice = await vscode.window.showWarningMessage(
          paths.length === 1 ? `将已审阅的${ready[0].overwriteChoice ? '候选源码' : ready[0].merge ? '三方合并候选' : workspace.databaseCheckout ? '本地源码' : '本地工作副本'}保存到 ${workspace.displayName}？`
              : `将 ${ready.length} 项源码保存到 ${workspace.displayName}？`,
          {modal:true, detail:details.join('\n')}, confirm, ...(canEdit ? [edit] : [])
      );
      if (choice !== confirm) {
          log(`本次保存未确认 · 耗时 ${elapsed()}`);
          if (choice === edit) return compareDatabaseSource(workspace, {record:ready[0].record}, true, true);
          return;
      }
      log(`已确认${mode === 'manual' ? '上传' : '模拟上传'} · ${ready.length} 项`);

      const published = [];
      for (const {identity, approval, input, native, merge, overwriteChoice} of ready) {
          try {
              await checkScope?.();
              trace('确认后重新核对候选版本', identity.sourcePath);
              await databaseRequest(identity, 'publish-confirm', approval);
              await checkScope?.();
              if (identity.home !== getTool()?.toolHome) throw new Error('本地数据目录已切换，请重新审阅');
          } catch (error) {
              logFailure(failureText('确认后的本地核对失败，未发送保存请求', error), identity.sourcePath);
              if (paths.length === 1) throw error;
              continue;
          }
          const saveElapsed = operationTimer();
          try {
              trace('请求 Bridge 保存并回读', identity.sourcePath);
              const result = await databasePublicationRequest(identity.home, '/databaseProcedurePublish', {
                  ...input, native, confirmationId:randomUUID(),
                  ...(merge?.state === 'READY' ? {mergeReviewId:merge.reviewId} : {}),
                  ...(overwriteChoice ? {overwriteChoice, manualReview:merge.overwrite.manual} : {}),
              });
              const timing = `保存与核对耗时 ${saveElapsed()}`;
              const evidence = databasePublicationEvidence(result);
              trace([databasePublicationLabel(result, workspace), evidence, timing].filter(Boolean).join(' · '), identity.sourcePath);
              if (result.state === 'VERIFIED') {
                  clearUploadedStage(identity.sourcePath, approval.sourceHash);
                  if (!['CONFLICT', 'EDITED'].includes(result.workcopyState) && !(result.pageDifferences?.reviewCount > 0)) {
                      completed.add(identity.sourcePath);
                  }
              }
              if (paths.length === 1) {
                  return showDatabasePublication(workspace, result, 'DATABASE 上传结果', `${timing} · 总耗时 ${elapsed()}`, scmScope);
              }
              log([databasePublicationMessage(result, workspace), evidence, timing]
                  .filter(Boolean).join(' · '), identity.sourcePath);
              if (mirroredDatabasePublication(result)) published.push(result);
          } catch (error) {
              const message = failureText(`未收到 Bridge 保存结果 · 耗时 ${saveElapsed()}`, error);
              logFailure(`${message} · 请在「本地修改 → 继续检查上传结果」核对本次记录`, identity.sourcePath);
          }
      }
      if (published.length) await refreshPublications(workspace, published);
      else if (stagingChanged) await refreshDatabaseScm(workspace.workspaceKey);
      return showResults();
  }

  async function revertDatabaseSources(workspace, records, home, checkScope) {
      const ready = [];
      const results = new Map();
      for (const record of records) {
          const identity = databaseEditIdentity(workspace, { record }, home);
          try {
              await checkScope();
              const { reviewId } = await databaseRequest(identity, 'revert-preview', {});
              if (!reviewId) throw new Error('工具后端未返回退回审阅结果');
              ready.push({ identity, reviewId });
          } catch (error) {
              results.set(identity.sourcePath, `已保留 · ${error.message}`);
          }
      }
      const detail = [
          workspace.databaseCheckout ? '将用谷神同步基线恢复以下本地源码。请确认要丢弃这些改动。'
              : '将用当前同步镜像覆盖以下 Workcopy 的已保存改动。请确认要丢弃这些改动。',
          ...ready.map(({ identity }) => identity.sourcePath),
          ...[...results].map(([sourcePath, result]) => `${sourcePath} · ${result}`),
      ].join('\n');
      const confirm = '退回本地修改';
      if (ready.length) {
          await checkScope();
          const choice = await vscode.window.showWarningMessage(
              `退回 ${workspace.displayName} 的 ${ready.length} 项本地修改？`, { modal: true, detail }, confirm);
          if (choice !== confirm) return;
      }
      const restored = new Set();
      for (const { identity, reviewId } of ready) {
          try {
              await checkScope();
              const result = await databaseRequest(identity, 'revert-confirm', { reviewId });
              if (!result.restored) throw new Error('工具后端未确认恢复结果');
              restored.add(identity.sourcePath);
              results.set(identity.sourcePath, '已恢复到同步镜像');
          } catch (error) {
              results.set(identity.sourcePath, `退回未确认 · ${error.message}`);
          }
      }
      await databaseChangesChanged(workspace.workspaceKey, restored);
      if (home === getTool()?.toolHome) await pageEditors.get('database')?.sourceChanged(workspace.workspaceKey, [...restored]);
      showSourceResult(workspace, 'DATABASE 退回结果', [
          `已退回 ${restored.size} 项 · 待核对或保留 ${records.length - restored.size} 项`,
          ...limitedResultLines(records.filter(record => !restored.has(record.sourcePath)),
              record => `${record.sourcePath} · ${results.get(record.sourcePath)}`),
      ]);
      if (restored.size === records.length) {
          void vscode.window.showInformationMessage(`已退回 ${restored.size} 项 DATABASE 本地修改`);
      }
  }

  async function runDatabaseScmOperation(scope, operation, run) {
      if (scope.activeOperation) {
          throw new Error('当前项目正在审阅或处理 DATABASE 源码，请等待本次操作结束');
      }
      scope.activeOperation = operation;
      let result;
      try {
          result = await run();
      } finally {
          scope.activeOperation = undefined;
      }
      if (!result?.notify) return result;
      void result.notify().catch(error => vscode.window.showErrorMessage('处理上传记录失败 · ' + error.message));
  }

  async function databaseScmAction(action, args) {
      const upload = action === 'upload' || action === 'upload-all';
      // A repeated click may refer to a row already removed by the upload refresh.
      if (upload && databaseScm.scope?.activeOperation === 'upload') return;
      // VS Code appends preserveFocus when it runs a resource row's open command.
      const fromRow = action === 'diff' && args.length === 2 && typeof args[1] === 'boolean';
      const editorOptions = fromRow ? {preserveFocus:args[1]} : undefined;
      const { scope, paths, all, group } = databaseScm.selection(fromRow || action === 'open' ? args.slice(0, 1) : args);
      const { workspace, home } = scope;
      const selectedChanges = scope.changes;
      const staged = upload ? new Map(scope.staged) : undefined;
      const uploadGroup = action === 'upload' ? group || (all ? staged.size ? 'staged' : 'unstaged' : undefined) : undefined;
      const checkScope = async () => {
          const current = await getSelected();
          if (databaseScm.scope !== scope || home !== getTool()?.toolHome || current?.sourceMode !== 'database'
              || current.workspaceKey !== workspace.workspaceKey || current.root !== workspace.root
              || current.databaseCheckout !== workspace.databaseCheckout || current.checkoutPath !== workspace.checkoutPath
              || current.workcopyDir !== workspace.workcopyDir || current.readonlyDir !== workspace.readonlyDir) {
              throw new Error('当前 DATABASE 项目已切换，请重新选择源码');
          }
      };
      if (action === 'open') {
          await checkScope();
          if (all || group || paths.length !== 1) throw new Error('请选择一项 DATABASE 源码打开');
          const item = await databaseTree.findSource(workspace, selectedChanges.get(paths[0]));
          await checkScope();
          if (!item) throw new Error('DATABASE 变更不在当前源码目录，请刷新或重建索引后重试');
          return sourceTree.openSourceNode(workspace.workspaceKey, item);
      }
      if (action === 'refresh') {
          await checkScope();
          if (!databaseSyncs.has(databaseScope(workspace,home))) return databaseScm.refresh(scope);
          return;
      }
      if (action === 'merge') {
          await checkScope();
          if (all || group || paths.length !== 1) throw new Error('请选择一项 DATABASE 源码处理冲突');
          return resolveDatabaseMerge(workspace, selectedChanges.get(paths[0]));
      }
      if (action === 'diff' && paths.length === 1) {
          await checkScope();
          const record = selectedChanges.get(paths[0]);
          if (record.outOfScope || record.needsMerge || record.needsReview) return resolveDatabaseMerge(workspace, record);
          return compareDatabaseSource(workspace, { record }, true, false, editorOptions);
      }
      return runDatabaseScmOperation(scope, upload ? 'upload' : action, async () => {
          await checkScope();
          if (action === 'verify') {
              if (all) return await verifyDatabaseUploads(workspace, undefined, home, scope);
              const pending = await pendingDatabaseUploads(workspace, home);
              await checkScope();
              const matches = new Set(paths.flatMap(path => uploadsForRecord(pending, selectedChanges.get(path))));
              return await verifyDatabaseUploads(workspace, [...matches], home, scope);
          }
          const fresh = await readDatabaseChanges(workspace);
          await checkScope();
          const wanted = new Set(paths);
          const records = fresh.filter(record => {
              if (record.outOfScope && action !== 'diff') return false;
              const sourcePath = record.sourcePath;
              if (uploadGroup === 'staged') return sameSource(record, staged.get(sourcePath));
              if (uploadGroup === 'unstaged') return !staged.has(sourcePath);
              if (action === 'upload-all' || all && action === 'diff') return true;
              return wanted.has(sourcePath) && sameSource(record, selectedChanges.get(sourcePath));
          });
          if (!records.length) return vscode.window.showInformationMessage('所选范围没有已保存的 DATABASE 本地修改');
          if (action === 'stage') {
              for (const record of records) {
                  if (!record.sourceHash) throw new Error(`无法核对当前源码版本：${record.sourcePath}`);
                  assertSavedDatabaseWorkcopy(workspace, databaseEditIdentity(workspace, {record}, home));
              }
              for (const {sourcePath, sourceId, sourceType, sourceHash} of records) {
                  scope.staged.set(sourcePath, {sourceId, sourceType, sourceHash});
              }
              return databaseScm.render(scope, fresh);
          }
          if (action === 'unstage') {
              for (const {sourcePath} of records) scope.staged.delete(sourcePath);
              return databaseScm.render(scope, fresh);
          }
          if (action === 'diff') {
              const picked = await vscode.window.showQuickPick(records.map(record => ({
                  label: changeLabel(record), description: changeState(record), detail: record.sourcePath, record,
              })), { title: '查看 DATABASE 源码差异' });
              await checkScope();
              if (picked?.record.outOfScope) return resolveDatabaseMerge(workspace, picked.record);
              if (picked) return compareDatabaseSource(workspace, picked, true);
              return;
          }
          if (action === 'revert') return await revertDatabaseSources(workspace, records, home, checkScope);
          const outdated = records.find(record => {
              const version = staged.get(record.sourcePath);
              return version && (version.sourceHash !== record.sourceHash || !sameSource(record, version));
          });
          if (outdated) throw new Error(`暂存源码已变化，请重新暂存：${outdated.sourcePath}`);
          const mode = await getDatabasePublicationMode(workspace, home);
          await checkScope();
          return await uploadDatabaseSources(workspace, records, mode, { checkScope, scmScope:scope, staged });
      });
  }

  const getDatabasePublicationMode = (workspace, home) => databasePublicationRequest
    ? databasePublicationMode?.(home, workspace.workspaceKey) ?? 'simulation' : 'closed';

  async function action(workspace, name) {
    const key = workspace.workspaceKey;
    try {
      if (name === 'pull') return await update(workspace);
      if (name === 'refresh-source-view') {
        if (manifest(workspace)) {
          catalog.refresh(key);
          if (workspace.workingCopies?.length && workspace.capabilities?.['svn.status']) await scopedScm.refresh(workspace);
        } else {
          if (workspace.sourceMode === 'database') databaseTree.refresh();
          sourceTree.refresh();
          if (workspace.sourceMode === 'database') await refreshDatabaseScm(key);
        }
        return;
      }
      if (name === 'upload' && manifest(workspace)) return await review(workspace, 'platform-save');
      if (name === 'changes' || name === 'upload') {
        if (workspace.sourceMode === 'svn') return await pickChange(workspace);
        if (workspace.sourceMode === 'database') {
          const publicationMode = await getDatabasePublicationMode(workspace, getTool()?.toolHome);
          const items = await readDatabaseChanges(workspace);
          if (name === 'upload') {
              const eligible = items.filter(record => !record.outOfScope);
              if (eligible.length !== items.length) void vscode.window.showInformationMessage('已跳过移出同步范围的源码，请在本地修改中单独处理');
              if (!eligible.length && items.length) return;
              return await uploadDatabaseSources(workspace, eligible, publicationMode);
          }
          const home = getTool()?.toolHome;
          let pending = [];
          let unavailable = !['manual','closed'].includes(publicationMode);
          if (items.length && ['manual','closed'].includes(publicationMode) && databasePublicationRequest) {
              try { pending = await pendingDatabaseUploads(workspace, home); }
              catch (error) {
                  unavailable = true;
                  getOutput?.()?.appendLine('无法读取上传记录 · ' + error.message);
              }
          }
          const picked = await vscode.window.showQuickPick([
            ...items.map(record => {
              const matches = uploadsForRecord(pending, record);
              const description = matches.length || unavailable || record.outOfScope || record.needsMerge || record.needsReview
                ? uploadState(workspace, record, matches) : '可审阅上传';
              return {label:record.name || record.funId,detail:record.sourcePath,description,record,matches};
            }),
            ...(['manual', 'closed'].includes(publicationMode) && databasePublicationRequest
              ? [{label:'继续检查上传结果', verify:true}] : []),
            ...(workspace.databaseCheckout && databasePublicationRequest
              ? [{label:'查看上传回读差异', differences:true}] : []),
            ...(!workspace.databaseCheckout ? [{label:'按目录打开已有 Workcopy',description:'查看、比较或导出其他副本'}] : []),
          ], {title:`${workspace.displayName} · DATABASE 本地源码变更`});
          if (!picked) return;
          if (picked.verify) return await verifyDatabaseUploads(workspace, undefined, home);
          if (picked.differences) return await selectDatabasePublicationDifferences(workspace);
          if (picked.record) {
            if (picked.matches?.length) {
              const [item] = picked.matches;
              const action = await vscode.window.showQuickPick([
                {label:'核验原上传记录并更新本地基线', verify:true, detail:'只检查原操作，保留上传后的本地修改，不会再次上传'},
                ...(picked.matches.length === 1 && item.canCompareReadback
                  ? [{label:'查看上传回读差异', differences:true}] : []),
                {label:'查看本地修改', compare:true},
              ], {title:picked.label + ' · ' + picked.description, placeHolder:item.operationId});
              if (!action) return;
              if (action.verify) return await verifyDatabaseUploads(workspace, picked.matches, home);
              if (action.differences) {
                  if (home !== getTool()?.toolHome) throw new Error('数据目录已切换，请重新选择源码');
                  return await showDatabasePublicationDifferences(workspace, item);
              }
            }
            if (picked.record.outOfScope || picked.record.needsMerge || picked.record.needsReview) return await resolveDatabaseMerge(workspace, picked.record);
            return await compareDatabaseSource(workspace, picked, true, true);
          }
        }
        if (workspace.databaseCheckout) return;
        const picked = await vscode.window.showOpenDialog({ canSelectFiles:false,canSelectFolders:true,
          defaultUri:vscode.Uri.file(workspace.workcopyDir),title:'选择当前项目的工作副本' });
        if (!picked?.length) return;
        const choice = await vscode.window.showQuickPick([
          {label:'查看状态',action:'status'}, {label:'比较 readonly 与工作副本',action:'diff'},
          {label:'生成交付材料',action:'package'},
        ], {title:workspace.displayName + ' · 工作副本'});
        if (!choice) return;
        const value = await run(workspace, 'workcopy', [choice.action,picked[0].fsPath,'--json']);
        if (value.output) return vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(value.output)),{preview:true});
        return report(value);
      }
      if (name === 'history') {
        if (manifest(workspace)) {
          const chosen = await vscode.window.showQuickPick(['SVN 提交回执','源码同步记录'],{title:workspace.displayName + ' · 操作记录'});
          if (!chosen) return;
          if (chosen === 'SVN 提交回执') return report(await backend.deliveryStatus(key));
        }
        return showPullHistory({vscode,client,workspaceKey:key,workspaceRoot:workspace.root});
      }
      if (name === 'search') {
        if(workspace.sourceMode==='database')return await databaseTree.search(workspace);
        if(manifest(workspace)) {
          const picked=await showWorkspaceSearch({vscode,sourceOnly:true,sourceMode:'svn',title:`搜索当前项目 · ${workspace.displayName}`,
            search:async (text,_offset,sourceType)=>{
              const args=['find','--keyword='+text,'--limit','50'];
              if(sourceType) args.push('--source-type',sourceType);
              const result=await backend.run(key,args);
              return {truncated:result.truncated,items:result.candidates.map(item=>({kind:'source',label:item.source_name || item.fun_id || item.source_id,
                description:item.source_path,object:{sourceType:item.source_table,sourceId:item.source_id,funId:item.fun_id,
                  workingCopyId:item.working_copy_id,sourcePath:item.source_path,sourceName:item.source_name}}))};
            }});
          if(picked && (await getSelected())?.workspaceKey===key)return await openFragments(workspace,picked.item.object);
          return;
        }
        const word = await vscode.window.showInputBox({title:'搜索 '+workspace.displayName+' 的本地索引'});
        if (!word?.trim()) return;
        return report(await run(workspace,'search',['--query',word.trim()]));
      }
      if(name==='reindex') {
        if(await runTool('reindex',[],false,key)) {
          if(workspace.sourceMode==='svn')catalog.refresh(key);
          await refreshProjects();
        }
        return;
      }
      if (name === 'connection' || name === 'scope') {
        const input = workspace.configuration?.schemaVersion === 3;
        const database = workspace.sourceMode === 'database';
        const connectionCommand = sourceSettingsRequest(workspace);
        const configureScope = () => configureSourceScope({vscode,workspace,request:connectionCommand,refreshProjects});
        if (name === 'scope') {
          if (input && (database || manifest(workspace))) return await configureScope();
          return vscode.commands.executeCommand('gushenCompletion.openProjectConfiguration',key);
        }
        if (!input) return vscode.commands.executeCommand('gushenCompletion.openProjectConfiguration',key);
        return await configureSourceConnection({vscode,workspace,
          load:()=>connectionCommand({action:'show'}),save:connectionCommand,refreshProjects});
      }
      if (name === 'svn-scope' && manifest(workspace)) return report(await backend.scopePreview(key));
      if (name === 'svn-remote' && manifest(workspace) && workspace.workingCopies?.length) {
        const status=await scopedScm.refreshRemote(workspace);
        return vscode.window.showInformationMessage('已检查远端变更：'+(status?.remoteChanges?.length || 0)+' 项');
      }
      if (name === 'svn-login-cache' && manifest(workspace)) {
        const password = await vscode.window.showInputBox({ title:'输入当前配置中的 SVN 用户密码', password:true });
        if (password === undefined) return;
        await backend.cacheAuthentication(key,password);
        return vscode.window.showInformationMessage('SVN 登录已验证，可重试更新源码');
      }
      if (name === 'doctor') return vscode.commands.executeCommand('gushenCompletion.runDoctor',key);
    } catch (error) {
      return vscode.window.showErrorMessage(`${workspace.displayName}：${error.message}`);
    }
  }

  async function sync(workspace, workspaces) {
    selected = workspace;
    databaseTree.refresh();
    watchDatabase(workspace);
    databaseScm.setWorkspace(workspace, getTool()?.toolHome);
    const svnWorkspaces = workspaces.filter(manifest);
    watcher.sync(svnWorkspaces);
    scopedScm.syncWorkspaces(manifest(workspace) && workspace.workingCopies?.length ? [workspace] : []);
    catalog.refreshRoots();
    if (workspace?.sourceMode === 'database') {
        if(workspace.databaseCheckout && readDatabaseStatus)void refreshDatabaseScm(workspace.workspaceKey);
        else await refreshDatabaseScm(workspace.workspaceKey);
    }
    if (manifest(workspace) && workspace.workingCopies?.length && workspace.capabilities?.['svn.status']) {
      try { await scopedScm.refresh(workspace); }
      catch (error) { if (selected === workspace) vscode.window.showWarningMessage(`SVN 本地状态读取失败：${error.message}`); }
    }
  }

  async function children(workspace, item, filter) {
    try {
      if (workspace.sourceMode==='database') {
        if (databaseSyncs.has(databaseScope(workspace))) return item ? [] : [{kind:'message',label:'正在更新 DATABASE 源码，完成后刷新'}];
        return await databaseTree.children(workspace,item,filter);
      }
      if (manifest(workspace) && workspace.capabilities?.['svn.browse']) {
        if (!workspace.scopeManifestReady || (!workspace.workingCopies?.length && !workspace.index?.ready)) {
          return item ? [] : [{kind:'message',label:'尚未签出源码，请先选择同步范围并更新源码'}];
        }
        const root = item?.svnNode || (await catalog.getChildren())[0];
        if (!root) return [];
        return filterChildren(await catalog.getChildren(root),filter?.text,root,filter?.scope).map(svnNode => ({ kind:'legacy-svn', svnNode }));
      }
      if (item && item.kind !== 'legacy-category' && item.kind !== 'legacy-next') return [];
      if (!workspace.index?.ready) return [{kind:'message',label:'本地索引尚未建立，请先更新源码'}];
      const scope=filter?.scope;
      if (!item) {
        const value=await run(workspace,'legacy-source',['catalog']);
        const categories=(value.categories || []).map(sourceType=>({kind:'legacy-category',label:categoryLabels[sourceType],sourceType,
          branchKey:sourceType,workspace}));
        return scope ? filterChildren(categories,filter.text,undefined,scope) : categories;
      }
      const documents=[];
      let after=item.after || 0;
      do {
        const value=await run(workspace,'legacy-source',['catalog','--type',item.sourceType,'--after',String(after)]);
        for(const record of value.items || []) documents.push({kind:'legacy-document',label:record.name || record.funId || record.sourceId,
          object:{sourceId:record.sourceId,funId:record.funId,sourcePath:record.sourcePath},record,workspace});
        after=value.next;
      } while(scope && after);
      if(scope)return filterChildren(documents,filter.text,item,scope);
      if(after)documents.push({kind:'legacy-next',label:'更多',sourceType:item.sourceType,after});
      return documents;
    } catch (error) {
      return [{kind:'message',label:error.message}];
    }
  }

  function treeItem(item) {
    if(item.kind?.startsWith('legacy-database-'))return databaseTree.treeItem(item);
    if (item.kind === 'legacy-svn') {
      const node = catalog.getTreeItem(item.svnNode);
      const change = catalog.provideFileDecoration(node.resourceUri);
      if (change) {
        node.iconPath = new vscode.ThemeIcon(node.iconPath.id, change.color);
        node.description = [`${change.badge} · ${change.tooltip}`, node.description].filter(Boolean).join(' · ');
      }
      return node;
    }
    const node = new vscode.TreeItem(item.label,item.kind==='legacy-document'
      ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Collapsed);
    if (item.kind === 'legacy-category') node.contextValue='guthonLegacySourceCategory';
    if (item.kind === 'legacy-document') node.command={command:'gushenCompletion.openLegacyDocument',title:'查看本地源码',arguments:[item]};
    return node;
  }

  async function locateRecords(workspace, identity) {
    const args = identity.pageId ? ['--type','page','--source-id',identity.pageId]
      : ['--type','procedure','--alias',identity.alias,'--fun-id',identity.funId];
    const result = await run(workspace,'legacy-source',['locate',...args]);
    return result.items || [];
  }

  async function procedureDefinitionUris(workspace, target, document) {
    const home = getTool()?.toolHome;
    if (!home || workspace.index?.ready === false
      || document.uri.scheme === SCHEME && documentHomes.get(document.uri.toString()) !== home) return [];
    const records = await locateRecords(workspace, target);
    if (home !== getTool()?.toolHome) return [];
    return Promise.all(records.map(async record => {
      if (workspace.sourceMode === 'database' && workspace.capabilities?.['workcopy.open']) {
        return databaseCodeEditor().uriFor(databaseEditIdentity(workspace, {record}, home));
      }
      if (manifest(workspace) && workspace.capabilities?.['svn.browse'] && record.workingCopyId) {
        return virtualFs.uriFor(fragmentIdentity(workspace.workspaceKey, record));
      }
      const source = await run(workspace,'legacy-source',['read','--record-id',String(record.recordId),'--source-id='+record.sourceId]);
      return sourceTree.readonlyUri(workspace.workspaceKey,
        `${workspace.sourceMode}/${record.sourcePath}/${record.funId}.gss`,source.content);
    }));
  }

  async function locate(workspace, identity) {
    const items = await locateRecords(workspace, identity);
    if (!items.length) throw new Error('当前项目的本地索引没有该源码，请检查同步范围');
    const record = items.length === 1 ? items[0] : (await vscode.window.showQuickPick(
      items.map(item => ({label:item.name || item.sourceId, description:item.sourcePath, item})),
      {title:'选择精确源码对象'}))?.item;
    if (!record) return;
    if (workspace.sourceMode==='database') return databaseTree.open({workspace,record},false);
    if (!manifest(workspace) || !workspace.capabilities?.['svn.browse']) return openLocal({workspace,record});
    return openFragments(workspace,record);
  }

  async function openLocal(item) {
    if(item.workspace?.sourceMode==='database')return databaseTree.open(item);
    const workspace = (await getWorkspaces()).find(value => value.workspaceKey === item.workspace?.workspaceKey);
    if (!workspace || !['database','svn'].includes(workspace.sourceMode)) throw new Error('工作区已切换，请重新选择源码');
    const record = await run(workspace,'legacy-source',['read','--record-id',String(item.record.recordId)]);
    if (record.truncated) vscode.window.showInformationMessage('本地源码预览已截断');
    return report(record.content,'plaintext');
  }

  context.subscriptions.push(...subscriptions.filter(Boolean), {dispose(){
    svnCodeSaved?.dispose();
    for(const editor of pageEditors.values())editor.dispose();
    databaseWatch?.dispose();databaseRegistration?.dispose();databaseEditor?.dispose();databaseScm.dispose();
    databaseStatusProcessClient?.dispose();
    watcher.dispose();scopedScm.dispose();catalog.dispose();virtualFs.dispose();inheritedSource.dispose();svnDiffEditor.dispose();databaseDiffEditor.dispose();databasePageDiffEditor.dispose();
  }});
  return { action, databaseScmAction, login, sync, children, treeItem, openLocal, openWorkcopy:databaseTree.workcopy,
    hasUnsavedDrafts:workspace=>!!pageEditors.get(workspace.sourceMode)?.hasUnsavedDrafts(workspace.workspaceKey,getTool()?.toolHome),
    resolveDatabaseMerge, showDatabaseRawPageDiff, editSvnPage,locate,procedureDefinitionUris, virtualFs, diff, conflict,updateNode,updateRemote,sourceMenuAction,resolveSvnSourceConflict,
    review, update, openSvnChange, resolveConflict,
    history:async (workspace, sourcePath) => report((await backend.history(workspace.workspaceKey,sourcePath)).xml,'xml') };
}

function within(root, target) {
  if (!root || !target) return false;
  const result = path.relative(root, target);
  return result && result !== '..' && !result.startsWith('..' + path.sep) && !path.isAbsolute(result);
}

module.exports = { registerLegacyProjects };
