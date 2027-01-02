const path = require('node:path').posix;
const {createHash} = require('node:crypto');
const {uploadPermission} = require('../workspace-source-upload');

function activeReview(ui, key) {
  const {selectionVersion, scopeGeneration} = ui;
  const {root, checkoutPath, workspaceBinding} = ui.workspaces.get(key) || {};
  const binding = JSON.stringify(workspaceBinding);
  return () => {
    const workspace = ui.workspaces.get(key);
    if (!workspace || ui.disposed || ui.selectionVersion !== selectionVersion || ui.scopeGeneration !== scopeGeneration ||
        (ui.selectedWorkspaceKey && ui.selectedWorkspaceKey !== key) || root !== workspace.root ||
        (checkoutPath && workspace.checkoutPath !== checkoutPath) ||
        binding !== JSON.stringify(workspace.workspaceBinding)) {
      throw new Error('项目或工作空间已切换，请返回原项目重新核对');
    }
    return workspace;
  };
}

async function selectPending(ui, key, records, {path:source, paths:selected, currentOnly} = {}) {
  if (source != null && (typeof source !== 'string' || !source)) throw new Error('请重新选择要核对的源码');
  const changes = ui.sourceChanges.get(key);
  let current = source ? new Set([source]) : selected ? new Set(selected) : null;
  if (currentOnly) {
    const state = await ui.status(key);
    current = new Set(state.files.filter(row => row.inScope !== false && row.state === 'MODIFIED' && row.uploadPending)
      .map(row => row.path));
  }
  const items = [];
  for (const operation of records) {
    const paths = operation.paths || [];
    const related = paths.filter(p => current ? current.has(p) : changes?.get(p) === 'MODIFIED');
    if (current && !related.length && paths.length) continue;
    const first = related[0] || paths[0];
    const kind = operation.kind === 'module-upload' ? '模块参数' :
      operation.kind === 'upload' ? '源码上传' : '回执不完整';
    items.push({
      label:first ? path.basename(first) : operation.operationId,
      description:[related.length ? '当前修改' : '', kind, paths.length > 1 ? paths.length + ' 项' : ''].filter(Boolean).join(' · '),
      detail:[first, operation.operationId].filter(Boolean).join(' · '),
      operation, related, targeted: Boolean(current),
    });
  }
  if (!items.length) {
    await ui.vscode.window.showInformationMessage('没有与当前修改匹配的未决上传，请刷新本地修改或查看全部记录');
    return;
  }
  if (items.length === 1) return items[0];
  return ui.vscode.window.showQuickPick(items.sort((a,b) => b.related.length - a.related.length), {
    title:'核对上传结果', placeHolder:'按文件名或操作编号选择，只回读原批次，不会重新上传',
    matchOnDescription:true, matchOnDetail:true,
  });
}

const digest = text => createHash('sha256').update(text).digest('hex');

async function compare(ui, key, target, active, checkClean) {
  const data = await ui.run(key, 'review-upload', target);
  active();
  if (data?.workspaceKey !== key || data.operationId !== target.operationId || data.path !== target.path ||
      data.readonly !== true || typeof data.submitted !== 'string' || typeof data.remote !== 'string' ||
      digest(data.submitted) !== data.submittedHash || digest(data.remote) !== data.remoteHash) {
    throw new Error('平台对比与原项目、操作编号或源码内容不一致，请重新核对');
  }
  const ext = data.sourceType === 'page' ? '.json' : path.extname(target.path) || '.txt';
  const name = path.basename(target.path);
  await ui.diffProvider.show(data.submitted, data.remote, {
    beforeName:'原提交'+ext, afterName:'谷神当前'+ext,
    title:name+' · 原提交 ↔ 谷神当前', editorOptions:{preview:false},
  });
  const window = ui.vscode.window;
  const versions = [data.acceptedVersion && '保存应答 '+data.acceptedVersion,
    data.remoteVersion && '谷神当前 '+data.remoteVersion].filter(Boolean);
  const message = [name, ...versions, data.reason].filter(Boolean).join(' · ');
  if (data.canResolve !== true || data.sourceType !== 'procedure' || !data.remoteVersion ||
      !/^[a-f0-9]{64}$/.test(data.reviewHash) || uploadPermission(active())) {
    await window.showInformationMessage(message);
    return;
  }
  const decide = '已核实未保存';
  if (await window.showWarningMessage(message, decide, '保留待核对') !== decide) return;
  active();
  const evidence = await window.showInputBox({
    title:'核对 '+name+' 未保存的依据', ignoreFocusOut:true,
    prompt:'填写谷神修改历史或请求日志的时间和核对结果。请勿填写口令、凭证或源码，无法确定时按 Esc 取消',
    validateInput:value => {
      const length = Array.from(value.trim()).length;
      return length < 8 || length > 500 ? '请填写 8 至 500 字的核对依据' : undefined;
    },
  });
  if (!evidence?.trim()) return;
  const confirm = '仅记录未保存';
  if (await window.showWarningMessage('确认谷神没有保存这次修改？', {modal:true,
    detail:[target.path, '操作编号 '+target.operationId, evidence.trim(),
      '只记录本地结论，保留原回执和源码。后续上传需重新审阅。'].join('\n')}, confirm) !== confirm) return;
  await checkClean(target.path);
  if (uploadPermission(active())) throw new Error('项目上传设置已变化，请重新核对');
  const result = await ui.run(key, 'resolve-upload', {...target, reviewHash:data.reviewHash, evidence:evidence.trim(), confirm:true});
  if (result?.operationId !== target.operationId || result.workspaceKey !== key || result.path !== target.path ||
      result.stage !== 'CONFIRMED_NOT_SAVED' || result.mutationRetried !== false) {
    throw new Error('本地结案回执不一致，请查看原操作，切勿重发');
  }
  active();
  await ui.updateScm(key);
  ui.onUpdated?.();
  await window.showInformationMessage(name+' 已记录为未保存，可重新审阅上传。本次未发送源码。');
}

async function showNextStep(ui, key, result, selected, active, checkClean) {
  active();
  const window = ui.vscode.window;
  const selectedPaths = selected.related || [];
  const results = result.results || [];
  const rows = results.filter(r => r.path && ['FIRST_SAVE_READY','UNKNOWN',
    'REMOTE_VERIFIED_LOCAL_PENDING','REMOTE_VERIFIED_LOCAL_CONFLICT'].includes(r.stage));
  if (!rows.length) {
    const attempted = new Set(results.map(row => row.path));
    const remaining = (result.paths || selected.operation.paths || []).filter(p => !attempted.has(p));
    if (remaining.length) {
      await window.showInformationMessage('原批次有 '+remaining.length+' 项未执行，可在「本地修改」中单独选择并审阅。本次未重新上传。');
    } else if (result.complete) {
      await window.showInformationMessage('已按原编号核对上传，未重新发送源码。');
    } else {
      await window.showWarningMessage('原批次尚未完成，请在「操作记录」中核对各文件的结果，不要重复上传。');
    }
    return;
  }
  const relevant = rows.filter(r => selectedPaths.includes(r.path));
  if (selectedPaths.length && !relevant.length) {
    const verified = selectedPaths.every(p=>results.some(r=>r.path===p && r.stage==='REMOTE_READBACK_VERIFIED'));
    return window.showInformationMessage(verified
      ? '当前修改已回读。其他文件仍待处理，请从「待回读」中选择对应文件。'
      : '当前文件的结果请查看本次记录。其他文件仍待处理，可从「待回读」中选择。');
  }
  const options = relevant.length ? relevant : rows;
  const item = options.length === 1 ? options[0] : (await window.showQuickPick(options.map(row => ({
    label:path.basename(row.path), detail:row.path, row,
  })), {title:'选择要处理的文件'}))?.row;
  if (!item) return;
  const name = path.basename(item.path);
  const workspace = active();
  if (item.stage === 'FIRST_SAVE_READY') {
    if (item.procedureProtocol === 'native-first') {
      return window.showWarningMessage(firstSaveNotice(item));
    }
    const start = '审阅首次保存';
    const message = name+' 尚无谷神版本，已核对初始正文，可首次保存。本次未上传。';
    if (uploadPermission(workspace)) return window.showInformationMessage(message+' 启用上传后可审阅首次保存。');
    if (selected.targeted || await window.showInformationMessage(message, start) === start) {
      active();
      await ui.upload(key, [item.path]);
    }
    return;
  }
  if (item.stage === 'REMOTE_VERIFIED_LOCAL_CONFLICT') {
    if (await window.showWarningMessage(name+' 谷神已保存，请解决本地冲突，不要重新上传。','查看冲突') === '查看冲突') {
      active();
      await ui.resolveConflict(key, item.path);
    }
    return;
  }
  if (item.stage === 'REMOTE_VERIFIED_LOCAL_PENDING') {
    return window.showWarningMessage(name+' 谷神已保存。本地同步失败，请检查文件占用或目录权限后按原编号再核对。');
  }
  if (selected.operation.kind !== 'upload') {
    return window.showWarningMessage(name+' 请在谷神核对模块参数的签出人、版本及保存内容，保留原编号。');
  }
  const message = item.code === 'API_PAGE_NATIVE_READBACK_MISMATCH'
    ? '页面版本或内容不一致，请比较原提交和当前页面，再核对谷神修改历史。'
    : '未确认保存，请比较原提交和谷神当前正文，核对修改历史。';
  const view = '查看提交差异';
  if (selected.targeted || await window.showWarningMessage(name+' · '+message, view, '保留待核对') === view) {
    active();
    await compare(ui, key, {path:item.path, operationId:selected.operation.operationId}, active, checkClean);
  }
}

function firstSaveNotice(item) {
  const cause = item.saveHttpStatus ? 'HTTP '+item.saveHttpStatus : item.saveFailure || ({
    API_CONNECTION_FAILED:'连接中断或超时', API_RESPONSE_INVALID:'平台应答无效', API_HTTP_ERROR:'平台请求失败',
  })[item.saveError] || '未收到保存确认';
  return path.basename(item.path)+' 首次保存未完成（'+cause+'）。谷神仍是初始模板，本地修改已保留。请勿连续重试。';
}

module.exports = {activeReview, selectPending, showNextStep, firstSaveNotice};
