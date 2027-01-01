(function(root) {
  const EXPECTED_PROTOCOL_VERSION = 2;
  const STORAGE_KEY = 'guthonBridgeComponentState';
  let pending;
  let latestState = null;

  async function saveState(chrome, state) {
    latestState = state;
    try {
      if (typeof chrome?.storage?.local?.set === 'function') {
        await chrome.storage.local.set({ [STORAGE_KEY]: state });
      }
    } catch { /* Best-effort persistence for popup diagnostics. */ }
    return state;
  }

  function extractMismatch(source, extensionVersion) {
    const detail = source?.data && typeof source.data === 'object' ? source.data : source;
    if (!detail || typeof detail !== 'object') return null;
    const isCodeMismatch = detail.code === 'BRIDGE_PROTOCOL_MISMATCH' || source?.code === 'BRIDGE_PROTOCOL_MISMATCH';
    const isProtocolDrift = detail.protocolVersion !== undefined && detail.protocolVersion !== EXPECTED_PROTOCOL_VERSION;
    if (!isCodeMismatch && !isProtocolDrift) return null;
    return {
      state: 'version-mismatch',
      code: detail.code || 'BRIDGE_PROTOCOL_MISMATCH',
      error: detail.error || detail.message || source?.message || 'Bridge 协议版本不匹配',
      expectedProtocolVersion: detail.expectedProtocolVersion ?? EXPECTED_PROTOCOL_VERSION,
      actualProtocolVersion: detail.actualProtocolVersion ?? detail.protocolVersion ?? EXPECTED_PROTOCOL_VERSION,
      serverVersion: detail.serverVersion || detail.version || '',
      serverBuildId: detail.serverBuildId || '',
      extensionVersion: extensionVersion || '',
      remediation: detail.remediation || '请在 Nexus 更新中心同步最新 Chrome 扩展，或在 chrome://extensions 中重新加载扩展后重试。',
      updatedAt: Date.now(),
    };
  }

  async function heartbeat({ chrome, request, clientId, fetchFile = fetch, protocolVersion = EXPECTED_PROTOCOL_VERSION }) {
    if (pending) return pending;
    pending = (async () => {
      let installId = '', installedVersion = '', installedBuildId = '';
      try {
        const response = await fetchFile(chrome.runtime.getURL('managed-install.json'));
        if (response.ok) {
          const marker = await response.json();
          installId = marker.installId || ''; installedVersion = marker.version || '';
          installedBuildId = marker.sourceBuildId || '';
        }
      } catch { /* Unmanaged installations have no local marker. */ }
      const manifest = chrome.runtime.getManifest();
      let reply;
      try {
        reply = await request('/componentHeartbeat', {
          clientId: await clientId(),
          extensionId: chrome.runtime.id,
          version: manifest.version,
          protocolVersion,
          installId,
          sourceBuildId: root.GuthonBridgeSourceBuildId || '',
        });
      } catch (error) {
        const mismatch = extractMismatch(error, manifest.version);
        if (mismatch) {
          await saveState(chrome, mismatch);
          return { ok: false, componentState: mismatch, ...mismatch };
        }
        const offline = {
          state: 'offline',
          code: error?.code || 'BRIDGE_OFFLINE',
          error: error?.message || 'Bridge 离线或未连接',
          serverVersion: '',
          serverBuildId: '',
          extensionVersion: manifest.version,
          remediation: '请确认 Nexus 已启动本机 Bridge 服务并检查配对令牌与端口。',
          updatedAt: Date.now(),
        };
        await saveState(chrome, offline);
        return { ok: false, componentState: offline, ...offline };
      }

      const replyMismatch = extractMismatch(reply, manifest.version);
      if (replyMismatch) {
        await saveState(chrome, replyMismatch);
        return { ok: false, componentState: replyMismatch, ...replyMismatch };
      }

      const changed = reply.targetVersion !== manifest.version
        || (reply.targetBuildId && reply.targetBuildId === installedBuildId && reply.targetBuildId !== root.GuthonBridgeSourceBuildId);
      const canManagedReload = Boolean(reply.reload && installId && reply.targetVersion === installedVersion
        && /^\d+\.\d+\.\d+$/.test(reply.targetVersion || '') && changed);
      if (canManagedReload) {
        const records = await chrome.storage.local.get('guthonBridgePendingJobs');
        // Unknown or running writes must be resolved by the user before reload.
        if (Object.keys(records.guthonBridgePendingJobs || {}).length) {
          const state = await saveState(chrome, {
            state: 'pending-reload',
            code: 'RELOAD_DEFERRED',
            extensionVersion: manifest.version,
            targetVersion: reply.targetVersion || installedVersion,
            serverVersion: reply.serverVersion || '',
            serverBuildId: reply.serverBuildId || '',
            reloadDeferred: true,
            remediation: '存在待恢复任务，完成后将自动重载扩展；也可在核验任务后手动重载。',
            updatedAt: Date.now(),
          });
          return { ...reply, reloadDeferred: true, componentState: state };
        }
        const state = await saveState(chrome, {
          state: 'pending-reload',
          code: 'RELOAD_TRIGGERED',
          extensionVersion: manifest.version,
          targetVersion: reply.targetVersion || installedVersion,
          serverVersion: reply.serverVersion || '',
          serverBuildId: reply.serverBuildId || '',
          remediation: '正在重新加载 Chrome 扩展以应用更新。',
          updatedAt: Date.now(),
        });
        chrome.runtime.reload();
        return { ...reply, componentState: state };
      }

      const needsManualReload = Boolean((reply.reload && changed) || (installedVersion && installedVersion !== manifest.version));
      if (needsManualReload) {
        const state = await saveState(chrome, {
          state: 'pending-reload',
          code: 'PENDING_RELOAD',
          extensionVersion: manifest.version,
          targetVersion: reply.targetVersion || installedVersion || '',
          serverVersion: reply.serverVersion || '',
          serverBuildId: reply.serverBuildId || '',
          remediation: '检测到扩展新版本尚未生效，请在 chrome://extensions 中手动重新加载扩展。',
          updatedAt: Date.now(),
        });
        return { ...reply, componentState: state };
      }

      const state = await saveState(chrome, {
        state: 'active-running',
        code: '',
        extensionVersion: manifest.version,
        serverVersion: reply.serverVersion || '',
        serverBuildId: reply.serverBuildId || '',
        protocolVersion: reply.protocolVersion ?? EXPECTED_PROTOCOL_VERSION,
        remediation: '',
        updatedAt: Date.now(),
      });
      return { ...reply, componentState: state };
    })();
    try { return await pending; } finally { pending = undefined; }
  }

  async function getState(chrome) {
    if (latestState) return latestState;
    try {
      if (typeof chrome?.storage?.local?.get === 'function') {
        const stored = await chrome.storage.local.get(STORAGE_KEY);
        if (stored?.[STORAGE_KEY]) return stored[STORAGE_KEY];
      }
    } catch { /* ignore */ }
    return { state: 'offline', extensionVersion: chrome?.runtime?.getManifest?.()?.version || '' };
  }

  root.GuthonBridgeComponents = { heartbeat, getState, extractMismatch, STORAGE_KEY };
  if (typeof module === 'object' && module.exports) module.exports = root.GuthonBridgeComponents;
})(globalThis);
