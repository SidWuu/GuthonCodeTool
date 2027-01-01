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
    if (record.outOfScope) return '已移出同步范围';
    if (record.needsMerge) return '本地和谷神均有改动';
    if (record.needsReview) return '历史基线未知，待核对';
    return '本地修改';
}

function sameSource(left, right) {
    return !!left && !!right && left.sourceId === right.sourceId && left.sourceType === right.sourceType;
}

class DatabaseScm {
    constructor(vscode, readChanges, onStatus) {
        this.vscode = vscode;
        this.readChanges = readChanges;
        this.onStatus = onStatus;
        this.stages = new Map();
    }

    setWorkspace(workspace, home) {
        const enabled = home && workspace?.sourceMode === 'database'
            && workspace.capabilities?.['workcopy.open'] && this.vscode.scm;
        const stageKey = enabled && JSON.stringify([home, workspace.workspaceKey, workspace.root,
            workspace.databaseCheckout, workspace.checkoutPath, workspace.readonlyDir, workspace.workcopyDir, workspace.workspaceBinding?.digest]);
        const scopeKey = enabled && JSON.stringify([stageKey, workspace.displayName]);
        if (scopeKey && this.scope?.scopeKey === scopeKey) {
            this.scope.workspace = workspace;
            return;
        }
        this.scope?.control.dispose();
        this.scope = undefined;
        if (!scopeKey) return;

        const control = this.vscode.scm.createSourceControl(
            `guthon-database-${workspace.workspaceKey}`, `${workspace.displayName} · 谷神 DATABASE 源码`);
        control.inputBox.visible = false;
        const stagedGroup = control.createResourceGroup('database-staged', '暂存区');
        stagedGroup.hideWhenEmpty = true;
        const group = control.createResourceGroup('database-changes', '本地修改');
        const staged = this.stages.get(stageKey) || new Map();
        this.stages.set(stageKey, staged);
        this.scope = { scopeKey, workspace, home, token: randomUUID(), control, group, stagedGroup, staged, changes: new Map(), version: 0 };
    }

    async refresh(scope = this.scope) {
        if (!scope || scope !== this.scope) return;
        const version = ++scope.version;
        const records = await this.readChanges(scope.workspace);
        if (this.scope !== scope || scope.version !== version) return;
        this.render(scope, records);
    }

    render(scope, records) {
        const { vscode } = this;
        const changes = new Map(records.map(record => [record.sourcePath, record]));
        for (const [sourcePath, staged] of scope.staged) {
            if (changes.get(sourcePath)?.outOfScope || !sameSource(staged, changes.get(sourcePath))) scope.staged.delete(sourcePath);
        }
        const signature = JSON.stringify([records, [...scope.staged]]);
        if (signature === scope.signature) return;
        const rows = [], stagedRows = [];
        for (const record of records) {
            const staged = scope.staged.get(record.sourcePath);
            const outdated = staged && staged.sourceHash !== record.sourceHash;
            const extension = record.sourceType === 'procedure' || record.pageType === '0' ? 'gss' : 'json';
            const label = changeLabel(record).replace(/[\\/]+/g, ' · ');
            const resourceUri = vscode.Uri.from({
                scheme: CHANGE_SCHEME,
                authority: scope.workspace.workspaceKey,
                path: posix.join('/', posix.dirname(record.sourcePath), `${label}.${extension}`),
                query: new URLSearchParams({ path: record.sourcePath, scope: scope.token }).toString(),
            });
            const decorations = { tooltip: [changeState(record), record.sourcePath,
                outdated ? '源码已变化，请重新暂存' : ''].filter(Boolean).join(' · ') };
            if (vscode.ThemeIcon) decorations.iconPath = new vscode.ThemeIcon(record.outOfScope || record.needsMerge || outdated ? 'warning' : 'diff-modified');
            const contextValue = record.outOfScope ? 'guthonDatabase.excluded' : `guthonDatabase.change${record.needsMerge || record.needsReview ? '.merge' : ''}`
                + (record.sourceHash ? '.stageable' : '') + (outdated ? '.outdated' : '');
            (staged ? stagedRows : rows).push({ resourceUri, decorations, contextValue, command: {
                command: DIFF_COMMAND, title: '查看 DATABASE 差异', arguments: [resourceUri],
            } });
        }
        scope.changes = changes;
        scope.signature = signature;
        scope.group.resourceStates = rows;
        scope.stagedGroup.resourceStates = stagedRows;
        scope.control.count = records.length;
        this.onStatus?.(scope.workspace.workspaceKey, {changes: records}, scope.workspace);
    }

    selection(args) {
        const { scope } = this;
        if (!scope) throw new Error('请先选择支持本地源码编辑的 DATABASE 项目');
        const [first] = args;
        const all = args.length === 0 || args.length === 1 && first === scope.control;
        if (all) return { scope, all, paths: [...scope.changes.keys()] };
        if (args.length === 1 && (first === scope.group || first === scope.stagedGroup)) {
            const group = first === scope.stagedGroup ? 'staged' : 'unstaged';
            const paths = [...scope.changes.keys()].filter(sourcePath => scope.staged.has(sourcePath) === (group === 'staged'));
            return { scope, all:false, group, paths };
        }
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
        this.stages.clear();
    }
}

module.exports = { DatabaseScm, changeLabel, changeState, sameSource };
