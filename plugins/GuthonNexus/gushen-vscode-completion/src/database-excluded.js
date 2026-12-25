const path = require('node:path');
const fs = require('node:fs/promises');

async function handleExcludedSource({vscode, workspace, record, request, checkScope, diffEditor, configure, refresh}) {
    const {sourcePath, sourceHash, sourceId} = record;
    const name = record.funId || record.name || sourceId;
    const choices = [{label:'查看本地源码', action:'view'}];
    if (record.trustedBaseline) choices.push({label:'查看历史差异', action:'diff'});
    choices.push(
        {label:'导出本地修改', description:'保存完整源码副本', action:'export'},
        {label:'检查同步范围', description:'核对子系统，调整后请更新源码', action:'scope'},
        {label:'放弃本地修改并清理失效记录', action:'discard'},
    );
    const picked = await vscode.window.showQuickPick(choices, {
        title:`${workspace.displayName} · 已移出同步范围 · ${name}`,
        placeHolder:record.trustedBaseline ? sourcePath : `无可信历史基线，无法比较 · ${sourcePath}`,
    });
    if (!picked) return;
    await checkScope();
    if (picked.action === 'scope') return configure();
    if (picked.action === 'discard') {
        const confirm = '放弃修改并清理';
        const choice = await vscode.window.showWarningMessage(`清理“${name}”的本地源码？`, {
            modal:true, detail:`${workspace.displayName} · ${sourceId}\n${sourcePath}\n将删除本地对象目录、历史基线及索引。需要保留的修改请先导出。谷神平台不受影响。`,
        }, confirm);
        if (choice !== confirm) return;
        await checkScope();
        await request('excluded-discard', {sourceHash});
        await refresh();
        return vscode.window.showInformationMessage(`已清理本地失效记录：${name}`);
    }
    const page = record.sourceType === 'page';
    if (picked.action === 'export') {
        const uri = await vscode.window.showSaveDialog({title:'导出本地修改', saveLabel:'导出',
            defaultUri:vscode.Uri.file(path.join(path.dirname(workspace.root),
                path.basename(sourceId).replace(/[^\w.-]/g, '_') + (page ? '.json' : '.vm')))});
        if (!uri) return;
        if (uri.scheme !== 'file') throw new Error('请选择本地文件');
        const parent = await fs.realpath(path.dirname(uri.fsPath));
        const relative = path.relative(await fs.realpath(workspace.root), parent);
        if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
            throw new Error('请导出到当前项目目录以外的位置');
        await checkScope();
        const snapshot = await request('excluded-read', {sourceHash, export:true});
        await fs.writeFile(uri.fsPath, Buffer.from(snapshot.bytes, 'base64'), {flag:'wx'});
        return vscode.window.showInformationMessage(`已导出本地源码：${uri.fsPath}`);
    }
    const snapshot = await request('excluded-read', {sourceHash});
    const file = page ? 'raw.json' : 'source.gss';
    if (picked.action === 'view') return diffEditor.openSnapshot(snapshot.content, file);
    if (snapshot.baseContent == null) throw new Error('历史基线已不可用，请刷新后查看本地源码');
    return diffEditor.show(snapshot.baseContent, snapshot.content, {
        beforeName:'baseline-' + file, afterName:'local-' + file, title:`${name} · 历史基线 ↔ 本地源码`,
    });
}

module.exports = {handleExcludedSource};
