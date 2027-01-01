const {ACCESS_LEVELS, SERVER_NAME, CLIENTS, configurationText, probeMcp} = require('./mcp-configuration');
const {runtimeKey} = require('../tool-process-client');
const {version:expectedVersion} = require('../../tool-version.json');

// A stdio server belongs to the client that launched it. A Nexus ToolHost restart
// cannot establish that another client has discarded its cached tools.
async function inspectSourceHelper({vscode, getTool, probe = probeMcp}) {
  if (!vscode.workspace.isTrusted || vscode.env.remoteName)
    return {ok:false, message:'请在已信任的本地窗口检查源码 MCP'};
  try {
    const tool = getTool();
    if (!tool) throw new Error('请先配置后端运行入口');
    const {server} = configurationText('', CLIENTS[0], tool, false, true);
    const {version, tools, names} = await probe(server);
    const current = getTool();
    if (!current || runtimeKey(current) !== runtimeKey(tool)) throw new Error('检查期间后端已切换，请重新检查');
    const summary = '源码 MCP 新进程 ' + version + ' · 完整模式 ' + tools + ' 个工具';
    if (version !== expectedVersion)
      return {ok:false, message:summary + '，与 Nexus 配套后端 ' + expectedVersion + ' 不符。请核对运行方式和启动路径'};
    const compact = ['source_read', 'source_search', 'source_relations'].every(name => names.includes(name));
    if (!compact || tools !== 41 || names.includes('api_search_sources'))
      return {ok:false, message:summary + '，与当前精简清单不符。请核对后端版本和启动路径'};
    return {ok:true, tool, version, tools, message:summary + '。外部客户端仍显示旧清单时，请重新测试并重连服务'};
  } catch (error) {
    return {ok:false, message:'源码 MCP 未核实：' + error.message};
  }
}

async function showSourceHelper({vscode, getTool, probe, inspected}) {
  const check = inspected || await inspectSourceHelper({vscode, getTool, probe});
  if (!check.ok) {
    const fix = await vscode.window.showWarningMessage(check.message, '选择运行方式');
    if (fix) await vscode.commands.executeCommand('gushenCompletion.selectExecutionMode');
    return check;
  }
  const list = 'workbench.mcp.listServer';
  const available = (await vscode.commands.getCommands(true)).includes(list);
  const choice = await vscode.window.showInformationMessage(check.message, {
    modal:true, detail:[
      SERVER_NAME + ' · ' + (check.tool.toolEntry || check.tool.toolPath),
      '完整模式 41 个工具，受控本地修改 36 个，仅查询 18 个。',
      'Magpie：在该服务行点「测试」，等待工具列表刷新。其他客户端请重启该服务，再新建对话。',
      '如果启动路径与上方不同，请按原权限范围更新配置。重新加载 Nexus 不会替外部客户端重连。',
    ].join('\n'),
  }, ...(available ? ['打开 VS Code MCP 服务列表'] : []), '复制启动配置', '配置项目 MCP');
  if (choice === '打开 VS Code MCP 服务列表' && available) await vscode.commands.executeCommand(list);
  if (choice === '配置项目 MCP') await vscode.commands.executeCommand('gushenCompletion.generateMcpConfiguration');
  if (choice === '复制启动配置') {
    const access = await vscode.window.showQuickPick(ACCESS_LEVELS, {title:'按原有权限选择，不自动写入客户端'});
    if (!access) return check;
    const tool = getTool();
    if (!tool || runtimeKey(tool) !== runtimeKey(check.tool)) throw new Error('运行入口已变化，请重新检查源码 MCP');
    const {server} = configurationText('', CLIENTS[0], tool, access.readOnly, access.enablePlatformTools);
    await vscode.env.clipboard.writeText(JSON.stringify({mcpServers:{[SERVER_NAME]:server}}, null, 2));
    vscode.window.setStatusBarMessage('$(check) 已复制 ' + SERVER_NAME + ' 配置 · ' + access.label, 5000);
  }
  return check;
}

module.exports = {inspectSourceHelper, showSourceHelper};
