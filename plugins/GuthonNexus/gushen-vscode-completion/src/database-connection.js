const {parseDiagnosisDatabaseUrl, promptDatabaseDiagnosis} = require('./database-config');

const ENVIRONMENTS = [
  {label:'开发库', value:'dev', description:'日常开发与数据排查'},
  {label:'测试库', value:'test', description:'联调与测试数据排查'},
  {label:'生产库', value:'prod', description:'仅限已授权的只读排查，不设为默认库'},
];
const environmentName = value => ENVIRONMENTS.find(item => item.value === value)?.label;
const identifier = /^[A-Za-z_][A-Za-z0-9_$]*$/;

function quickConnection(value) {
  const parsed = parseDiagnosisDatabaseUrl(value);
  if (parsed.password || /[?&](?:password|pwd|passwd)=/i.test(value))
    throw new Error('请从地址中移除密码，在最后一步的密码框填写');
  if (!identifier.test(parsed.database)) throw new Error('请在 / 后填写数据库或服务名，例如 /basicdata');
  if (parsed.engine === 'mysql' && parsed.schema && parsed.schema !== parsed.database)
    throw new Error('MySQL 的 schema 就是库名，请删除地址中的其他 schema');
  if (parsed.engine === 'oracle' && !parsed.schema)
    throw new Error('Oracle 请在地址末尾加 ?schema=业务对象所属用户，例如 oracle://主机:1521/pdb?schema=APP');
  if (parsed.schema && !identifier.test(parsed.schema)) throw new Error('schema 只能使用普通标识符，例如 APP');
  return parsed;
}

function newTarget(targets, environment, database) {
  const base = environment + '-' + database.replace(/[^A-Za-z0-9._-]/g, '-');
  const used = new Set(targets.map(row => row.id.toLowerCase()));
  let id = base;
  for (let n = 2; used.has(id.toLowerCase()); n++) id = base + '-' + n;
  return {targetId:id, environment, validationScope:'diagnosis-only',
    makeDefault:environment !== 'prod' && !targets.some(item => item.environment !== 'prod')};
}

function sameDatabase(target, connection) {
  return target.engine === connection.engine &&
    target.endpoint.toLowerCase() === (connection.host + ':' + connection.port).toLowerCase() &&
    target.database === connection.database;
}

function targetItem(target) {
  return {label:environmentName(target.environment) + ' · ' + target.database,
    description:target.endpoint + (target.schema ? ' / ' + target.schema : ''),
    detail:[target.id, target.builtinAvailable ? '内置只读' : '', target.connectionId ? 'DBX MCP' : '',
      target.isDefault ? '默认' : '', target.validationScope === 'diagnosis-only' ? '' : '正式验证'].filter(Boolean).join(' · '),
    target};
}

async function promptDatabaseConnection(vscode, project, targets) {
  const {window} = vscode;
  const title = project.displayName || project.name || project.workspaceKey;
  const separator = label => ({kind:vscode.QuickPickItemKind.Separator, label});
  const editable = targets.filter(item => item.builtinAvailable && item.validationScope === 'diagnosis-only');
  const selected = await window.showQuickPick([
    ...ENVIRONMENTS, {label:'$(database) 使用 DBX MCP 查询', action:'dbx', description:'复用已有连接，无需填写账号密码'},
    ...(targets.length ? [separator('已保存 · 选择后只读查询'), ...targets.map(targetItem)] : []),
    ...(editable.length ? [separator('更新账号或密码 · 保留原库和环境'), ...editable.map(item => ({
      ...targetItem(item), action:'credentials', label:'$(key) ' + environmentName(item.environment) + ' · ' + item.database,
    }))] : []),
    separator('高级'), {label:'正式验证与目标管理…', action:'advanced', description:'开发库、测试库的系统、数据源和验证范围'},
  ], {title:'新增连接 1/4 · ' + title + ' · 数据库查询与验证', step:1, totalSteps:4,
      placeHolder:'新增连接请选择环境，也可以直接查询已有连接', matchOnDescription:true, matchOnDetail:true, ignoreFocusOut:true});
  if (!selected) return;
  if (selected.action === 'credentials') {
    const target = selected.target;
    const summary = title + ' · ' + environmentName(target.environment) + ' · ' + target.endpoint + '/' + target.database;
    const username = (await window.showInputBox({title:'更新账号 2/3 · ' + summary, step:2, totalSteps:3,
      prompt:'请输入要使用的只读用户名。仅更新此连接的账号和密码。', ignoreFocusOut:true,
      validateInput:text => text.trim() ? undefined : '请填写只读用户名'}))?.trim();
    if (!username) return;
    const password = await window.showInputBox({title:'更新密码 3/3 · ' + summary, step:3, totalSteps:3, password:true, ignoreFocusOut:true,
      prompt:'输入新密码，回车后核验并更新 ' + target.id,
      validateInput:text => text ? undefined : '请填写密码'});
    if (!password) return;
    return {definition:{targetId:target.id,environment:target.environment,username,password,makeDefault:false}};
  }
  if (selected.target || selected.action === 'dbx') return selected;
  if (selected.action === 'advanced') {
    const definition = await promptDatabaseDiagnosis(window, project.workspaceKey, {listTargets:async () => targets});
    return definition ? {definition} : undefined;
  }
  const environment = selected.value;
  const input = (step, label, options) => window.showInputBox({
    title:'新增连接 ' + step + '/4 · ' + title + ' · ' + selected.label + ' · ' + label, step, totalSteps:4, ignoreFocusOut:true, ...options,
  });
  const url = await input(2, '数据库连接地址', {
    placeHolder:'mysql://192.0.2.10:3306/basicdata',
    prompt:'格式为 类型://主机:端口/库名。支持 mysql、postgresql、oracle，Oracle 地址末尾加 ?schema=APP。请勿填写密码。',
    validateInput:text => {
      try { quickConnection(text); } catch (error) { return error.message; }
    },
  });
  if (!url) return;
  const connection = quickConnection(url);
  const {engine, host, port, database} = connection;
  const matches = targets.filter(item => sameDatabase(item, connection));
  const conflict = matches.find(item => item.environment !== environment);
  if (conflict)
    throw new Error('这个地址和库已登记在' + environmentName(conflict.environment) + '，请先核对环境');
  const defaultSchema = engine === 'postgresql' ? 'public' : '';
  const scoped = matches.filter(item => (item.schema || defaultSchema) === (connection.schema || defaultSchema));
  const existing = scoped.find(item => item.builtinAvailable);
  if (existing)
    throw new Error('该连接已存在，请选择已保存的连接查询，或选择更新账号或密码 ' + existing.id);
  const link = scoped.length === 1 && scoped[0].validationScope === 'diagnosis-only' && scoped[0].connectionId
    ? scoped[0] : undefined;
  const schema = link ? link.schema : connection.schema;
  const endpoint = host + ':' + port + '/' + database + (schema ? ' · ' + schema : '');
  const purpose = link ? '为 ' + link.id + ' 添加内置只读连接，保留 DBX MCP。' : '';
  const username = (await input(3, '只读用户名', {
    value:connection.username, prompt:purpose + endpoint + ' · 请使用有权访问该库的专用只读账号',
    validateInput:text => text.trim() ? undefined : '请填写只读用户名',
  }))?.trim();
  if (!username) return;
  const password = await input(4, '密码', {
    password:true, prompt:purpose + endpoint + ' · 回车后核验连接并保存，密码仅进入系统凭据库',
    validateInput:text => text ? undefined : '请填写密码',
  });
  if (!password) return;
  const target = link ? {targetId:link.id, environment, makeDefault:false} : newTarget(targets, environment, database);
  return {definition:{...target, engine, host, port, database,
    ...(schema ? {schema} : {}), username, password}};
}

module.exports = {ENVIRONMENTS, environmentName, newTarget, sameDatabase, targetItem, promptDatabaseConnection};
