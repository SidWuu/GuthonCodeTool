const UPLOAD_DISABLED = '当前项目已关闭源码上传，请在「当前项目 → 更多功能 → 源码上传」启用';

function uploadPermission(workspace) {
    const setting = workspace?.sourceUpload;
    if (typeof setting?.enabled !== 'boolean') return '上传权限待检查，请刷新项目';
    if (!setting.enabled) return UPLOAD_DISABLED;
    if (workspace.executionReady === false) return '当前项目尚未就绪';
    if (workspace.sourceMode === 'database' && validateOrigin(setting.origin)) return '请先绑定 DATABASE 上传地址';
    if (workspace.sourceMode === 'svn' && (workspace.checkoutLayout !== 'manifest-working-copies'
        || workspace.capabilities?.['svn.platform_save'] !== true)) return '当前 SVN 来源不支持提交';
    return '';
}

function requireUpload(workspace) {
    const reason = uploadPermission(workspace);
    if (reason) throw new Error(reason);
}

function validateOrigin(value) {
    try {
        const address = new URL(value);
        if (['http:', 'https:'].includes(address.protocol) && address.origin === value) return '';
    } catch {
        // The input is incomplete while the user types.
    }
    return '请输入精确的谷神网页地址，例如 https://guthon.example.com:8443';
}

async function configureSourceUpload({ vscode, workspace, request, assertScope }) {
    const current = await request({ action: 'upload-show' });
    const { displayName, workspaceKey, sourceMode } = workspace;
    if (!current.ok || current.workspaceKey !== workspaceKey || current.sourceMode !== sourceMode
        || typeof current.sourceUpload?.enabled !== 'boolean' || !Array.isArray(current.pageOrigins)
        || !current.revision) throw new Error('上传设置与当前项目不一致');
    const setting = current.sourceUpload;
    const picked = await vscode.window.showQuickPick([
        { label: '启用源码上传', enabled: true, description: setting.enabled ? '当前设置' : '' },
        { label: '关闭源码上传', enabled: false, description: setting.enabled ? '' : '当前设置' },
    ], { title: `${displayName} · 源码上传`, placeHolder: setting.origin || '仅适用于当前项目' });
    if (!picked || picked.enabled === setting.enabled) return false;

    const payload = { action: 'upload-save', revision: current.revision, enabled: picked.enabled };
    if (picked.enabled && sourceMode === 'database') {
        const origins = current.pageOrigins.filter(origin => !validateOrigin(origin));
        if (current.pageOrigins.length && !origins.length) throw new Error('已登记的谷神地址无效，请核对项目配置');
        if (origins.length > 1) {
            payload.origin = await vscode.window.showQuickPick(origins, { title: '选择这个项目的谷神上传地址' });
        } else {
            payload.origin = origins[0] || await vscode.window.showInputBox({
                title: '登记这个项目的谷神上传地址',
                prompt: '请输入谷神网页的协议、主机和端口',
                validateInput: validateOrigin,
            });
        }
        if (!payload.origin) return false;
        const confirm = '启用上传';
        if (await vscode.window.showWarningMessage(`为 ${displayName} 启用 DATABASE 上传？`, {
            modal: true, detail: `谷神平台地址 ${payload.origin}\n每次上传仍需在已配对页签上审阅并确认。`,
        }, confirm) !== confirm) return false;
    }
    await assertScope();
    const saved = await request(payload);
    if (!saved.ok || saved.workspaceKey !== workspaceKey || saved.sourceMode !== sourceMode
        || saved.sourceUpload?.enabled !== picked.enabled || (payload.origin && saved.sourceUpload.origin !== payload.origin)) {
        throw new Error('工具后端未确认当前项目的上传设置，请刷新后核对');
    }
    return true;
}

module.exports = { configureSourceUpload, uploadPermission, requireUpload, UPLOAD_DISABLED };
