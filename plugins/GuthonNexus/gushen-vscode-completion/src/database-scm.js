const { randomUUID } = require('node:crypto');
const { posix } = require('node:path');

const CHANGE_SCHEME = 'guthon-database-change';
const DIFF_COMMAND = 'gushenCompletion.showDatabaseScmDiff';

function changeLabel(record) {
    if (record.sourceType === 'procedure') return record.funId || record.name || record.sourceId;
    if (record.pageType === '0') return record.alias || record.sourceId;
    return record.name || record.sourceId;
}

function changeState(record) {
    if (record.needsMerge) return '本地和谷神均有改动';
    if (record.needsReview) return '历史基线未知，待核对';
    return '本地修改';
}

class DatabaseScm {
    constructor(vscode, readChanges) {
        this.vscode = vscode;
        this.readChanges = readChanges;
    }

    setWorkspace(workspace, home) {
        const enabled = home && workspace?.sourceMode === 'database'
            && workspace.capabilities?.['workcopy.open'] && this.vscode.scm;
        const scopeKey = enabled && JSON.stringify([home, workspace.workspaceKey, workspace.root,
            workspace.readonlyDir, workspace.workcopyDir, workspace.displayName]);
        if (scopeKey && this.scope?.scopeKey === scopeKey) {
            this.scope.workspace = workspace;
            return;
        }
        this.dispose();
        if (!scopeKey) return;

        const control = this.vscode.scm.createSourceControl(
            `guthon-database-${workspace.workspaceKey}`, `${workspace.displayName} · 谷神 DATABASE 源码`);
        control.inputBox.visible = false;
        const group = control.createResourceGroup('database-changes', '本地修改');
        this.scope = { scopeKey, workspace, home, token: randomUUID(), control, group, changes: new Map(), version: 0 };
    }

    async refresh(scope = this.scope) {
        if (!scope || scope !== this.scope) return;
        const version = ++scope.version;
        const records = await this.readChanges(scope.workspace);
        if (this.scope !== scope || scope.version !== version) return;
        const { vscode } = this;
        const signature = JSON.stringify(records);
        if (signature === scope.signature) return;
        const rows = records.map(record => {
            const extension = record.sourceType === 'procedure' || record.pageType === '0' ? 'gss' : 'json';
            const label = changeLabel(record).replace(/[\\/]+/g, ' · ');
            const resourceUri = vscode.Uri.from({
                scheme: CHANGE_SCHEME,
                authority: scope.workspace.workspaceKey,
                path: posix.join('/', posix.dirname(record.sourcePath), `${label}.${extension}`),
                query: new URLSearchParams({ path: record.sourcePath, scope: scope.token }).toString(),
            });
            const decorations = { tooltip: `${changeState(record)} · ${record.sourcePath}` };
            if (vscode.ThemeIcon) decorations.iconPath = new vscode.ThemeIcon(record.needsMerge ? 'warning' : 'diff-modified');
            return { resourceUri, decorations, command: {
                command: DIFF_COMMAND, title: '查看 DATABASE 差异', arguments: [resourceUri],
            } };
        });
        scope.changes = new Map(records.map(record => [record.sourcePath, record]));
        scope.signature = signature;
        scope.group.resourceStates = rows;
        scope.control.count = rows.length;
    }

    selection(args) {
        const { scope } = this;
        if (!scope) throw new Error('请先选择有工作副本的 DATABASE 项目');
        const [first] = args;
        const all = args.length === 0 || args.length === 1 && (first === scope.control || first === scope.group);
        if (all) return { scope, all, paths: [...scope.changes.keys()] };
        const paths = args.flat().map(item => {
            const uri = item?.resourceUri || item;
            const query = new URLSearchParams(uri?.query);
            const path = query.get('path');
            if (uri?.scheme !== CHANGE_SCHEME || uri.authority !== scope.workspace.workspaceKey
                || query.get('scope') !== scope.token || !scope.changes.has(path)) {
                throw new Error('请选择当前 DATABASE 项目中仍有修改的源码');
            }
            return path;
        });
        return { scope, all, paths: [...new Set(paths)] };
    }

    dispose() {
        this.scope?.control.dispose();
        this.scope = undefined;
    }
}

module.exports = { DatabaseScm, changeLabel, changeState };
