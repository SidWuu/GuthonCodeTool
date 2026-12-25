const fs = require('node:fs');
const path = require('node:path');
const { workspaceRoot } = require('./workspace-root');
const { spawn } = require('node:child_process');

function resolveBridgeScript(extensionPath) {
  return [
    path.join(extensionPath, 'bridge', 'server.js'),
    path.resolve(extensionPath, '..', '..', 'GuthonBridge', 'bridge', 'server.js'),
  ].find((candidate) => fs.existsSync(candidate));
}

function createBridgeProcess(options) {
  const spawnProcess = options.spawnProcess || spawn;
  const expectedProtocolVersion = options.expectedProtocolVersion ?? 2;
  let child;
  let currentPort = options.port || 17361;

  let sharedInstance;
  const emptyCompatibility = () => ({
    checked: false,
    compatible: true,
    legacy: false,
    protocolVersion: undefined,
    expectedProtocolVersion,
    version: undefined,
    buildId: undefined,
    capabilities: [],
    warnings: [],
    errors: [],
    checkedAt: undefined,
  });
  let compatibilityState = emptyCompatibility();

  function inspectCompatibility(info) {
    if (!info || typeof info !== 'object') return compatibilityState;
    const protocolVersion = Number.isInteger(info.protocolVersion) ? info.protocolVersion : undefined;
    const version = typeof info.version === 'string' && info.version.trim() ? info.version.trim() : undefined;
    const buildId = typeof info.buildId === 'string' && info.buildId.trim() ? info.buildId.trim() : undefined;
    const capabilities = Array.isArray(info.capabilities)
      ? info.capabilities.filter(item => typeof item === 'string')
      : [];
    const legacy = protocolVersion === undefined;
    const compatible = legacy || protocolVersion === expectedProtocolVersion;
    const warnings = [];
    const errors = [];
    if (legacy) {
      warnings.push({
        code: 'BRIDGE_LEGACY_PROTOCOL',
        message: '连接的 Bridge 服务未声明协议版本，按兼容模式继续运行',
        remediation: '建议升级并重启 Guthon Bridge 服务以启用协议版本校验',
      });
    } else if (protocolVersion !== expectedProtocolVersion) {
      errors.push({
        code: 'BRIDGE_PROTOCOL_MISMATCH',
        message: `Bridge 协议版本不匹配（服务 ${protocolVersion}，期望 ${expectedProtocolVersion}）`,
        remediation: '请重启 Guthon Bridge 服务或同步更新三组件',
      });
    }
    compatibilityState = {
      checked: true,
      compatible,
      legacy,
      protocolVersion,
      expectedProtocolVersion,
      version,
      buildId,
      capabilities,
      warnings,
      errors,
      checkedAt: new Date().toISOString(),
    };
    options.onCompatibilityChange?.(compatibilityState);
    return compatibilityState;
  }
  function isRunning() {
    if(sharedInstance?.pid) {
      try { process.kill(sharedInstance.pid,0); } catch(error) { if(error.code==='ESRCH')sharedInstance=undefined; }
    }
    return Boolean(sharedInstance || child && child.exitCode === null && !child.killed);
  }

  function configuredPort() {
    const port = Number(options.getPort?.() || options.port || 17361);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Bridge 端口无效');
    return port;
  }

  function start(tool) {
    if (isRunning()) return false;
    if (!options.scriptPath) throw new Error('VSIX 中缺少 Guthon Bridge 服务文件，请重新安装扩展');

    currentPort = configuredPort();
    const started = spawnProcess(options.executable || process.execPath, [options.scriptPath], {
      env: {
        ...process.env,
        ...(tool.env || {}),
        ELECTRON_RUN_AS_NODE: '1',
        GUTHON_TOOL_PATH: tool.toolPath,
        GUTHON_TOOL_ENTRY: tool.toolEntry || '',
        GUTHON_TOOL_MODE: tool.mode || 'packaged',
        GUTHON_TOOL_HOME: tool.toolHome,
        GUTHON_BRIDGE_PORT: String(currentPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = started;
    let startupOutput = '';
    started.stdout?.on('data', (data) => {
      startupOutput += data.toString();
      const match = startupOutput.match(/BRIDGE_REUSE (\{[^\n]+\})/);
      if (match) {
        try { sharedInstance=JSON.parse(match[1]); } catch { /* Health validation below remains mandatory. */ }
      }
      options.onOutput?.(data.toString());
    });
    started.stderr?.on('data', (data) => options.onOutput?.(data.toString()));
    started.once('error', (error) => options.onError?.(error));
    started.once('exit', (code, signal) => {
      if (child === started) child = undefined;
      if (!sharedInstance) compatibilityState = emptyCompatibility();
      if(!sharedInstance || code!==0)options.onExit?.(code, signal);
      options.onStateChange?.();
    });
    options.onStateChange?.();
    return true;
  }

  function stop() {
    if (sharedInstance) { sharedInstance=undefined; compatibilityState = emptyCompatibility(); options.onStateChange?.(); return Promise.resolve(false); }
    if (!isRunning()) return Promise.resolve(false);
    const running = child;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        running.kill('SIGKILL');
        reject(new Error('Bridge 停止超时，已强制结束进程'));
      }, options.stopTimeoutMs || 6000);
      running.once('exit', () => { clearTimeout(timer); compatibilityState = emptyCompatibility(); resolve(true); });
      running.kill();
      options.onStateChange?.();
    });
  }

  async function restart(tool) {
    await stop();
    return start(tool);
  }

  function dispose() {
    void stop().catch((error) => options.onError?.(error));
  }

  function bridgeStateDirectory(toolHome) {
    return path.join(workspaceRoot(toolHome), 'nexus', 'bridge');
  }

  function pairingToken(toolHome) {
    const token = fs.readFileSync(path.join(bridgeStateDirectory(toolHome), 'token'), 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Bridge 配对令牌无效，请重新启动服务');
    return token;
  }

  async function waitForReady(toolHome, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isRunning()) throw new Error('Bridge 进程未运行，请查看输出面板');
      try {
        const response = await fetch(`http://127.0.0.1:${currentPort}/status`, {
          headers: { Authorization: `Bearer ${pairingToken(toolHome)}` },
          signal: AbortSignal.timeout(500),
        });
        const status = await response.json();
        if (response.ok && status.ok && (!sharedInstance || status.instanceId===sharedInstance.instanceId)) {
          inspectCompatibility(status);
          return status;
        }
      } catch { /* Startup may still be creating its token or opening its listener. */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if(sharedInstance){sharedInstance=undefined;options.onStateChange?.();}
    throw new Error('Bridge 启动健康检查超时，请查看输出面板');
  }

  async function requestPort(toolHome) {
    if (isRunning()) return currentPort;

    // Another window can own the listener. Verify the instance recorded for this data home before sending its token.
    const port = configuredPort();
    let instance;
    try {
        instance = JSON.parse(fs.readFileSync(path.join(bridgeStateDirectory(toolHome), 'port.json'), 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw Object.assign(new Error('当前数据目录没有 Bridge 启动记录，请先启动 Guthon Bridge', {cause: error}), {code: 'BRIDGE_NOT_RUNNING'});
    }
    if (!Number.isInteger(instance?.port) || typeof instance.instanceId !== 'string' || !instance.instanceId) {
        throw new Error('当前数据目录的 Bridge 端口记录无效，请重启 Guthon Bridge');
    }
    if (instance.port !== port) {
        throw new Error(`Nexus 配置的 Bridge 端口为 ${port}，当前数据目录记录的端口为 ${instance.port}，请核对端口设置`);
    }
    let response;
    try {
        response = await fetch(`http://127.0.0.1:${port}/health`, {redirect: 'error', signal: AbortSignal.timeout(5000)});
    } catch (error) {
        if (error.cause?.code !== 'ECONNREFUSED') throw error;
        throw Object.assign(new Error(`Bridge 未在本机端口 ${port} 监听，请先启动 Guthon Bridge`, {cause: error}), {code: 'BRIDGE_NOT_RUNNING'});
    }
    const health = response.ok ? await response.json() : null;
    if (health?.ok !== true || health.instanceId !== instance.instanceId) {
        throw new Error(`本机端口 ${port} 的 Bridge 实例与当前数据目录不匹配，请核对服务来源`);
    }
    inspectCompatibility(health);
    return port;
  }

  async function request(toolHome, route, payload) {
    if (!/^\/(pageContext|navigate|navigationResult|database(?:Page|Source|Procedure)Preflight|databaseProcedureCapabilities|databaseProcedurePublish|databaseProcedureVerify|databaseProcedureOperations|databaseProcedureDifferences|components|updateGuard)(\?|$)/.test(route)) throw new Error('不支持的 Bridge 接口');
    const port = await requestPort(toolHome);
    const timeout = /^\/database(?:Procedure(?:Publish|Verify)|(?:Page|Source)Preflight)$/.test(route) ? 90000 : 12000;
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: {Authorization: `Bearer ${pairingToken(toolHome)}`, 'Content-Type': 'application/json'},
      ...(payload === undefined ? {} : {body: JSON.stringify(payload)}), redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
    const result = await response.json();
    if (!response.ok || result.ok !== true) throw new Error(result.message || '浏览器定位请求失败');
    return result;
  }

  return { compatibility: () => compatibilityState, dispose, isRunning, isShared: () => Boolean(sharedInstance), pairingToken, request, restart, start, stop, waitForReady };
}

module.exports = { createBridgeProcess, resolveBridgeScript };
