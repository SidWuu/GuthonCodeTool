const {randomBytes}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {contributes}=require('../package.json');

const commands=new Map(contributes.commands.map(command=>[command.command,command]));
const labels=title=>typeof title==='string'?title:title?.label || '';
function treeHtml(assetRoot) {
  const nonce=randomBytes(18).toString('base64');
  const read=name=>fs.readFileSync(path.join(assetRoot,'src',name),'utf8');
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">${read('view-tree.css')}</style></head><body>
<div id="tree" role="tree" tabindex="0"></div>
<aside id="menu" role="menu" hidden></aside>
<script nonce="${nonce}">${read('view-tree-webview.js')}</script></body></html>`;
}

function contextCommands(viewId, contextValue, vscode, sourceUploadEnabled=false) {
  const applicable=[];
  for (const {when, command, group} of contributes.menus['view/item/context']) {
    const [view, item, config]=when.split(' && ');
    if (view!=='view == '+viewId || !contextValue) continue;
    if (item.startsWith('viewItem == ')) {
      if (item.slice('viewItem == '.length)!==contextValue) continue;
    } else {
      const pattern=/^viewItem =~ \/(.+)\/$/.exec(item);
      if (!pattern || !new RegExp(pattern[1]).test(contextValue)) continue;
    }
    if (config==='gushenCompletion.currentSourceUploadEnabled') {
      if (!sourceUploadEnabled) continue;
    } else if (config) {
      const setting=/^config\.gushenCompletion\.(\w+) == (\w+)$/.exec(config);
      if (!setting || vscode.workspace.getConfiguration('gushenCompletion').get(setting[1])!==setting[2]) continue;
    }
    const info=commands.get(command);
    applicable.push({command, label:info.shortTitle || info.title.replace(/^Guthon Nexus: /,''), group});
  }
  const order=entry=>Number(entry.group.split('@')[1]) || 0;
  applicable.sort((a,b)=>a.group.split('@')[0].localeCompare(b.group.split('@')[0]) || order(a)-order(b));
  return [...new Map(applicable.map(entry=>[entry.command,entry])).values()];
}

function identity(element, item) {
  return JSON.stringify([item.id, element.key, element.workspaceKey, element.svnNode?.path,
    element.svnNode?.id, element.branchKey ?? element.svnNode?.branchKey, element.object?.path ?? element.svnNode?.object?.sourcePath,
    element.sourcePrefix, element.target?.jsonPointer,
    labels(item.label), element.object?.path ? undefined : item.contextValue]);
}

class ViewTree {
  constructor({vscode,id,provider,title,extensionPath}) {
    Object.assign(this,{vscode,id,provider,extensionPath});
    this.baseTitle=title;
    this.label=title;
    this.expanded=new Set();
    this.nodes=new Map();
    // The Webview may still send a click from a tree it has not replaced yet.
    this.renderedNodes=new Map();
    this.version=0;
    this.expansionVersion=0;
    this.disposables=[vscode.window.registerWebviewViewProvider(id,this,{webviewOptions:{retainContextWhenHidden:true}})];
    if(provider.onDidChangeTreeData) this.disposables.push(provider.onDidChangeTreeData(()=>this.refresh()));
  }
  get selection() {
    const current=this.nodes.get(this.selected);
    return current?[current.element]:[];
  }
  get message() {return this.notice;}
  set message(value) {if(this.notice!==value){this.notice=value;this.refresh();}}
  get title() {return this.label;}
  set title(value) {
    this.label=value;
    if(this.view) this.view.description=this.projectDescription;
  }
  get projectDescription() {
    return this.label.startsWith(this.baseTitle+' · ') ? this.label.slice(this.baseTitle.length+3) : undefined;
  }
  setScope(value) {
    if(value===this.scope)return;
    this.scope=value;
    this.version++;
    this.expanded.clear();
    this.selected=undefined;
    this.pendingReveal=undefined;
    this.nodes.clear();
    this.renderedNodes.clear();
  }
  resolveWebviewView(view) {
    this.view=view;
    this.renderedNodes.clear();
    view.description=this.projectDescription;
    this.ready=false;
    view.webview.options={enableScripts:true,localResourceRoots:[]};
    const listener=view.webview.onDidReceiveMessage(message=>{
      if(this.view!==view)return;
      void this.receive(message).catch(error=>this.vscode.window.showErrorMessage(error.message));
    });
    view.onDidDispose(()=>{
      listener.dispose();
      if(this.view===view){this.view=undefined;this.ready=false;this.version++;this.renderedNodes.clear();}
    });
    view.webview.html=treeHtml(this.extensionPath);
  }
  refresh() {
    if(this.refreshQueued)return;
    this.refreshQueued=true;
    queueMicrotask(()=>{
      this.refreshQueued=false;
      void this.render().catch(error=>this.vscode.window.showErrorMessage(error.message));
    });
  }
    entries(elements, parentId, depth) {
        const siblings = new Map();
        return elements.map(element => {
            const item = this.provider.getTreeItem(element);
            const key = identity(element,item);
            const copies = siblings.get(key) || [];
            const id = parentId+'/'+key+':'+copies.length;
            if(copies.length===1)copies[0].ambiguous=true;
            const row = {id,parentId,depth,label:labels(item.label),code:item.guthonCode,
                description:typeof item.description==='string'?item.description:'',
                tooltip:typeof item.tooltip==='string'?item.tooltip:labels(item.label),
                icon:item.iconPath?.id,color:item.iconPath?.color?.id,capable:!!item.collapsibleState,
                open:false,action:!!item.command,status:element.kind==='empty' || element.kind==='loading'};
            const node = {element,item,key,parentId,row,children:[],ambiguous:copies.length>0};
            copies.push(node);
            siblings.set(key,copies);
            return node;
        });
    }
  async render(reveal=[],focus=false) {
    if(!this.ready || !this.view)return false;
    const generation=++this.version,view=this.view;
    const expansionVersion=this.expansionVersion, expanded=new Set(this.expanded);
    const nodes=new Map(), rows=[];
    let revealed;
    const visit=async(parent, depth, route)=>{
      const elements=await this.provider.getChildren(parent?.element);
      if(generation!==this.version || expansionVersion!==this.expansionVersion)return;
      const entries=this.entries(elements,parent?.row.id || '',depth);
      if(parent)parent.children=entries;
      const target=route.length?identity(route[0],this.provider.getTreeItem(route[0])):undefined;
      for(const node of entries) {
        const {row}=node,{id}=row;
        const follows=target===node.key;
        if(follows && route.length>1)expanded.add(id);
        if(follows && route.length===1)revealed=id;
        row.open=row.capable && expanded.has(id);
        nodes.set(id,node);
        rows.push(row);
        if(row.open)await visit(node,depth+1,follows?route.slice(1):[]);
        if(generation!==this.version || expansionVersion!==this.expansionVersion)return;
      }
    };
    let error;
    try {await visit(undefined,0,reveal);}
    catch(reason) {error=reason.message;nodes.clear();rows.length=0;}
    if(generation!==this.version || view!==this.view)return false;
    if(expansionVersion!==this.expansionVersion)return this.render(reveal,focus);
    this.expanded=expanded;
    this.nodes=nodes;
    this.publishedGeneration=generation;
    this.renderedNodes.set(generation,nodes);
    if(revealed)this.selected=revealed;
    if(!nodes.has(this.selected))this.selected=undefined;
    const delivered=await view.webview.postMessage({type:'tree',generation,rows,title:this.title,
      selected:this.selected,reveal:revealed,focus,notice:this.notice,error});
    if(delivered===false)this.renderedNodes.delete(generation);
    return !!revealed;
  }
    async setBranch(node, open) {
        const {id,depth} = node.row;
        if(!node.row.capable || node.row.open===open)return;
        this.expansionVersion++;
        node.row.open=open;
        const generation=this.publishedGeneration, view=this.view;
        const publish=async (loading, rows=[]) => view.webview.postMessage({
            type:'branch',generation,id,open:node.row.open,loading,rows,selected:this.selected,
        });
        if(!open) {
            this.expanded.delete(id);
            node.loading=undefined;
            const removed=[...node.children];
            node.children=[];
            for(const child of removed) {
                this.nodes.delete(child.row.id);
                for(const descendant of child.children)removed.push(descendant);
            }
            if(!this.nodes.has(this.selected))this.selected=id;
            await publish(false);
            return;
        }
        this.expanded.add(id);
        const token=Symbol();
        node.loading=token;
        const current=()=>this.view===view && this.nodes.get(id)===node && node.loading===token;
        await publish(true);
        if(!current())return;
        try {
            const elements=await this.provider.getChildren(node.element);
            if(!current())return;
            node.children=this.entries(elements,id,depth+1);
        } catch(error) {
            if(!current())return;
            await this.setBranch(node,false);
            throw error;
        }
        node.loading=undefined;
        for(const child of node.children)this.nodes.set(child.row.id,child);
        const reopen=node.children.filter(child=>this.expanded.has(child.row.id));
        await publish(false,node.children.map(child=>child.row));
        await Promise.all(reopen.filter(child=>this.nodes.get(child.row.id)===child)
            .map(child=>this.setBranch(child,true)));
    }
  async receive(message) {
    if(message?.type==='ready'){
      this.ready=true;
      const pending=this.pendingReveal;
      this.pendingReveal=undefined;
      await this.render(pending?.route,pending?.focus);
      return;
    }
    const rendered=this.renderedNodes.get(message?.generation);
    if(!rendered)return;
    const {type,id,command}=message;
    if(type==='presented'){
      for(const generation of this.renderedNodes.keys()) {
        if(generation<message.generation)this.renderedNodes.delete(generation);
      }
      return;
    }
    const node=this.nodes.get(id);
    if(message.generation!==this.publishedGeneration){
      const original=rendered.get(id);
      if(!['select','toggle','open'].includes(type) || !original || !node || original.ambiguous || node.ambiguous
        || (type==='open' && original.item.command?.command!==node.item.command?.command))return;
    }
    if(node) {
      this.selected=id;
      if(type==='toggle' && node.item.collapsibleState) {
        await this.setBranch(node,!node.row.open);
      } else if(type==='open' && node.item.command) {
        await this.vscode.commands.executeCommand(node.item.command.command,...(node.item.command.arguments || []));
      } else if(type==='menu'){
        await this.view.webview.postMessage({type:'menu',id,generation:this.publishedGeneration,
          items:contextCommands(this.id,node.item.contextValue,this.vscode,node.item.sourceUploadEnabled)});
      } else if(type==='context' && contextCommands(this.id,node.item.contextValue,this.vscode,node.item.sourceUploadEnabled).some(item=>item.command===command)){
        await this.vscode.commands.executeCommand(command,node.element);
      }
    }
  }
  async reveal(element,{focus=true}={}) {
    const route=[element];
    for(let parent=await this.provider.getParent?.(element);parent;parent=await this.provider.getParent(parent))route.unshift(parent);
    if(!this.ready || !this.view){
      this.pendingReveal={route,focus};
      await this.vscode.commands.executeCommand(this.id+'.focus');
      return;
    }
    this.view.show(!focus);
    if(!await this.render(route,focus))throw new Error('目标节点已不在当前树中，请刷新后重试');
  }
  async setExpanded(value) {
    const node=this.nodes.get(this.selected);
    if(!node)return false;
    if(!value && !node.row.open && node.parentId){
      this.selected=node.parentId;
      await this.setBranch(this.nodes.get(node.parentId),false);
    } else {
      await this.setBranch(node,value);
    }
    return true;
  }
  async collapseAll() {this.expanded.clear();await this.render();}
  dispose() {
    this.version++;
    this.ready=false;
    this.renderedNodes.clear();
    for(const disposable of this.disposables)disposable.dispose();
    this.view=undefined;
  }
}

module.exports={ViewTree,treeHtml,contextCommands};
