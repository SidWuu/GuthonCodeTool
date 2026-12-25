const fs=require('node:fs/promises');
const path=require('node:path');
const {MODULE_STYLES,SOURCE_CATEGORIES,sourceTreeIcon,sourceTreeIdentity,datasourceTreeName,sourceGroupDatasourceId,compareDatasourceIds}=require('./source/tree-styles');
const {filterChildren}=require('./api/tree-filter');
const {showWorkspaceSearch}=require('./workspace-search');

function label(record) {
  const id=record.funId || record.sourceId;
  return record.name || id;
}

function isServiceComponent(record) {
    return record?.sourceType === 'page' && String(record.pageType) === '0';
}

function folderNode(parent, segment, scopeCode, byName) {
    const {sourceType,workspace,navigationGroups,indexedBranch}=parent;
    const depth=parent.groups?.length || 0;
    const groups=[...(parent.groups || []),segment];
    const order=sourceType==='page' && depth>0 ? /^(\d{3,})_(.+)$/.exec(segment) : undefined;
    const byDatasource=depth===0 && ['procedure','table','view','bill-type'].includes(sourceType);
    const scope=byDatasource ? /^(\d{4})_(.+)$/.exec(segment) : undefined;
    const display=scope?.[2] || order?.[2] || segment;
    const code=depth===0 ? (scopeCode || scope?.[1]) : undefined;
    const datasourceOrderId=depth===0 && !byName
        ? sourceGroupDatasourceId(navigationGroups,SOURCE_CATEGORIES[sourceType],code,display) : undefined;
    return {sourceType,workspace,navigationGroups,indexedBranch,id:JSON.stringify([sourceType,groups]),branchKey:segment,kind:'legacy-database-folder',
        label:byDatasource?datasourceTreeName(display):display,groups,code,datasourceOrderId,sortKey:code || segment,
        parent,modified:false,conflict:false};
}

function objectNode(record, parent, change) {
    return {kind:'legacy-database-object',label:label(record),record,parent,workspace:parent.workspace,
        sortKey:record.funId || record.sourceId,modified:!!change,outOfScope:change?.outOfScope,conflict:change?.needsMerge,needsReview:change?.needsReview,
        object:{name:record.name,sourceId:record.sourceId,funId:record.funId,path:record.sourcePath}};
}

function sortChildren(children, byName) {
    return children.sort((a,b)=>Number(b.kind==='legacy-database-folder')-Number(a.kind==='legacy-database-folder')
        || compareDatasourceIds(a.datasourceOrderId,b.datasourceOrderId)
        || Number(isServiceComponent(a.record))-Number(isServiceComponent(b.record))
        || (byName ? a.label.localeCompare(b.label,'zh-CN') : 0)
        || a.sortKey.localeCompare(b.sortKey,'zh-CN',{numeric:true})
        || a.label.localeCompare(b.label,'zh-CN',{numeric:true}));
}

function buildTree(records, category, byName, changes) {
  const directories=new Map();
  category.children=[];
  for(const record of records) {
    let parent=category;
    for(const [depth,segment] of (record.groups || []).entries()) {
      const id=JSON.stringify([category.sourceType,record.groups.slice(0,depth+1)]);
      if(!directories.has(id)) {
        const folder=folderNode(parent,segment,record.scopeCode,byName);
        folder.children=[];
        directories.set(id,folder);
        parent.children.push(folder);
      }
      parent=directories.get(id);
    }
    const node=objectNode(record,parent,changes.get(record.sourcePath));
    if(node.modified) {
        for(let folder=parent;folder && folder!==category;folder=folder.parent) {
            folder.modified=true;
            folder.conflict ||= node.conflict;
        }
    }
    parent.children.push(node);
  }
  for(const node of [category,...directories.values()])sortChildren(node.children,byName);
  return category.children;
}

function createDatabaseSourceTree({vscode,run,sourceTree,getWorkspaces,getSelected,getTool,edit,openCopy,compareSource,resolveConflict,
    readStatus,onStatusChanged}) {
  const catalog=new Map();
  const roots=new Map();
  const branches=new Map();
  const changes=new Map();
  const fragments=new Map();
  const query=(workspace,...args)=>run(workspace,'legacy-source',args);
    const workspaceIdentity=workspace=>[getTool()?.toolHome,workspace.workspaceKey,workspace.root,
        workspace.workspaceBinding?.digest,workspace.index?.generation];
    const byName=()=>vscode.workspace.getConfiguration?.('gushenCompletion')?.get('sourceTreeOrder')==='name';
    function cached(cache,key,read) {
        if(!cache.has(key)) {
            const pending=read();
            cache.set(key,pending);
            pending.catch(()=>{if(cache.get(key)===pending)cache.delete(key);});
        }
        return cache.get(key);
    }
    function status(workspace) {
        const key=JSON.stringify(workspaceIdentity(workspace));
        if(!changes.has(key)) {
            const state={items:[]};
            changes.set(key,state);
            state.pending=(async()=>{
                try {
                    state.items=(readStatus ? await readStatus(workspace) : (await query(workspace,'local-changes')).items) || [];
                } catch(error) {
                    state.diagnostic=`DATABASE 本地改动读取失败：${error.message}`;
                }
                if(changes.get(key)===state && (state.items.length || state.diagnostic))onStatusChanged?.(workspace);
                return state;
            })();
        }
        return changes.get(key);
    }
  function loadChanges(workspace) {
    return status(workspace).pending;
  }
  const identityArgs=record=>record.exportKey ? ['--export-key',record.exportKey]
    : ['--record-id',String(record.recordId),'--source-id='+record.sourceId];
  async function loadFragments(workspace,record) {
    const read=()=>query(workspace,'fragments',...identityArgs(record));
    if(!workspace.databaseCheckout || !workspace.checkoutPath)return read();
    const root=path.resolve(workspace.checkoutPath);
    const file=path.resolve(root,record.sourcePath);
    const relative=path.relative(root,file);
    if(!relative || relative==='..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative))return read();
    const stat=await fs.stat(file,{bigint:true}).catch(()=>undefined);
    if(!stat?.isFile())return read();
    const version=[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
    const key=JSON.stringify([getTool()?.toolHome,workspace.workspaceKey,workspace.root,root,
      workspace.workspaceBinding?.digest,workspace.index?.generation,record.recordId,record.sourceId,record.sourcePath]);
    const previous=fragments.get(key);
    if(previous?.version===version)return previous.result;
    const entry={version,workspaceKey:workspace.workspaceKey,sourcePath:record.sourcePath,result:read()};
    fragments.set(key,entry);
    const forget=()=>{if(fragments.get(key)===entry)fragments.delete(key);};
    entry.result.then(result=>{if(result.diagnostic)forget();},forget);
    return entry.result;
  }
  async function children(workspace,item,{text,scope}={}) {
    if (!workspace.index?.ready) return [{kind:'message',label:'本地索引尚未建立，请先更新源码'}];
    if(!item) {
      const pending=status(workspace);
      const result=await cached(roots,JSON.stringify(workspaceIdentity(workspace)),()=>query(workspace,'catalog'));
      const local=result.branchCatalog ? pending : await pending.pending;
      const populated=new Set(result.categories);
      const modifiedTypes=new Set(local.items.map(entry=>entry.sourceType));
      const conflictTypes=new Set(local.items.filter(entry=>entry.needsMerge).map(entry=>entry.sourceType));
      const categories=Object.keys(MODULE_STYLES).map(key=>Object.keys(SOURCE_CATEGORIES)
        .find(type=>SOURCE_CATEGORIES[type]===key && populated.has(type))).filter(Boolean).map(sourceType=>({sourceType,branchKey:sourceType,kind:'legacy-database-category',workspace,
        label:MODULE_STYLES[SOURCE_CATEGORIES[sourceType]].label,navigationGroups:result.navigationGroups,
        indexedBranch:result.branchCatalog && ['page','procedure'].includes(sourceType),deferredStatus:result.branchCatalog,
        modified:modifiedTypes.has(sourceType),conflict:conflictTypes.has(sourceType)}));
      if(text && !scope) await Promise.all(categories.map(category=>load(workspace,category)));
      return [...filterChildren(categories,text,undefined,scope),...(local.diagnostic ? [{kind:'message',label:local.diagnostic}] : []),...(result.exportIndexReady ? [] : [{
        kind:'message',key:workspace.workspaceKey,label:'重建本地索引以显示表、视图、系统脚本和单据类型',
        command:'gushenCompletion.reindexCalls',
      }])];
    }
    if(item.indexedBranch && !text)return loadBranch(workspace,item);
    if(item.kind==='legacy-database-category') return filterChildren(await load(workspace,item),text,item,scope);
    if(item.children) return filterChildren(item.children,text,item,scope);
    if(item.kind!=='legacy-database-object' || item.record.sourceType!=='page') return [];
    const result=await loadFragments(workspace,item.record);
    const modified=new Set(result.modifiedPointers);
    const raw={...item,kind:'legacy-database-preview',label:'查看原始 JSON',parent:item,modified:false,outOfScope:false,conflict:false,needsReview:false};
    return [raw,...result.fragments.map(fragment=>({...raw,...fragment,kind:'legacy-database-fragment',modified:modified.has(fragment.pointer)})),
      ...(result.diagnostic ? [{kind:'message',label:result.diagnostic}] : [])];
  }
    async function loadBranch(workspace,item) {
        const groups=item.groups || [];
        const key=JSON.stringify([...workspaceIdentity(workspace),item.sourceType,groups]);
        const {folders,records}=await cached(branches,key,async()=>{
            const records=[];
            let folders,after=0;
            do {
                const page=await query(workspace,'catalog','--type',item.sourceType,'--folders',JSON.stringify(groups),
                    '--after',String(after),'--limit','500');
                folders ||= page.folders;
                records.push(...page.items);
                after=page.next;
            } while(after);
            return {folders,records};
        });
        const modified=status(workspace).items.filter(entry=>entry.sourceType===item.sourceType);
        const byPath=new Map(modified.map(entry=>[entry.sourcePath,entry]));
        const sortByName=byName();
        const directories=folders.map(({group,scopeCode})=>{
            const child=folderNode(item,group,scopeCode,sortByName);
            const [system,...path]=child.groups;
            const prefix=[system,item.sourceType,...path].join('/')+'/';
            const changes=modified.filter(entry=>entry.sourcePath.startsWith(prefix));
            child.modified=changes.length>0;
            child.conflict=changes.some(entry=>entry.needsMerge);
            return child;
        });
        return sortChildren([...directories,...records.map(record=>objectNode(record,item,byPath.get(record.sourcePath)))],sortByName);
    }
  async function load(workspace,item) {
    const cacheKey=JSON.stringify([...workspaceIdentity(workspace),item.sourceType]);
    const records=await cached(catalog,cacheKey,async()=>{
        const records=[];
        let after=0;
        do {
          const page=await query(workspace,'catalog','--type',item.sourceType,'--after',String(after),'--limit','500');
          records.push(...page.items);
          after=page.next;
        } while(after);
        return records;
    });
    const local=item.deferredStatus ? status(workspace) : await loadChanges(workspace);
    const modified=new Map(local.items.filter(entry=>entry.sourceType===item.sourceType).map(entry=>[entry.sourcePath,entry]));
    return buildTree(records,item,byName(),modified);
  }
  async function findSource(workspace,record) {
    const category=(await children(workspace)).find(item=>item.sourceType===record.sourceType);
    if(!category)return;
    if(category.indexedBranch) {
        const [system,kind,...parts]=record.sourcePath.split('/');
        if(kind!==record.sourceType)return;
        let parent=category;
        for(const group of [system,...parts.slice(0,-2)]) {
            parent=(await loadBranch(workspace,parent)).find(child=>child.branchKey===group);
            if(!parent)return;
        }
        return (await loadBranch(workspace,parent)).find(child=>child.record?.sourcePath===record.sourcePath
            && child.record.sourceId===record.sourceId);
    }
    const visit=nodes=>{
      for(const node of nodes) {
        if(node.record?.sourcePath===record.sourcePath && node.record.sourceId===record.sourceId)return node;
        if(node.children) {
          const found=visit(node.children);
          if(found)return found;
        }
      }
    };
    return visit(await load(workspace,category));
  }
  function treeItem(item) {
    const {sourceType}=item.record || item;
    const category=SOURCE_CATEGORIES[sourceType] || 'public';
    const branch=['legacy-database-category','legacy-database-folder'].includes(item.kind)
      || item.kind==='legacy-database-object' && sourceType==='page';
    const object=item.kind==='legacy-database-object' ? item.record : undefined;
    const display=object?.sourceType==='procedure' && object.funId ? sourceTreeIdentity(object.funId,item.label,item.label)
      : sourceTreeIdentity(item.label,object?.sourceId || item.code,item.label);
    const node=new vscode.TreeItem(display.label,branch?vscode.TreeItemCollapsibleState.Collapsed:vscode.TreeItemCollapsibleState.None);
    if(display.code)node.guthonCode=display.code;
    node.contextValue='guthonDatabaseContainer';
    const serviceComponent=item.kind==='legacy-database-object' && isServiceComponent(item.record);
    const icon=serviceComponent?'symbol-event'
      : item.kind==='legacy-database-folder'?'folder'
      : item.kind==='legacy-database-preview'?'json'
      : item.kind==='legacy-database-fragment'?({json:'symbol-field',sql:'database'}[item.language] || 'code'):undefined;
    node.iconPath=sourceTreeIcon(vscode,category,icon);
    if(item.modified) {
      // The source Webview renders the icon and description fields.
      const color = item.conflict ? 'gitDecoration.conflictingResourceForeground' : 'gitDecoration.modifiedResourceForeground';
      node.iconPath=new vscode.ThemeIcon(node.iconPath.id,new vscode.ThemeColor(color));
    }
    node.description=[item.outOfScope?'已移出同步范围':item.conflict?'C · 本地和谷神均有改动':item.needsReview?'待核对 · 基线未知':item.modified?'M · 本地修改':'',
      item.inherited?'继承 · 只读':''].filter(Boolean).join(' · ') || undefined;
    const record=item.record;
    node.id=JSON.stringify([item.kind,item.id,item.workspace.workspaceKey,sourceType,record?.sourceId,record?.funId,
      record?.sourcePath,item.pointer,record?.exportKey]);
    if(record) {
      node.contextValue=item.kind==='legacy-database-fragment' && item.inherited
        ? 'guthonDatabaseInheritedFragment' : 'guthonDatabaseSource';
      node.tooltip=[record.sourcePath,item.pointer].filter(Boolean).join('\n');
      if(!branch || item.kind==='legacy-database-object')node.command={command:'gushenCompletion.openLegacyDocument',title:'打开本地源码',arguments:[item]};
      if(item.kind==='legacy-database-object') {
        if (item.outOfScope) node.command = {command:'gushenCompletion.handleExcludedDatabaseSource',
            title:'处理已移出同步范围的源码', arguments:[item]};
        if(sourceType==='page')node.contextValue='guthonDatabasePage';
        if(sourceType==='procedure')node.contextValue='guthonDatabaseProcedure';
        if(['page','procedure'].includes(sourceType) && item.workspace.capabilities?.['workcopy.open'])
          node.contextValue+=item.outOfScope ? '.excluded' : item.conflict || item.needsReview ? '.merge' : '.workcopy';
      }
    }
    return node;
  }
  async function current(item, requireCurrent=true) {
    const workspace=requireCurrent ? await getSelected()
      : (await getWorkspaces()).find(value=>value.workspaceKey===item.workspace?.workspaceKey);
    if(workspace?.sourceMode!=='database' || workspace.workspaceKey!==item.workspace?.workspaceKey || workspace.root!==item.workspace?.root)
      throw new Error('当前项目已切换，请重新选择源码');
    return workspace;
  }
  async function open(item, requireCurrent=true) {
    const workspace=await current(item,requireCurrent);
    const {record,pointer}=item;
    const projection=record.sourceLayer==='workcopy' && (record.exportKey || record.workcopyPath!==record.sourcePath)
        ? record.workcopyPath : undefined;
    if (workspace.capabilities?.['workcopy.open'] && !projection && !record.exportKey && item.kind!=='legacy-database-preview'
        && (record.sourceType==='procedure' || record.sourceType==='page' && (item.kind==='legacy-database-object' || pointer))) {
        return edit(workspace,item);
    }
    const home=getTool()?.toolHome;
    const result=await query(workspace,'read',...identityArgs(record),...(pointer?['--pointer='+pointer]:[]),
        ...(projection?['--workcopy-path='+projection]:[]));
    if (home!==getTool()?.toolHome) throw new Error('本地数据目录已切换，请重新打开源码');
    await current(item,requireCurrent);
    if (result.truncated) vscode.window.showInformationMessage('本地源码预览已截断');
    const params=result.procedureSignature?.parameters;
    const title=params ? `${record.funId}(${params.join(', ')})` : item.label || label(record);
    const extension=({json:'json',sql:'sql',javascript:'js','guthon-gss':'gss',css:'css'})[result.language] || 'txt';
    const filename=(title || '源码').replace(/[\\/:*?"<>|]/g,'_')+'.'+extension;
    const source=record.sourcePath || record.sourceId;
    const previewPath=`database/${projection?'workcopy/':''}${source}/${encodeURIComponent(pointer || '')}/${filename}`;
    return sourceTree.openReadonly(workspace.workspaceKey,previewPath,result.content,item.line);
  }
  async function search(workspace) {
    const chosen=await showWorkspaceSearch({vscode,sourceOnly:true,sourceMode:'database',title:`搜索当前项目 · ${workspace.displayName}`,
      search:async (text,offset,sourceType)=>{
        const args=['search','--keyword='+text];
        if(Number.isInteger(offset) && offset > 0) args.push('--offset', String(offset));
        if(sourceType) args.push('--type',sourceType);
        const result=await query(workspace,...args);
        return {...result,items:result.items.map(record=>({kind:'source',label:label(record),
          description:[record.sourceLayer==='workcopy'?(workspace.databaseCheckout?'本地源码':'Workcopy'):'',record.pointer || record.sourcePath].filter(Boolean).join(' · '),detail:record.excerpt,record}))};
      }});
    if (chosen) {
        const {record}=chosen.item;
        const kind=record.pointer?'legacy-database-fragment':'legacy-database-object';
        return open({workspace,record,kind,pointer:record.pointer,line:record.line});
    }
  }
  async function workcopy(item,diff=false) {
    const workspace=await current(item);
    if(!workspace.capabilities?.['workcopy.open'])throw new Error('当前项目没有 DATABASE Workcopy 能力');
    const record=item.record;
    if (diff) {
        if (item.outOfScope || item.conflict || item.needsReview) return resolveConflict(workspace, record);
        return compareSource(workspace,item,true);
    }
    if (!workspace.databaseCheckout) {
      await run(workspace,'create-workcopy',['--type',record.sourceType,'--source-id='+record.sourceId,
        ...(record.funId?['--fun='+record.funId]:[]),'--json']);
    }
    return openCopy(workspace,item);
  }
  function syncTarget(workspace,item) {
    if(item.workspace?.workspaceKey!==workspace.workspaceKey || item.workspace.root!==workspace.root)
      throw new Error('请重新选择当前项目源码节点');
    if(!['legacy-database-category','legacy-database-folder'].includes(item.kind))
      throw new Error('请在源码分类、目录或过程包上同步');
    return {sourceType:item.sourceType,groups:item.groups || []};
  }
  return {children,treeItem,open,search,workcopy,syncTarget,findSource,loadChanges,
    refreshChanges(workspaceKey,paths) {
      changes.clear();
      if (!paths || paths.size === 0) {
        roots.clear();
        branches.clear();
        catalog.clear();
      } else {
        for (const [key] of branches) {
          if (workspaceKey === undefined || key.startsWith(`${workspaceKey}:`)) branches.delete(key);
        }
      }
      for(const [key,entry] of fragments) {
        if((workspaceKey===undefined || entry.workspaceKey===workspaceKey) && (!paths || paths.has(entry.sourcePath)))fragments.delete(key);
      }
    },
    refresh(){roots.clear();branches.clear();catalog.clear();changes.clear();fragments.clear();}};
}

module.exports={createDatabaseSourceTree};
