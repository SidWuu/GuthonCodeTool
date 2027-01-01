const path = require('node:path');
const {sourceFileWorkspace,virtualSourceIdentity}=require('../selector');
const {
  resolveDialectFilter,
  filterItemsByDialect,
  inferWorkspaceKeyFromPath,
}=require('../api-completion');

class PlatformReferences {
  constructor(api, options = {}) {
    this.api=api;
    this.cache=new Map();
    this.getWorkspaces=options.getWorkspaces;
    this.getToolHome=options.getToolHome;
    this.getWorkspaceRoot=options.getWorkspaceRoot || (() => '');
    this.getExplicitDialect=options.getExplicitDialect || (() => '');
  }
  workspace(document) {
    const uri=document?.uri;
    if(!uri)return undefined;
    const workspaces=this.getWorkspaces?.();
    if(uri.scheme==='file') {
      // An ambiguous or missing registered root must not inherit a stale marker.
      if(workspaces)return sourceFileWorkspace(workspaces,uri.fsPath);
      for(const [key,state] of this.api.editorState?.workspaces || [])
        if(this.api.editorState.documentPath(key,state,document))return {workspaceKey:key,root:state.root};
      const inferred=inferWorkspaceKeyFromPath(uri.fsPath);
      return inferred ? {workspaceKey:inferred} : undefined;
    }
    const identity=virtualSourceIdentity(uri,this.getToolHome?.());
    if(!identity)return;
    if(!workspaces)return {...identity,root:this.api.editorState?.workspaces?.get(identity.workspaceKey)?.root};
    return workspaces.find(w=>w.workspaceKey===identity.workspaceKey && (w.sourceMode || 'api')===identity.sourceMode);
  }
  dialectFilter(document, explicitDialect = '') {
    const workspace=this.workspace(document);
    const key=workspace?.workspaceKey || '';
    const root=workspace?.spaceRoot || workspace?.root || this.getWorkspaceRoot(document,key)
      || (document?.uri?.scheme==='file' && document.uri.fsPath ? path.dirname(document.uri.fsPath) : '');
    if(!root)return null;
    const generation=key ? this.api.sourceTree?.indexGenerations?.get(key) : '';
    const explicit=explicitDialect || this.getExplicitDialect(document, key) || '';
    return resolveDialectFilter(root, key, explicit, {
      generation,
      configuredVersion: workspace?.dialect?.source==='workspace-config' && workspace.dialect.confirmed
        ? workspace.dialect.platformVersion : '',
      allowDefault: !this.getWorkspaces,
    });
  }
  async data(document) {
    const workspace=this.workspace(document);
    if(!workspace || (workspace.sourceMode || 'api')!=='api')return [];
    const {workspaceKey:key,root}=workspace;
    const generation=this.api.sourceTree.indexGenerations.get(key);
    const cached=this.cache.get(key);
    let promise;
    if(cached && cached.root===root && cached.generation===generation) {
      promise=cached.promise;
    } else {
      promise=this.api.run(key,'reference',{kind:'api',limit:1000}).then(result=>result.items)
        .catch(error=>{if(this.cache.get(key)?.promise===promise)this.cache.delete(key);throw error;});
      this.cache.set(key,{root,generation,promise});
    }
    const items=await promise;
    const current=this.workspace(document);
    if(current?.workspaceKey!==key || current.root!==root || (current.sourceMode || 'api')!=='api'
        || this.api.sourceTree.indexGenerations.get(key)!==generation)return [];
    const filter=this.dialectFilter(document);
    return filter?.active ? filterItemsByDialect(items, filter) : items;
  }
}

async function showPlatformReference({vscode,run,ui,key}) {
  const choice=await vscode.window.showQuickPick([
    {label:'前端 JavaScript API',kind:'api',selector:'javascript'},
    {label:'服务端谷神脚本 API',kind:'api',selector:'guthonscript'},
    {label:'页面结构与属性',kind:'schema'}, {label:'控件事件与上下文',kind:'events'},
    {label:'编写规则',kind:'rules'}, {label:'资料覆盖与缺失项',kind:'overview'},
  ],{title:'当前项目开发参考'});
  if(!choice)return;
  const result=await run(key,'reference',{kind:choice.kind,selector:choice.selector || '',limit:1000});
  if(choice.kind==='overview') {
    const content=['# 当前项目开发参考',`已登记 ${result.paths.length} 份平台资料。`,
      '上游说明作为参考资料，不覆盖本项目目录、文件格式及写入规则。',...result.warnings.map(x=>'- '+x)].join('\n\n');
    return vscode.window.showTextDocument(await vscode.workspace.openTextDocument({language:'markdown',content}),{preview:true});
  }
  let selected;
  if(choice.kind==='api')selected=await vscode.window.showQuickPick(result.items.map(item=>({label:item.signature,description:item.description,path:item.referencePath,lineNumber:item.lineNumber})),{title:choice.label,matchOnDescription:true});
  else if(choice.kind==='schema' || choice.kind==='events') {
    const entries=choice.kind==='schema' ? result.data.kinds : result.data.groups;
    const group=await vscode.window.showQuickPick(Object.entries(entries).map(([id,value])=>({label:value.title || id,description:value.note || value.mountPath,id})),{title:choice.label,matchOnDescription:true});
    if(group)selected=await run(key,'reference',{kind:choice.kind,selector:group.id});
  } else selected=result;
  if(selected?.path)return ui.open(key,selected.path,true,{raw:true,lineNumber:selected.lineNumber});
}

module.exports={PlatformReferences,showPlatformReference,resolveDialectFilter};
