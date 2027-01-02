const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {formatSourceDatabaseUrl}=require('../project-source-settings');
const {uploadPermission,UPLOAD_DISABLED}=require('../workspace-source-upload');
const {entryForm,entryResult}=require('./project-entry');

const actions=Object.freeze({pull:'gushenCompletion.pullApiSource',upload:'gushenCompletion.uploadApiSource',
  search:'gushenCompletion.searchCurrentApiWorkspace',changes:'workbench.view.scm',history:'gushenCompletion.showProjectHistory',
  scope:'gushenCompletion.selectApiSystems',index:'gushenCompletion.showProjectIndex',doctor:'gushenCompletion.showProjectChecks'});
function escapeHtml(value) {
  return String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
}
function needsSourceLogin(workspace) {
  return workspace.executionReady===true && workspace.sourceConnection?.ready===false;
}
function diagnosticModel(diagnostic) {
  if (!diagnostic) return undefined;
  const key = diagnostic.workspaceKey || '';
  const model = {kind:'diagnostic',key,project:diagnostic.name || key || '配置异常',
    message:diagnostic.message,directory:diagnostic.directory,code:diagnostic.code};
  if (key && diagnostic.code === 'API_PRIVATE_HOME_REQUIRED') {
    model.pathConflict = {};
    for (const field of ['codeRoot','checkoutPath','apiContextPath']) {
      const location = diagnostic.details?.[field];
      if (typeof location === 'string' && path.isAbsolute(location)) model.pathConflict[field] = location;
    }
  }
  return model;
}
function extractHealthSummary(health) {
  if(!health || typeof health!=='object')return undefined;
  const dialect=health.dialect?.dialect ? String(health.dialect.dialect) : (health.dialect ? '未确认' : undefined);
  const standardsVersion=health.governance?.standardsVersion ? String(health.governance.standardsVersion) : undefined;
  const governanceStatus=health.governance?.installed===false ? '未安装'
    : health.governance?.gitHook?.gitConfigConflict ? 'Git 钩子冲突'
    : Number(health.governance?.conflictCount)>0 ? `冲突 ${health.governance.conflictCount}`
    : health.governance?.status ? String(health.governance.status) : undefined;
  const pendingOps=Number.isInteger(health.pendingOperations?.count) ? health.pendingOperations.count : undefined;
  const lint=health.lint && typeof health.lint==='object' ? {
    status: String(health.lint.status || 'not-executed'),
    executed: health.lint.executed,
    errorCount: Number(health.lint.errorCount) || 0,
    warningCount: Number(health.lint.warningCount) || 0,
  } : undefined;
  if(!dialect && !standardsVersion && !governanceStatus && pendingOps===undefined && !lint)return undefined;
  const items = health.pendingOperations?.items;
  const platformPending = Array.isArray(items) && items.length === pendingOps
    ? items.filter(item=>item?.operationKind==='platform-request').length : 0;
  const governance=health.governance || {};
  const needsRules=governance.installed===false || governance.updateAvailable===true;
  return {dialect,standardsVersion,governanceStatus,pendingOps,platformPending,lint,status:health.status,needsRules};
}
function cardModel(workspace,status={},authentication={authenticated:true,session:status.lastLogin},health=undefined) {
  const sourceMode=workspace.sourceMode || 'api';
  const healthSummary=extractHealthSummary(health || workspace.health || status?.health);
  const reason=uploadPermission(workspace);
  const uploadState=count=>({
    canUpload:!reason && count>0 && (sourceMode!=='api'||!!authentication.authenticated&&!authentication.pending),
    uploadSettings:!!reason && workspace.configuration?.format!=='legacy-yaml',
    uploadHint:reason===UPLOAD_DISABLED ? '源码上传已关闭' : reason || (count==null?'修改待检查':count===0?'无可上传修改':''),
    pendingUploads:status.unverifiedUploadCount || 0,
  });
  if(sourceMode!=='api') {
    const summary=workspace.sourceSummary || {};
    const connection=workspace.sourceConnection;
    const scope=summary.allSystems ? '全部子系统'
      : Number.isInteger(summary.systemCount) ? `${summary.systemCount} 个子系统`
      : summary.wholeRepository ? '整个授权仓库'
      : summary.directoryCount ? `${summary.directoryCount} 个目录` : '同步范围待配置';
    return {key:workspace.workspaceKey,project:workspace.name || workspace.displayName || workspace.workspaceKey,
      sourceMode,root:workspace.root,index:workspace.index,executionReady:workspace.executionReady===true,
      needsLogin:needsSourceLogin(workspace),
      offerScope:needsSourceLogin(workspace) && workspace.configuration?.schemaVersion===3 &&
        (sourceMode==='database' ? workspace.databaseScopeReady===false
          : workspace.checkoutLayout==='manifest-working-copies' && !workspace.scopeManifestReady),
      address:sourceMode==='database' ? formatSourceDatabaseUrl(connection?.connection) : connection?.repositoryUrl,
      user:sourceMode==='database' ? connection?.connection?.username : connection?.username,
      scope,sourceCount:summary.sourceCount ?? null,changed:status.changedCount ?? summary.changedCount ?? null,
      ...(healthSummary ? {health:healthSummary} : {}),
      canPull:sourceMode==='svn'
        ? !!(workspace.capabilities?.['svn.refresh'] || workspace.capabilities?.['svn.initialize'])
          && (workspace.checkoutLayout!=='manifest-working-copies' || workspace.scopeConfigReady!==false || workspace.scopeManifestReady)
        : !!workspace.datasourceReady && workspace.databaseScopeReady!==false,
      canConfigureScope:workspace.configuration?.schemaVersion===3
        && (sourceMode==='database' || workspace.checkoutLayout==='manifest-working-copies'),
      ...uploadState(status.uploadableCount ?? status.changedCount ?? summary.changedCount)};
  }
  const files=(status.files||[]).filter(file=>file.inScope!==false);
  const uploadableCount=status.summaryComplete===false ? null : status.summary ? status.summary.uploadableCount
    : files.filter(file=>file.state==='MODIFIED'&&!file.readonly&&!file.uploadPending).length;
  const pendingChanges=status.summaryComplete===false ? 0 : status.summary?.pendingChangeCount ??
    files.filter(file=>file.state==='MODIFIED'&&!file.readonly&&file.uploadPending).length;
  const conflicts=status.summaryComplete===false ? 0 : status.summary?.conflictCount ??
    files.filter(file=>file.state==='CONFLICT').length;
  const availability=uploadState(uploadableCount);
  if(!reason && uploadableCount===0 && (pendingChanges || conflicts))availability.uploadHint='';
  else if(!reason && uploadableCount===0 && status.summary?.changedCount>0)availability.uploadHint='有修改暂不可上传，请在本地修改中检查文件状态';
  const session=authentication.session||status.lastLogin;
  const scope=status.pendingScope || status.settings;
  const scopeLabel=scope.allSystems?'全部子系统':`${scope.systemIds.length} 个子系统`;
  return {sourceMode,authenticated:authentication.authenticated,pending:authentication.pending===true,key:workspace.workspaceKey,project:workspace.name||workspace.displayName||workspace.workspaceKey,
    version:session?.mainVersion?`${session.mainVersion}@${session.dateVersion}`:'登录后显示',
    address:status.settings.serverUrl||'',user:session?.userName||'',loginId:status.loginId,
    scope:status.pendingScope?`${scopeLabel}（待更新）`:scopeLabel,
    offerScope:!scope.allSystems && !scope.systemIds.length,
    stagedCount:status.stagedCount || 0, staleStagedCount:status.staleStagedCount || 0,
    otherUploadable:status.otherUploadable ?? Math.max(0,(uploadableCount || 0)-(status.stagedCount || 0)),
    uploadableCount,
    sourceCount:status.summary?.sourceCount ?? files.length,changed:status.summaryComplete===false ? null : status.summary?.changedCount ?? files.filter(file=>file.state!=='CLEAN').length,
    ...(healthSummary ? {health:healthSummary} : {}),
    canPull:!!status.settings.serverUrl&&(scope.allSystems||scope.systemIds.length>0),
    ...availability,pendingChanges,conflicts};
}
function projectCardHtml(model,{nonce=crypto.randomBytes(18).toString('base64'),css='',form={}}={}) {
  const e=escapeHtml;
  const row=(label,value)=>`<div class="metadata-row"><dt>${label}</dt><dd title="${e(value)}">${e(value)}</dd></div>`;
  const tool=(action,label,icon,enabled=true)=>`<button data-action="${action}"${enabled?'':' disabled'}><svg aria-hidden="true" focusable="false" viewBox="0 0 16 16">${icon}</svg><span>${label}</span></button>`;
  let content='<div class="empty">请从项目总览选择当前窗口的工作区；尚未添加时可先添加工作区。</div>';
  if(model?.kind==='initialize' || model?.kind==='create') {
    content=entryForm(model,e);
  } else if(model?.kind==='setup') {
    content=`<section class="project-card diagnostic-card" aria-label="设置谷神工作区"><h2>${e(model.title)}</h2><p>${e(model.message)}</p>${model.workspaceRoot ? `<p title="${e(model.workspaceRoot)}"><strong>开发目录</strong><br>${e(model.workspaceRoot)}</p>` : ''}${model.directory ? `<p title="${e(model.directory)}">${model.workspaceRoot ? '数据目录<br>' : ''}${e(model.directory)}</p>` : ''}</section><div class="primary-actions${model.action ? '' : ' single-action'}">${model.action ? `<button data-action="setupCurrent">${e(model.action)}</button>` : ''}<button ${model.action?'class="secondary" ':''}data-action="setupBrowse">${model.action?'连接已有数据目录':'选择数据目录'}</button></div>`;
  } else if(model?.kind==='diagnostic') {
    const conflict = model.pathConflict;
    const location = (label,value) => value ? `<p title="${e(value)}"><strong>${label}</strong><br>${e(value)}</p>` : '';
    const paths = conflict ? location('工具代码根',conflict.codeRoot) + location('源码目录',conflict.checkoutPath)
      + location('API 配置和基线目录',conflict.apiContextPath) : '';
    const buttons = conflict
      ? '<button data-action="reconnect">切换本地数据目录</button>' + (conflict.checkoutPath || conflict.apiContextPath
        ? '<button class="secondary" data-action="openConflict">打开冲突目录</button>'
        : '<button class="secondary" data-action="configuration">检查配置文件</button>')
      : '<button data-action="configuration">检查配置文件</button><button class="secondary" data-action="refresh">刷新项目</button>';
    content=`<section class="project-card diagnostic-card" aria-label="项目诊断"><h2>${e(model.project)}</h2><p>${e(model.message)}</p>${location('数据目录',model.directory)}${paths}${conflict ? '<p>请连接仓库外保存原项目的已有数据目录。文件仍在仓库内时，先复制原数据再连接。</p>' : ''}<p class="diagnostic-code">${e(model.code)}</p></section><div class="primary-actions">${buttons}</div>`;
  } else if(model && !model.needsLogin && (model.sourceMode!=='api' || model.authenticated || model.pending)) {
    const mode=model.sourceMode.toUpperCase(),legacy=mode!=='API';
    const ready=!legacy || model.executionReady;
    const details=legacy ? (model.address ? row('地址',model.address) : '')+(model.user ? row('用户',model.user) : '')+row('目录',model.root)
      : row('版本',model.version)+row('地址',model.address)+row('用户',model.user);
    const sourceLabel=model.sourceCount==null ? (model.index?.ready?'源码待检查':'索引待建立') : model.sourceCount+' 源码';
    const oneFile=!legacy && model.uploadableCount===1 && !model.stagedCount;
    const uploadLabel=mode==='SVN'?'提交 SVN':mode==='DATABASE'?'上传源码':oneFile?'审阅上传':model.canUpload?'选择上传范围':'上传代码';
    const pullHint=model.pending?'正在核验登录状态':model.canPull?'拉取当前范围源码':'请检查项目连接和同步范围';
    let healthStrip='';
    if(model.health) {
      const parts=[];
      if(model.health.dialect)parts.push(`<span title="当前项目谷神方言">方言 ${e(model.health.dialect)}</span>`);
      const issue=model.health.governanceStatus;
      if(issue?.includes('冲突') || issue==='conflict')parts.push(`<span class="health-error">${e(issue==='conflict'?'规则冲突':issue)}</span>`);
      else if(model.health.standardsVersion || issue)parts.push(`<span title="团队规范与治理状态">规范 ${e(model.health.standardsVersion || issue)}</span>`);
      if(model.health.platformPending)parts.push(`<span class="has-changes">平台请求待核验 ${e(model.health.platformPending)}</span>`);
      else if(Number(model.health.pendingOps)>0 && model.health.pendingOps!==model.pendingUploads)
        parts.push(`<span class="has-changes" title="项目中全部待处理操作，含未决上传">待核验 ${e(model.health.pendingOps)}</span>`);
      if(model.health.lint) {
        const l=model.health.lint;
        const lintText=l.status==='env-error'?'检查异常'
          : (l.status==='not-executed' || l.executed===false)?'未检查'
          : (l.status==='error' || l.errorCount>0)?`错误 ${l.errorCount}`
          : (l.status==='warning' || l.warningCount>0)?`警告 ${l.warningCount}`
          : l.status==='clean'?'检查通过':'未检查';
        const cls=(l.status==='error' || l.status==='env-error' || l.errorCount>0)?' class="health-error"':(l.status==='warning' || l.warningCount>0)?' class="has-changes"':'';
        parts.push(`<span${cls} title="最近一次规范检查状态">${e(lintText)}</span>`);
      }
      if(parts.length)healthStrip=`<button class="health-summary" data-action="health" title="查看项目健康与规范状态">${parts.join('')}</button>`;
    }
    const verifyButton=`<button class="secondary" data-action="verifyCurrent" ${model.pending?'disabled':''} title="先查上次保存结果，上传前仍会打开差异">核对当前修改</button>`;
    const verifyFirst=!legacy && model.pendingChanges>0 && !model.canUpload;
    const recovery=model.pendingUploads && !(verifyFirst && model.pendingUploads===1 && model.pendingChanges===1) ? `<section class="pending-review${model.pendingChanges?' impacted':''}" aria-label="上传结果">
      ${model.pendingChanges ? `<strong>${e(model.pendingChanges)} 项修改需核对</strong>` : ''}
      ${model.pendingChanges && !verifyFirst ? verifyButton : ''}
      <button class="text-action" data-action="verify" title="查看全部待核对的上传记录">待回读 ${e(model.pendingUploads)} 批 ›</button>
      </section>` : '';
    const nextAction=verifyFirst ? verifyButton : !legacy && model.conflicts && !model.canUpload
      ? '<button class="secondary" data-action="changes">处理冲突</button>'
      : `<button class="secondary" data-action="upload" ${ready&&model.canUpload&&!model.pending?'':'disabled'}>${uploadLabel}</button>`;
    let teamHelp='';
    if(model.health?.governanceStatus==='Git 钩子冲突') {
      teamHelp='<div class="provider-notice">提交检查路径冲突，请保留已有钩子。<button class="text-action" data-action="teamReport">查看冲突和处理方法 ›</button></div>';
    } else if(model.health?.needsRules) {
      teamHelp='<button class="text-action" data-action="syncRules">同步团队规则 ›</button>';
    }
    content=`<details class="project-identity"><summary title="展开或收起连接信息"><strong title="${e(model.project)}">${e(model.project)}</strong><span>${mode}</span></summary><dl>${details}</dl></details>
<div class="source-summary" aria-label="当前拉取范围"><span>${e(model.scope)}</span><span>${e(sourceLabel)}</span><span title="最近一次源码状态检查结果" class="${model.changed?'has-changes':''}">${model.changed==null?'修改待检查':e(model.changed)+' 修改'}</span></div>
${recovery}
${model.conflicts?`<div class="provider-notice">${e(model.conflicts)} 项冲突，请从本地修改中打开并处理。</div>`:''}
<div class="primary-actions"><button data-action="pull" ${ready&&model.canPull&&!model.pending?'':'disabled'} title="${pullHint}">更新源码</button>${nextAction}</div>
${!legacy && model.canUpload && !model.stagedCount && !oneFile ? `<div class="source-summary">全部可上传项（${e(model.uploadableCount)}）· 可按文件选择</div>` : ''}
${!legacy && model.canUpload && model.stagedCount ? `<div class="primary-actions single-action"><button data-action="uploadStaged" ${model.staleStagedCount?'disabled':''}>仅上传已暂存 ${model.stagedCount} 项</button></div><div class="source-summary">${model.staleStagedCount?`已暂存中 ${model.staleStagedCount} 项需重新核对`:'选择上传范围时默认全选'}，其他可上传 ${model.otherUploadable} 项</div>` : ''}
${model.uploadHint && model.uploadHint!=='修改待检查' ? `<div class="provider-notice">${e(model.uploadHint)}${model.uploadSettings?' <button class="secondary" data-action="uploadSettings">上传设置</button>':''}</div>` : ''}
<nav class="project-tools" aria-label="项目常用操作">
${tool('search','搜索源码','<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.5 3.5"/>',ready)}
${tool('changes','本地修改','<path d="M9.5 1.5h-6v13h9v-10zM9.5 1.5v4h3M5.5 8h5m-5 3h5"/>',ready)}
${tool('history','操作记录','<path d="M2 3.5v4h4M2.2 7A6 6 0 1 1 3.5 12M8 4.5V8l2.5 1.5"/>',ready)}
${tool('scope','同步范围','<path d="m1.5 3 1 1 2-2m-3 6 1 1 2-2m-3 6 1 1 2-2M7 3h7M7 8h7m-7 5h7"/>',!legacy || (ready && model.canConfigureScope))}
${tool('index','索引管理','<ellipse cx="8" cy="3.5" rx="5" ry="2"/><path d="M3 3.5v9c0 1.1 2.2 2 5 2s5-.9 5-2v-9M3 8c0 1.1 2.2 2 5 2s5-.9 5-2"/>',ready)}
${tool('doctor','环境检查','<path d="M1 8h3l2-5 4 10 2-5h3"/>')}
</nav>${teamHelp}${healthStrip}${ready?'':`<p class="provider-notice">此版本尚未接入 ${e(mode)} 源码操作</p>`}`;
  } else if(model) {
    const api=model.sourceMode==='api';
    const addressLabel=api?'谷神开发平台地址':model.sourceMode==='database'?'数据库连接地址':'SVN 仓库地址';
    const addressHint=model.sourceMode==='database'?'mysql://服务器:3306/数据库名':addressLabel;
    const userLabel=api?'账号':'用户名';
    const captcha=api&&typeof form.captcha==='string'&&/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(form.captcha)?form.captcha:'';
    content=`<section class="project-card login-card"><h2>登录到项目 [${e(model.project)}]</h2><form id="login-form">
<label class="field-label" for="server-url">${addressLabel}</label><input id="server-url" name="serverUrl" type="url" placeholder="${addressHint}" value="${e(form.serverUrl??model.address)}" autocomplete="url" required>
<label class="field-label" for="account">${userLabel}</label><input id="account" name="userId" placeholder="${userLabel}" value="${e(form.userId??(api?model.loginId:model.user)??'')}" autocomplete="username" required>
<div class="password-row"><label class="field-label" for="password">密码</label><input id="password" name="password" type="password" placeholder="密码" autocomplete="current-password" required>${api?`<label class="remember"><input id="remember" type="checkbox" ${form.remember?'checked':''}>保存密码</label>`:''}</div>
${captcha?`<div class="captcha-row"><input id="captcha" placeholder="验证码" aria-label="验证码" required><img alt="登录验证码" src="${e(captcha)}"></div>`:''}
<button class="login-submit" type="submit" value="${model.offerScope?'scope':'login'}"${api?'':' title="验证连接并将密码保存到系统凭据库"'}>${model.offerScope?'登录并选择范围':'登录'}</button>
${model.offerScope?'<button class="login-submit secondary" type="submit" value="login">仅登录</button>':''}</form></section>`;
  }
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; img-src data:; script-src 'nonce-${nonce}'"><style nonce="${nonce}">${css}</style></head><body>${content}
<div id="status" class="status" role="status" aria-live="polite">${e(form.error||(model?.pending?'正在核验登录状态…':''))}</div><script nonce="${nonce}">
const vscode=acquireVsCodeApi(),workspaceKey=${JSON.stringify(model?.key||'').replace(/</g,'\\u003c')};
for(const button of document.querySelectorAll('[data-action]'))button.addEventListener('click',()=>vscode.postMessage({action:button.dataset.action,workspaceKey}));
const entry=document.getElementById('project-entry');
if(entry) {
 const send=values=>vscode.postMessage({action:'entry',id:entry.dataset.form,...values});
 const local=entry.elements.local;
 if(local)local.addEventListener('change',()=>{
   entry.elements.source.disabled=local.checked;
   document.getElementById('team-note').textContent=local.checked?'本次只建立本地配置，不同步团队规范。':'将同步团队规范、Linter 和 Git 提交检查。';
 });
 document.getElementById('entry-cancel').addEventListener('click',()=>send({intent:'cancel'}));
 entry.addEventListener('submit',event=>{
   event.preventDefault();
   send({...Object.fromEntries(new FormData(entry)),local:!!local?.checked,intent:event.submitter?.value || 'save'});
 });
 entry.querySelector('input:not([readonly])')?.focus();
}
document.getElementById('login-form')?.addEventListener('submit',event=>{
 event.preventDefault();const form=event.currentTarget;
 vscode.postMessage({action:'submitLogin',workspaceKey,chooseScope:event.submitter?.value==='scope',serverUrl:document.getElementById('server-url').value,userId:document.getElementById('account').value,password:document.getElementById('password').value,remember:document.getElementById('remember')?.checked===true,randCode:document.getElementById('captcha')?.value||''});
 document.getElementById('password').value='';
 for(const input of form.querySelectorAll('input,button'))input.disabled=true;
 document.getElementById('status').textContent='正在登录…';
});
window.addEventListener('message',event=>{if(event.data?.type==='status')document.getElementById('status').textContent=event.data.message||'';});
</script></body></html>`;
}
class ProjectCardProvider {
  constructor({vscode,context,api,getWorkspaces,getDiagnostic=()=>undefined,getSetup=()=>undefined,onSummary,onLegacyAction,onLegacyLogin}) {
    Object.assign(this,{vscode,context,api,getWorkspaces,getDiagnostic,getSetup,onSummary,onLegacyAction,onLegacyLogin});this.generation=0;this.disposables=[];this.form={};this.authentication=new Map();
    this.legacyStatus=new Map();
    this.healthByWorkspace=new Map();
    this.css=fs.readFileSync(path.join(context.extensionPath,'src/api/project-card.css'),'utf8');
  }
  resolveWebviewView(view) {
    this.view=view;this.lastSignature=undefined;view.webview.options={enableScripts:true};
    this.disposables.push(view.webview.onDidReceiveMessage(async message=>{
      if(this.view!==view)return;
      if(this.entry) {
        if(message?.action!=='entry' || message.id!==this.entry.model.id)return;
        try {
          const result=message.intent==='cancel' ? undefined : entryResult(this.entry.model,message);
          this.finishEntry(result);
        } catch(error) {
          await view.webview.postMessage({type:'status',message:error.message});
        }
        return;
      }
      if(this.setup) {
        const action=message?.action;
        if(action==='setupBrowse' || action==='setupCurrent' && this.setup.directory) {
          await this.vscode.commands.executeCommand('gushenCompletion.setupTool',action==='setupCurrent'?'current':'browse');
        }
        return;
      }
      if(this.diagnostic) {
        const {key,pathConflict}=this.diagnostic;
        if(message?.workspaceKey!==key)return;
        if(pathConflict && message.action==='reconnect') {
          return this.vscode.commands.executeCommand('gushenCompletion.setupTool','reconnect',key);
        }
        if(pathConflict && message.action==='openConflict') {
          const directory=pathConflict.checkoutPath || pathConflict.apiContextPath;
          if(directory)return this.vscode.commands.executeCommand('gushenCompletion.openWorkspace',directory);
          return;
        }
        const commands={configuration:'gushenCompletion.openProjectConfiguration',refresh:'gushenCompletion.refreshProjects'};
        if(Object.hasOwn(commands,message.action))await this.vscode.commands.executeCommand(commands[message.action],key);
        return;
      }
      if(!this.currentKey||message?.workspaceKey!==this.currentKey)return;
      const key=this.currentKey;
      const workspace=this.currentWorkspace, legacy=workspace?.sourceMode && workspace.sourceMode!=='api';
      if((message.action==='upload' || message.action==='uploadStaged') && !this.uploadAvailable)return;
      if(!legacy && message.action==='uploadStaged')return this.vscode.commands.executeCommand('gushenCompletion.uploadStagedApiSources',{workspaceKey:key,stagedOnly:true});
      if(message.action==='uploadSettings')return this.vscode.commands.executeCommand('gushenCompletion.configureSourceUpload',key);
      if(message.action==='verify' && !legacy)return this.vscode.commands.executeCommand('gushenCompletion.verifyApiUpload',key);
      if(message.action==='verifyCurrent' && !legacy)return this.vscode.commands.executeCommand('gushenCompletion.verifyApiUpload',{workspaceKey:key,currentOnly:true});
      if(message.action==='health')return this.vscode.commands.executeCommand('gushenCompletion.showProjectHealth',key);
      if(message.action==='teamReport')return this.vscode.commands.executeCommand('gushenCompletion.showProjectHealth',key,{report:true});
      if(message.action==='syncRules' && this.offerRuleSync)
        return this.vscode.commands.executeCommand('gushenCompletion.syncTeamRules');
      if(message?.action==='submitLogin') {
        if(this.loginPending===key || (legacy && (!this.onLegacyLogin || !needsSourceLogin(workspace))))return;
        const chooseScope=message.chooseScope===true && this.offerScope;
        const generation=this.windowGeneration;
        const sameProject=()=>this.currentKey===key && this.currentWorkspace?.root===workspace?.root
          && this.currentWorkspace?.sourceMode===workspace?.sourceMode && generation===this.windowGeneration;
        let signedIn=false;
        this.loginPending=key;this.generation++;this.form={serverUrl:message.serverUrl,userId:message.userId,remember:message.remember};
        try {
          if(legacy) await this.onLegacyLogin(workspace,{serverUrl:message.serverUrl,userId:message.userId,password:message.password});
          else {
            await this.api.run(key,'configure',{serverUrl:message.serverUrl});
            if(!sameProject())return;
            const result=await this.api.run(key,'login',{userId:message.userId,password:message.password,randCode:message.randCode,remember:message.remember});
            if(!sameProject())return;
            this.authentication.set(key,{authenticated:true,session:result.session});
            void this.api.refreshWorkspace?.(key).catch(error=>this.vscode.window.showErrorMessage?.(`源码状态刷新失败：${error.message}`));
          }
          if(sameProject()){this.form={};signedIn=true;}
        } catch(error) {
          if(sameProject()) {
            this.form.error=error.message;
            if(!legacy && /验证码|captcha|randCode/i.test(error.message)) {
              try {const captcha=(await this.api.run(key,'captcha')).dataURL;if(sameProject())this.form.captcha=captcha;} catch(captchaError) {if(sameProject())this.form.error=captchaError.message;}
            }
          }
        } finally {message.password='';if(this.loginPending===key)this.loginPending=undefined;this.lastSignature=undefined;await this.refresh();}
        if(signedIn && chooseScope && sameProject()) {
          if(legacy && !needsSourceLogin(this.currentWorkspace))return this.onLegacyAction?.(this.currentWorkspace,'scope');
          if(!legacy && this.authentication.get(key)?.authenticated)return this.vscode.commands.executeCommand(actions.scope,key);
        }
        return;
      }
      if(legacy && message.action!=='index') {
        if(needsSourceLogin(workspace)) return;
        if(workspace.executionReady===true && this.onLegacyAction && Object.hasOwn(actions,message.action)) {
          return this.onLegacyAction(workspace,message.action);
        }
        const command=message.action==='doctor'?'gushenCompletion.runDoctor':undefined;
        if(command)await this.vscode.commands.executeCommand(command,key);
        return;
      }
      if(!Object.hasOwn(actions,message?.action))return;
      const command=actions[message.action];
      try {await this.vscode.commands.executeCommand(command,...(command.startsWith('gushenCompletion.')?[key]:[]));await this.refresh();}
      catch(error) {if(this.currentKey===key)await view.webview.postMessage({type:'status',message:error.message});}
    }));
    if(view.onDidChangeVisibility)this.disposables.push(view.onDidChangeVisibility(()=>{if(view.visible)void this.refresh();}));
    if(view.onDidDispose)this.disposables.push(view.onDidDispose(()=>{if(this.view===view){this.view=null;this.finishEntry();}}));
    void this.refresh();
  }
  async focus() {
    if(!this.view)await this.vscode.commands.executeCommand('gushenCompletion.projectDetails.focus');
    if(!this.view)throw new Error('当前窗口没有打开 Nexus 项目卡，请展开“当前项目”后重试');
    this.view.show?.(false);
  }
  async askEntry(fields) {
    await this.focus();
    if(this.entry || this.loginPending)throw new Error('请先完成当前项目卡上的操作');
    const model={...fields,id:crypto.randomUUID()};
    const html=projectCardHtml(model,{css:this.css});
    this.generation++;
    this.lastSignature=undefined;
    return new Promise(resolve=>{
      this.entry={model,resolve};
      this.view.webview.html=html;
    }).finally(()=>{
      if(this.entry?.model===model)this.entry=undefined;
      if(this.view && !this.entry)void this.refresh();
    });
  }
  finishEntry(result) {
    const entry=this.entry;
    this.entry=undefined;
    entry?.resolve(result);
  }
  async refresh() {
    if(!this.view || this.entry)return;
    const generation=++this.generation;
    let workspace,state;
    try {
      this.setup=this.getSetup();
      if(this.setup) {this.currentKey=undefined;this.currentWorkspace=undefined;this.diagnostic=undefined;this.form={};this.render();return;}
      const diagnostic=await this.getDiagnostic();
      if(generation!==this.generation || !this.view)return;
      this.diagnostic=diagnosticModel(diagnostic);
      if(this.diagnostic) {this.currentKey=undefined;this.currentWorkspace=undefined;this.form={};this.render();return;}
      const workspaces=await this.getWorkspaces();
      if(generation!==this.generation)return;
      workspace=workspaces.length===1?workspaces[0]:undefined;
      if(workspace?.workspaceKey!==this.currentKey){this.form={};this.lastSignature=undefined;}
      this.currentKey=workspace?.workspaceKey;
      this.currentWorkspace=workspace;
      if(workspace?.sourceMode && workspace.sourceMode!=='api') {this.render(workspace,{});return;}
      // Health and staging events can arrive before the new API summary.
      this.lastRenderState=undefined;
      this.lastRenderAuth=undefined;
      state=workspace?await (this.api.readProjectSummary ? this.api.readProjectSummary(workspace.workspaceKey) : this.api.run(workspace.workspaceKey,'status')):undefined;
      if(generation!==this.generation||!this.view)return;
      this.currentKey=workspace?.workspaceKey;
      if(workspace)this.onSummary?.(workspace.workspaceKey,state);
      this.render(workspace,state,workspace ? this.authentication.get(workspace.workspaceKey)||{authenticated:false,pending:true} : undefined);
      if(this.api.sourceUpdateInProgress?.())return;
      let authentication=workspace?await this.api.run(workspace.workspaceKey,'session'):undefined;
      if(generation!==this.generation||!this.view)return;
      const cached=workspace&&this.authentication.get(workspace.workspaceKey);
      if(authentication?.error && cached?.authenticated && ['API_CONNECTION_FAILED','API_HTTP_ERROR','API_TLS_CERTIFICATE_ERROR'].includes(authentication.error.code)) {
        this.form={...this.form,error:authentication.error.message};authentication={...cached,pending:true,error:authentication.error};
      }
      if(workspace)this.authentication.set(workspace.workspaceKey,authentication);
      if(authentication?.authenticated&&!authentication.pending)this.form={};
      else if(authentication?.error)this.form={...this.form,error:authentication.error.message};
      if(workspace && !authentication?.authenticated && state.settings.serverUrl && !this.form.captcha &&
          (authentication?.captchaRequired===true || authentication?.error?.code==='API_CAPTCHA_REQUIRED')) {
        const captcha=await this.api.run(workspace.workspaceKey,'captcha');
        if(generation!==this.generation || !this.view)return;
        this.form={...this.form,captcha:captcha.dataURL};
      }
      this.render(workspace,state,authentication);
    } catch(error) {
      if(generation!==this.generation||!this.view)return;
      if(workspace && !state) {
        this.diagnostic=diagnosticModel({workspaceKey:workspace.workspaceKey,name:workspace.name || workspace.displayName,
          code:error.code || 'PROJECT_STATE_UNAVAILABLE',message:error.message,details:error.details});
        this.form={};
        this.onSummary?.(workspace.workspaceKey,{summaryComplete:false});
        this.render();
        return;
      }
      this.form={...this.form,error:error.message};
      this.currentKey=state?workspace?.workspaceKey:undefined;
      const cached=workspace&&this.authentication.get(workspace.workspaceKey);
      const pending=cached?.authenticated && ['API_SOURCE_UPDATE_RUNNING','TOOLHOST_QUEUE_TIMEOUT','API_CONNECTION_FAILED','TOOLHOST_TIMEOUT'].includes(error.code);
      this.render(state?workspace:undefined,state,pending?{...cached,pending:true}:{authenticated:false});
    }
  }
  updateLegacyStatus(workspace,status) {
    if(!workspace || !Array.isArray(status?.changes))return;
    const binding=workspace.workspaceBinding?.digest || workspace.root;
    const uploadableCount=status.changes.reduce((n,item)=>n+Number(!item.outOfScope && !item.readonly),0);
    this.legacyStatus.set(workspace.workspaceKey,{binding,changedCount:status.changes.length,uploadableCount});
    if(this.view && this.currentWorkspace?.workspaceKey===workspace.workspaceKey && this.currentWorkspace.sourceMode===workspace.sourceMode) {
      this.render(this.currentWorkspace);
    }
  }
  updateHealth(workspaceKey,health) {
    if(!workspaceKey)return;
    if(!health || typeof health!=='object')this.healthByWorkspace.delete(workspaceKey);
    else this.healthByWorkspace.set(workspaceKey,health);
    if(this.view && this.currentWorkspace?.workspaceKey===workspaceKey) {
      if((this.currentWorkspace.sourceMode || 'api')==='api' && !this.lastRenderState)return;
      this.render(this.currentWorkspace,this.lastRenderState,this.lastRenderAuth);
    }
  }
  render(workspace,state,authentication) {
    if(this.entry)return;
    this.lastRenderState=state;
    this.lastRenderAuth=authentication;
    if(workspace?.sourceMode==='svn' || workspace?.sourceMode==='database') {
      const current=this.legacyStatus.get(workspace.workspaceKey);
      if(current && current.binding===(workspace.workspaceBinding?.digest || workspace.root)) state=current;
    }
    if(workspace && (!workspace.sourceMode || workspace.sourceMode==='api') && state?.checkoutPath) {
      state={...state,...this.api.sourceTree?.stagingSummary?.(workspace.workspaceKey,state.checkoutPath)};
    }
    const health=workspace ? this.healthByWorkspace.get(workspace.workspaceKey) : undefined;
    const model=this.setup?{kind:'setup',...this.setup}:this.diagnostic || (workspace?cardModel(workspace,state,authentication,health):undefined);
    this.uploadAvailable=model?.canUpload===true;
    this.offerRuleSync=model?.health?.needsRules===true;
    this.offerScope=model?.offerScope===true;
    const signature=JSON.stringify({model:model?.kind==='diagnostic'||model?.sourceMode!=='api'||model?.authenticated||model?.pending?model:model?{authenticated:false,key:model.key,project:model.project,address:model.address,loginId:model.loginId}:null,form:this.form});
    if(signature===this.lastSignature)return;
    this.lastSignature=signature;
    this.view.webview.html=projectCardHtml(model,{css:this.css,form:this.form});
  }
  invalidate(){this.finishEntry();this.windowGeneration=(this.windowGeneration||0)+1;this.generation++;this.currentKey=undefined;this.currentWorkspace=undefined;this.diagnostic=undefined;this.setup=undefined;this.form={};this.lastSignature=undefined;this.lastRenderState=undefined;this.lastRenderAuth=undefined;}
  clearSelection(){this.invalidate();if(this.view)this.render();}
  dispose(){this.finishEntry();this.generation++;for(const disposable of this.disposables)disposable.dispose();this.disposables=[];this.view=null;this.form={};this.authentication.clear();this.legacyStatus.clear();this.healthByWorkspace.clear();}
}
function registerProjectCard(options) {
  const provider=new ProjectCardProvider(options);
  const registration=options.vscode.window.registerWebviewViewProvider('gushenCompletion.projectDetails',provider);
  return {refresh:()=>provider.refresh(),invalidate:()=>provider.invalidate(),clearSelection:()=>provider.clearSelection(),
    askEntry:fields=>provider.askEntry(fields),focus:()=>provider.focus(),
    stagingChanged:key=>{
      if(provider.view && provider.currentKey===key && provider.lastRenderState) {
        provider.render(provider.currentWorkspace,provider.lastRenderState,provider.lastRenderAuth);
      }
    },
    updateLegacyStatus:(workspace,status)=>provider.updateLegacyStatus(workspace,status),
    updateHealth:(workspaceKey,health)=>provider.updateHealth(workspaceKey,health),
    dispose:()=>{provider.dispose();registration.dispose();}};
}
module.exports={registerProjectCard,ProjectCardProvider,cardModel,projectCardHtml,escapeHtml};
