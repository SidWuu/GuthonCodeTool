const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {handleExcludedSource} = require('../src/database-excluded');
const {DatabaseScm, changeState} = require('../src/database-scm');
const {contextCommands} = require('../src/view-tree');

const record = {sourceType:'page', sourceId:'PG', sourcePath:'sys/page/a/raw.json',
    sourceHash:'saved', outOfScope:true, trustedBaseline:true};

test('excluded sources lose staging and offer a dedicated menu for both object types', () => {
    const vscode = {Uri:{from:uri => uri}};
    const scm = new DatabaseScm(vscode);
    const scope = {workspace:{workspaceKey:'projects.fixture'}, control:{}, group:{}, stagedGroup:{},
        staged:new Map([[record.sourcePath, record]])};
    scm.render(scope, [record]);
    assert.equal(scope.staged.size, 0);
    assert.equal(scope.group.resourceStates[0].contextValue, 'guthonDatabase.excluded');
    assert.equal(changeState(record), '已移出同步范围');
    for (const type of ['Page','Procedure']) {
        const menu = contextCommands('gushenCompletion.sourceView', 'guthonDatabase' + type + '.excluded', vscode);
        assert.deepEqual(menu.map(item => item.label), ['处理已移出同步范围的源码']);
    }
});

test('excluded source view, comparison, export and confirmed cleanup use the selected saved version', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-excluded-'));
    t.after(() => fs.rm(dir, {recursive:true, force:true}));
    const root = path.join(dir, 'project');
    await fs.mkdir(root);
    const bytes = Buffer.from('local\r\n');
    let selected, confirm, output = path.join(dir, 'draft.json');
    const calls = [];
    const window = {
        showQuickPick(items) { return items.find(item => item.action === selected); },
        showSaveDialog() { return {scheme:'file', fsPath:output}; },
        showWarningMessage(message, options, label) {
            assert.ok(options.modal && options.detail.includes(record.sourcePath));
            return confirm ? label : undefined;
        },
        showInformationMessage() {},
    };
    const run = action => {
        selected = action;
        return handleExcludedSource({
            workspace:{root}, record, vscode:{window, Uri:{file:value => value}},
            checkScope() {}, configure() { calls.push('scope'); }, refresh() { calls.push('refresh'); },
            diffEditor:{openSnapshot(text) { calls.push(text); }, show(a,b) { calls.push([a,b]); }},
            request(operation, input) {
                assert.equal(input.sourceHash, 'saved');
                if (operation === 'excluded-discard') return calls.push('discard');
                assert.equal(operation, 'excluded-read');
                return input.export ? {bytes:bytes.toString('base64')} : {content:'local', baseContent:'base'};
            },
        });
    };
    await run('view');
    await run('diff');
    await run('scope');
    await run('export');
    assert.deepEqual(await fs.readFile(output), bytes);
    await assert.rejects(run('export'), {code:'EEXIST'});
    output = path.join(root, 'draft.json');
    await assert.rejects(run('export'), /项目目录以外/);
    await run('discard');
    assert.deepEqual(calls, ['local', ['base','local'], 'scope']);
    confirm = true;
    await run('discard');
    assert.deepEqual(calls.slice(-2), ['discard', 'refresh']);
});

test('DATABASE local changes route excluded records to cleanup without platform preview', async t => {
    const {registerLegacyProjects} = require('../src/legacy-project');
    const workspace = {workspaceKey:'projects.fixture', sourceMode:'database', databaseCheckout:true,
        sourceUpload:{enabled:true,origin:'https://example.test'},
        root:'/fixture/project', checkoutPath:'/fixture/project/checkout', displayName:'Fixture'};
    const subscriptions = [], calls = [];
    const legacy = registerLegacyProjects({
        context:{subscriptions}, getSelected:async () => workspace, getWorkspaces:async () => [workspace],
        getTool:() => ({toolHome:'/fixture'}), sourceTree:{refresh() {}},
        vscode:{
            EventEmitter:class {event = () => ({dispose() {}}); fire() {} dispose() {}},
            workspace:{textDocuments:[]}, window:{
                showQuickPick(items) {
                    if (items[0].record) {
                        assert.equal(items[0].description, '已移出同步范围');
                        return items[0];
                    }
                    assert.ok(!items.some(item => item.action === 'diff'));
                    return items.find(item => item.action === 'discard');
                },
                showWarningMessage:(_message, _options, confirm) => confirm,
                showInformationMessage() {}, showErrorMessage:assert.fail,
            },
        },
        processClient:{async request(_tool, command, [action], key, input) {
            assert.equal(command, 'legacy-source');
            assert.equal(key, workspace.workspaceKey);
            calls.push(action);
            if (action === 'review-workcopies') return {ok:true, items:[{...record, recordId:17, trustedBaseline:false}]};
            assert.equal(action, 'excluded-discard');
            assert.equal(input.recordId, 17);
            assert.equal(input.sourceHash, record.sourceHash);
            return {ok:true, state:'DISCARDED'};
        }},
    });
    t.after(() => subscriptions.forEach(item => item.dispose()));
    await legacy.action(workspace, 'upload');
    await legacy.action(workspace, 'changes');
    assert.deepEqual(calls, ['review-workcopies','review-workcopies','review-workcopies','excluded-discard']);
});
