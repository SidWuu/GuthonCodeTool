const {ENVIRONMENTS, environmentName, newTarget, sameDatabase, targetItem, promptDatabaseConnection} = require('./database-connection');
const {runtimeKey} = require('./tool-process-client');
const {ToolJsonClient} = require('./tool-json-client');
const {workspaceKeyFrom} = require('./api/project-actions');

function showRows(vscode, title, result) {
  if (!Array.isArray(result?.rows) || result.rows.length > 100 || !Array.isArray(result.columns) ||
      !result.columns.length || result.columns.some(name => typeof name !== 'string' || !name) ||
      new Set(result.columns).size !== result.columns.length ||
      result.rows.some(row => !row || Array.isArray(row) || result.columns.some(name => !Object.hasOwn(row, name))))
    throw new Error('数据库没有返回完整、有效的只读结果列');
  const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const heading = result.columns.map(name => '<th>' + escape(name) + '</th>').join('');
  const rows = result.rows.map(row => '<tr>' + result.columns.map(key =>
    '<td>' + (row[key] === null ? '<i>NULL</i>' : escape(row[key])) + '</td>').join('') + '</tr>').join('');
  const info = result.truncation === 'none' ? '' : ' · 结果可能不完整，请缩小范围或改用聚合查询';
  const panel = vscode.window.createWebviewPanel('guthon.databaseQuery', title, vscode.ViewColumn.Active,
    {enableScripts:false, localResourceRoots:[]});
  panel.webview.html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
    '<style>body{padding:16px 24px}table{border-spacing:0;min-width:100%}th,td{text-align:left;vertical-align:top;padding:7px 12px;' +
    'white-space:pre-wrap;overflow-wrap:anywhere;min-width:7em;max-width:38em;border-bottom:1px solid var(--vscode-widget-border)}' +
    'th{position:sticky;top:0;background:var(--vscode-editorWidget-background)}td{font-family:var(--vscode-editor-font-family)}' +
    'i{color:var(--vscode-descriptionForeground)}</style></head><body><h2>' + escape(title) +
    '</h2><p>已核验身份 · 返回 ' + result.rows.length + ' 行' + info + '</p><table><thead><tr>' +
    heading + '</tr></thead><tbody>' + rows + '</tbody></table></body></html>';
}

async function selectDbx(vscode, run, targets, project) {
  const {window} = vscode;
  const listing = await run('database-dbx-readonly', ['--list']);
  const saved = targets.filter(target => target.connectionId);
  if (!Array.isArray(listing.connections) || !listing.connections.length)
    throw new Error('没有可用的 MySQL、PostgreSQL 或 Oracle 连接。请检查 DBX 设置 → MCP 的访问范围，或使用内置连接');
  if (!listing.queryAvailable) throw new Error('请在 DBX 设置 → MCP 中允许 dbx_query 只读查询，或更新 DBX MCP');
  const items = saved.map(targetItem);
  for (const row of listing.connections) {
    if (row.database && saved.some(item => item.connectionId === row.connectionId && item.database === row.database)) continue;
    items.push({label:row.name || row.connectionId, description:row.engine + ' · ' + row.host + ':' + row.port,
      detail:(row.database || '需指定库名') + ' · ' + row.connectionId, row});
  }
  const choice = await window.showQuickPick(items, {title:project + ' · 使用 DBX MCP 查询',
    placeHolder:'按名称、地址或库名选择已获授权的连接', matchOnDescription:true, matchOnDetail:true});
  if (!choice) return;
  if (choice.target) return {...choice, viaDbx:true};
  const {row} = choice;
  const linkable = targets.filter(target => target.builtinAvailable && !target.connectionId &&
    target.validationScope === 'diagnosis-only' && sameDatabase(target, row));
  const scope = await window.showQuickPick([
    ...ENVIRONMENTS.map(env => ({...env, description:'仅本次查询 · ' + env.description})),
    {kind:vscode.QuickPickItemKind.Separator, label:'供项目和 Skill 复用'},
    ...linkable.map(target => ({label:'关联已保存的' + environmentName(target.environment) + ' · ' + target.id,
      description:[target.database, target.schema, '保留内置只读连接'].filter(Boolean).join(' · '),
      value:target.environment, save:true, link:target})),
    ...ENVIRONMENTS.filter(env => !linkable.some(target => target.environment === env.value && row.engine === 'mysql'))
      .map(env => ({...env, label:'核验并保存为' + env.label, save:true, description:'只登记连接，不运行查询'})),
  ], {title:choice.label + ' · ' + choice.description, placeHolder:'请核对环境，仅使用已获授权的连接'});
  if (!scope) return;
  const input = (title, prompt, value) => window.showInputBox({title, prompt, value, ignoreFocusOut:true,
    validateInput:text => /^[A-Za-z_][A-Za-z0-9_$]*$/.test(text) ? undefined : '请输入有效名称'});
  const database = row.database || await input('数据库或服务名', '此 DBX 连接没有默认库，请填写已确认的库名');
  if (!database) return;
  let schema = scope.link?.schema;
  if (!scope.link && row.engine !== 'mysql') {
    schema = await input('业务 Schema', '填写业务表所在的 Schema，可能与登录用户名不同', row.engine === 'postgresql' ? 'public' : '');
    if (!schema) return;
  }
  const environment = scope.value;
  const payload = {connectionId:row.connectionId, connectionDigest:row.connectionDigest, database, ...(schema ? {schema} : {})};
  if (scope.link) payload.attachToBuiltin = true;
  return {environment, database, schema, endpoint:row.host + ':' + row.port, payload, save:scope.save, link:scope.link};
}

async function databaseWorkflow({vscode, project, run, directDbx, refresh}) {
  const label = project.displayName || project.name || project.workspaceKey;
  const {window} = vscode;
  const {targets, revision} = await run('database-target-list', []);
  if (!Array.isArray(targets) || !revision) throw new Error('请先更新 GuthonCodeTool 后端，并重新启动当前 ToolHost');
  let selection = directDbx ? {action:'dbx'} : await promptDatabaseConnection(vscode, project, targets);
  if (selection?.action === 'dbx') selection = await selectDbx(vscode, run, targets, label);
  if (!selection) return false;
  const {definition, target, save} = selection;
  if (definition || save) {
    const candidate = definition || (selection.link
      ? {targetId:selection.link.id, environment:selection.link.environment, makeDefault:false}
      : newTarget(targets, selection.environment, selection.database));
    const result = definition
      ? await run('database-target-configure', [], {...candidate, expectedRevision:revision})
      : await run('database-dbx-readonly', ['--save','--environment',selection.environment],
        {...selection.payload, targetId:candidate.targetId, makeDefault:candidate.makeDefault, expectedRevision:revision});
    if (result.targetId !== candidate.targetId || result.environment !== candidate.environment ||
        (definition ? result.probe?.ok !== true : result.identityVerified !== true || result.saved !== true))
      throw new Error('未收到准确的保存回执，请重新打开项目连接核对后再操作');
    refresh();
    window.setStatusBarMessage('$(check) ' + label + ' · ' + environmentName(candidate.environment) + '已核验并保存 · ' + candidate.targetId, 8000);
    return true;
  }
  const dbx = directDbx || selection.viaDbx || !target?.builtinAvailable;
  const {database, environment, schema, endpoint} = target || selection;
  const title = [label, environmentName(environment), database, schema, dbx ? 'DBX MCP' : '内置只读'].filter(Boolean).join(' · ');
  const sql = await window.showInputBox({title, ignoreFocusOut:true, placeHolder:'SELECT … FROM … WHERE …',
    prompt:endpoint + ' · 仅执行一条 SELECT，请限定租户或业务键。最多返回 100 行。',
    validateInput:value => /^\s*(?:SELECT|WITH)\b/i.test(value) ? undefined : '请填写只读 SELECT 查询'});
  if (!sql) return false;
  const args = ['--environment', environment, ...(target ? ['--target-id',target.id] : [])];
  const result = dbx
    ? await run('database-dbx-readonly', ['--query',...args], {...selection.payload, sql, expectedRevision:revision})
    : await run('database-diagnose', [...args,'--expected-revision',revision,'--stdin'], {sql});
  if (target && (dbx ? result.targetId : result.target?.id) !== target.id) throw new Error('返回目标与选择不一致');
  if (dbx ? result.executed !== true || result.identityVerified !== true || result.database !== database ||
      result.environment !== environment || (result.schema || '') !== (schema || '')
    : result.result?.identityCheck?.ok !== true || result.target?.environment !== environment ||
      result.target?.database !== database || (result.target?.schema || '') !== (schema || ''))
    throw new Error('未确认所选数据库的身份或执行状态');
  showRows(vscode, title, dbx ? result.result : result.result.result);
  return true;
}

function databaseHandler({vscode, selectWorkspace, selection, getTool, processClient, claimToolRun, refresh}, directDbx = false) {
  return async value => {
    let release;
    try {
      if (!vscode.workspace.isTrusted) throw new Error('请先信任当前工作区');
      const project = await selectWorkspace(workspaceKeyFrom(value));
      if (!project) return;
      const tool = getTool(), selectedKey = selection.key;
      if (!tool) throw new Error('请先配置 GuthonCodeTool 运行入口');
      const key = project.workspaceKey;
      release = claimToolRun('database-target-configure', key);
      if (!release) return;
      const client = new ToolJsonClient({getTool:() => tool, processClient});
      const isCurrent = () => {
        const current = getTool();
        return vscode.workspace.isTrusted && current && runtimeKey(current) === runtimeKey(tool) && selection.key === selectedKey;
      };
      const run = async (command, args, payload) => {
        if (!isCurrent()) throw new Error('当前项目或运行入口已切换，请重新选择连接');
        const status = vscode.window.setStatusBarMessage('$(loading~spin) ' + (directDbx ? 'DBX MCP' : '数据库查询与验证') + ' · ' + key);
        try {
          const response = await client.run(key, command, args, payload);
          if (response.workspaceKey !== key) throw new Error('后端返回的工作区与所选项目不一致');
          if (!isCurrent()) throw new Error('当前项目或运行入口已切换，请在原项目 ' + key + ' 核对结果，避免重复操作');
          return response;
        } finally { status.dispose(); }
      };
      return await databaseWorkflow({vscode, project, run, directDbx, refresh});
    } catch (error) {
      const suffix = error.dispatched && error.outcomeKnown === false ? '。结果未知，请先核对已保存的连接，切勿直接重试' : '';
      return vscode.window.showErrorMessage('数据库查询与验证：' + error.message + suffix);
    } finally { release?.(); }
  };
}

module.exports = {databaseHandler, databaseWorkflow, showRows};
