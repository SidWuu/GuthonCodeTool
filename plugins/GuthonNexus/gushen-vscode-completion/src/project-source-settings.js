const { parseDiagnosisDatabaseUrl } = require('./database-config');

function parseSourceDatabaseUrl(value) {
  const result = parseDiagnosisDatabaseUrl(value);
  if (!['mysql','postgresql'].includes(result.engine)) throw new Error('请选择 MySQL 或 PostgreSQL 主库');
  const url = new URL(value.trim().replace(/^jdbc:/i, ''));
  if (url.username || url.password || url.hash || url.search) {
    throw new Error('地址只填写主机、端口和数据库名');
  }
  return {type:result.engine,host:result.host.replace(/^\[|\]$/g,''),port:result.port,database:result.database};
}

function formatSourceDatabaseUrl(connection) {
  if (!connection?.host || !connection.database) return '';
  const host=connection.host.includes(':') && !connection.host.startsWith('[')
    ? `[${connection.host}]` : connection.host;
  return `${connection.type}://${host}${connection.port ? ':'+connection.port : ''}/${encodeURIComponent(connection.database)}`;
}

function validateRepositoryUrl(value, allowEmpty) {
  if (!value.trim() && allowEmpty) return;
  try {
    const url=new URL(value.trim());
    if (['http:','https:','svn:','svn+ssh:','file:'].includes(url.protocol)
      && (url.host || url.protocol==='file:') && !url.username && !url.password && !url.search && !url.hash
      && url.pathname.replace(/\/+$/,'')
      && !/\s/.test(value.trim())) return;
  } catch {}
  return '请输入完整 SVN 仓库地址，账号和密码单独填写';
}

async function configureSourceConnection({vscode, workspace, load, save, refreshProjects}) {
  const window=vscode.window, current=await load();
  if(current.workspaceKey!==workspace.workspaceKey || current.sourceMode!==workspace.sourceMode) {
    throw new Error('源码连接设置与当前项目不一致');
  }
  const database=workspace.sourceMode==='database';
  let connection;
  if(database) {
    const address=await window.showInputBox({title:'谷神主数据数据库连接',value:formatSourceDatabaseUrl(current.connection),ignoreFocusOut:true,
      prompt:'输入 MySQL 或 PostgreSQL 地址。此连接用于 DATABASE 源码同步。',
      placeHolder:'mysql://服务器:3306/数据库',
      validateInput:text=>{try {parseSourceDatabaseUrl(text);} catch(error) {return error.message;}}});
    if(address===undefined)return;
    connection=parseSourceDatabaseUrl(address);
    const previous=current.connection;
    if(previous.host && (connection.host!==previous.host || connection.port!==previous.port)) {
      const confirmed=await window.showWarningMessage('请确认新地址仍指向原谷神主库',
        {modal:true,detail:formatSourceDatabaseUrl(previous)+' → '+formatSourceDatabaseUrl(connection)
          +'\n将沿用当前项目的源码和同步基线。请勿连接同名的其他环境。'},'确认是原库');
      if(confirmed!=='确认是原库')return;
    }
  } else {
    const repositoryUrl=await window.showInputBox({title:'SVN 仓库地址',value:current.repositoryUrl,ignoreFocusOut:true,
      prompt:'填写此项目获准签出的仓库 URL',validateInput:text=>validateRepositoryUrl(text,current.scopeConfigured)});
    if(repositoryUrl===undefined)return;
    connection={repositoryUrl:repositoryUrl.trim()};
  }
  const username=await window.showInputBox({title:database?'主数据数据库只读用户名':'SVN 用户名',
    value:database?current.connection.username:current.username,ignoreFocusOut:true,
    validateInput:text=>text.trim()?undefined:'用户名不能为空'});
  if(!username?.trim())return;
  connection.username=username.trim();
  const keepPassword=database && current.passwordConfigured &&
    Object.keys(connection).every(key=>connection[key]===current.connection[key]);
  const password=await window.showInputBox({title:database?'主数据数据库密码':'SVN 密码',password:true,ignoreFocusOut:true,
    prompt:database ? (keepPassword?'留空保留现有凭据':'密码保存到系统凭据库')
      : '密码验证通过后保存到系统凭据库。留空可保留现有凭据。',
    validateInput:text=>database && !keepPassword && !text?'请输入此连接的密码':undefined});
  if(password===undefined || (database && !keepPassword && !password))return;
  if(password || database)connection.password=password;
  const saved=await save({action:'save',sourceMode:current.sourceMode,revision:current.revision,connection});
  await refreshProjects();
  if(!database && password) {
    return window.showInformationMessage('SVN 地址和用户名已保存，登录验证通过');
  }
  const pending=database && (!saved.sourceTablesConfigured || !saved.systemAliases.length);
  return window.showInformationMessage(database
    ? '主数据数据库连接已保存' + (pending ? '。同步前请检查系统范围和源码字段映射。' : '。')
    : 'SVN 地址和用户名已保存。');
}

function svnScopeChoices(options, existing) {
  const choices=[], represented=new Set();
  for(const option of options) {
    const paths=option.paths;
    const selected=paths.filter(path=>existing.has(path));
    for(const path of selected) represented.add(path);
    if(selected.length && selected.length!==paths.length) {
      const extra=paths.filter(path=>!existing.has(path));
      choices.push({...option,paths:selected,picked:true,description:`已选 ${selected.length}/${paths.length} · 保留原目录`,detail:selected.join('、')});
      choices.push({label:`补全 ${option.label}`,paths,description:`新增 ${extra.length} 个目录`,detail:extra.join('、')});
    } else {
      choices.push({...option,picked:existing.has('.') || !!selected.length,detail:paths.join('、')});
    }
  }
  for(const path of existing) {
    if(path!=='.' && !represented.has(path)) choices.push({label:path,paths:[path],picked:true,description:'保留原目录'});
  }
  return choices;
}

async function configureSourceScope({vscode, workspace, request, refreshProjects, update}) {
  const window=vscode.window, current=await request({action:'scope-list'});
  if(current.workspaceKey!==workspace.workspaceKey || current.sourceMode!==workspace.sourceMode
      || !Array.isArray(current.options)) throw new Error('同步范围与当前项目不一致');
  if(!current.options.length) throw new Error('当前连接没有可选的源码同步范围');
  const database=workspace.sourceMode==='database';
  const existing=new Set(database?current.systemAliases:current.scopePaths);
  if(!database && current.scopeConfigured===false)existing.delete('.');
  const grouped=!database && current.options.every(option=>Array.isArray(option.paths));
  const choices=grouped ? svnScopeChoices(current.options,existing)
    : current.options.map(option=>({...option,picked:existing.has(option.id)}));
  const choice=await require('./scope-picker').pickScope(vscode,choices,{
    title:workspace.displayName+' · '+(database?'选择同步子系统':'选择 SVN 同步范围'),
    matchOnDescription:true,matchOnDetail:true,
  }, !!update);
  if(!choice)return;
  const {selected}=choice;
  if(!selected.length)throw new Error('请至少选择一项同步范围');
  if(selected.some(option=>!choices.includes(option))) throw new Error('所选同步范围已失效，请重新选择');
  const whole=grouped && (selected.some(option=>option.id==='.') || (existing.has('.') && selected.length===choices.length));
  const paths=whole ? ['.'] : [...new Set(selected.flatMap(option=>grouped ? option.paths : [option.id]))];
  const added=paths.filter(path=>!existing.has(path));
  const removed=[...existing].filter(path=>!paths.includes(path));
  if(!added.length && !removed.length) return choice.update ? update(current) : {changed:false};
  if(grouped) {
    if(!current.optionsRevision) throw new Error('无法核对 SVN 目录版本，请检查配套后端');
    if(existing.size) {
      const detail=[workspace.displayName, ...added.map(path=>'新增　'+path), ...removed.map(path=>'移出　'+path)].join('\n');
      if(await window.showWarningMessage('确认更改 SVN 同步目录？',{modal:true,detail},'确认范围')!=='确认范围') return;
    }
  }
  if(database && removed.length) {
    const detail=[workspace.displayName,...removed.map(id=>'移出　'+id)].join('\n');
    if(await window.showWarningMessage('确认移出 DATABASE 子系统？',{modal:true,detail},'确认范围')!=='确认范围') return;
  }
  const saved=await request({action:'scope-save',sourceMode:current.sourceMode,revision:current.revision,
    selected:paths,...(grouped?{optionsRevision:current.optionsRevision}:{})});
  if(saved.changed!==false)await refreshProjects();
  if(choice.update)return update(saved);
  if(saved.changed===false)return saved;
  return window.showInformationMessage('同步范围已保存。可点击“更新源码”拉取。');
}

module.exports={configureSourceConnection,configureSourceScope,formatSourceDatabaseUrl,
  parseSourceDatabaseUrl,validateRepositoryUrl};
