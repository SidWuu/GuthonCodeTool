const test = require('node:test');
const assert = require('node:assert/strict');
const {cardModel, projectCardHtml, ProjectCardProvider} = require('../src/api/project-card');
const {projectSourceHandler} = require('../src/api/project-actions');
const {ApiSourceUI} = require('../src/api/source-ui');
const {ModuleParameterEditor} = require('../src/api/module-parameter-editor');
const {contextCommands} = require('../src/view-tree');
const {ProjectOverview} = require('../src/project-overview');

const status = {settings:{serverUrl:'https://example.test', systemIds:['S']},
    summary:{changedCount:1, uploadableCount:1}, changedCount:1};
function project(sourceMode, enabled) {
    return {workspaceKey:'projects.' + sourceMode, sourceMode, executionReady:true,
        sourceUpload:enabled === undefined ? undefined : {enabled, origin:sourceMode==='database'?'https://example.test':''},
        checkoutLayout:'manifest-working-copies', capabilities:{'svn.platform_save':true}};
}
const vscode = {TreeItem:class {}, TreeItemCollapsibleState:{None:0}, EventEmitter:class {}};

for (const mode of ['api','svn','database']) {
    test(mode + ' cards, overview and direct commands agree on disabled, unknown and enabled permissions', async () => {
        const calls=[], errors=[];
        const view=new ProjectOverview({vscode});
        for (const enabled of [false,undefined,true]) {
            const workspace=project(mode,enabled);
            const model=cardModel(workspace,status);
            const html=projectCardHtml(model);
            assert.equal(model.canUpload,enabled===true);
            if (enabled!==true) {
                assert.match(html,/data-action="upload"[^>]*disabled/);
                assert.match(html,enabled===false ? /上传已关闭/ : /上传权限待检查/);
                assert.match(html,/data-action="uploadSettings"/);
            }
            const row={kind:'project',key:workspace.workspaceKey,workspace};
            const commands=contextCommands('gushenCompletion.projectOverview',view.getTreeItem(row).contextValue,vscode);
            assert.equal(commands.some(item=>item.command.endsWith('uploadOverviewProjectSource')), enabled===true);
            assert.equal(commands.filter(item=>/updateOverviewProjectSource|deleteWorkspace/.test(item.command)).length,2);
            const handler=projectSourceHandler({vscode:{commands:{executeCommand:(...args)=>calls.push(args)},
                window:{showErrorMessage:message=>errors.push(message)}},selectWorkspace:async()=>workspace,legacyAction:'upload',
                onLegacyAction:(...args)=>calls.push(args),apiCommand:'uploadApiSource',fromOverview:true});
            await handler(row);
            assert.equal(calls.length,enabled===true?1:0);
        }
        assert.equal(errors.length,2);
    });
}

test('a DATABASE uploader needs its platform origin, a pending readback never hides unrelated changes',()=>{
    const database=project('database',true);
    database.sourceUpload.origin='';
    assert.equal(cardModel(database,status).canUpload,false);
    const workspace=project('api',true);
    const checking=cardModel(workspace,{...status,summaryComplete:false});
    assert.equal(checking.canUpload,false);
    assert.match(projectCardHtml(checking),/修改待检查/);
    const clean=cardModel(workspace,{...status,summary:{changedCount:0,uploadableCount:0}});
    assert.match(projectCardHtml(clean),/无可上传修改/);
    const waiting=cardModel(workspace,{...status,unverifiedUploadCount:1});
    assert.equal(waiting.canUpload,true);
    assert.match(projectCardHtml(waiting),/待回读 1/);
});

test('disabled card rejects injected upload and never routes a settings click to a different project',async t=>{
    const calls=[],workspace=project('api',false);
    let receive;
    const provider=new ProjectCardProvider({vscode:{commands:{executeCommand:(...args)=>calls.push(args)}},
        context:{extensionPath:require('node:path').resolve(__dirname,'..')},getWorkspaces:async()=>[workspace],
        api:{readProjectSummary:async()=>status,run:async()=>({authenticated:true})}});
    t.after(()=>provider.dispose());
    provider.resolveWebviewView({webview:{onDidReceiveMessage:fn=>{receive=fn;return {dispose(){}};}}});
    await provider.refresh();
    await receive({workspaceKey:workspace.workspaceKey,action:'upload'});
    await receive({workspaceKey:'projects.other',action:'uploadSettings'});
    assert.equal(calls.length,0);
    await receive({workspaceKey:workspace.workspaceKey,action:'uploadSettings'});
    assert.deepEqual(calls,[['gushenCompletion.configureSourceUpload',workspace.workspaceKey]]);
});

test('API direct and module actions with unknown permission do not run preflight',async t=>{
    const calls=[],run=async(...args)=>{calls.push(args);return {files:[]};};
    const ui=new ApiSourceUI({vscode:{},run});
    t.after(()=>ui.dispose());
    ui.syncWorkspaces([project('api')]);
    await assert.rejects(ui.upload('projects.api'),/上传权限待检查/);
    await assert.rejects(new ModuleParameterEditor({ui,run}).upload('projects.api'),/上传权限待检查/);
    assert.deepEqual(calls,[]);
});

test('SCM write actions follow current workspace context without hiding recovery and read actions',()=>{
    const menus = require('../package.json').contributes.menus;
    const uploads=Object.entries(menus).filter(([name])=>name.startsWith('scm/')).flatMap(([,rows])=>rows)
        .filter(item=>/\.(upload|saveSvnToGuthon|saveSelectedSvnNexusChanges)/.test(item.command));
    assert.ok(uploads.length>=9);
    for(const item of uploads) assert.match(item.when,/gushenCompletion\.currentSourceUploadEnabled/);
    for(const item of Object.values(menus).flat().filter(item=>item.command?.endsWith('verifyApiUpload')))
        assert.doesNotMatch(item.when||'',/currentSourceUploadEnabled/);
});
