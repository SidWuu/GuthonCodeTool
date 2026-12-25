const assert = require('node:assert/strict');
const test = require('node:test');
const { withOperationProgress } = require('../src/operation-progress');

test('Nexus reports progress without a native progress bar and releases it on success or failure', async () => {
    const items = [];
    const vscode = {
        StatusBarAlignment: { Left: 1 },
        window: {
            withProgress: () => assert.fail('native progress starts the IDE sound scheduler'),
            createStatusBarItem() {
                const item = {
                    show() { this.visible = true; },
                    dispose() { this.visible = false; }
                };
                items.push(item);
                return item;
            }
        }
    };
    const result = await withOperationProgress(vscode, { title: '更新源码' }, async progress => {
        assert.equal(items[0].visible, true);
        progress.report({ message: '已处理 80 个对象' });
        assert.match(items[0].text, /更新源码 · 已处理 80 个对象/);
        return '完成';
    });
    assert.equal(result, '完成');
    assert.equal(items[0].visible, false);
    await assert.rejects(withOperationProgress(vscode, { title: '同步资料' }, async () => {
        throw new Error('同步失败');
    }), /同步失败/);
    assert.equal(items[1].visible, false);
});

test('clicking the reindex status requests cancellation and the status remains until the command settles', async () => {
    let click;
    let commandDisposed = false;
    const status = { show() { this.visible = true; }, dispose() { this.visible = false; } };
    const vscode = {
        StatusBarAlignment: { Left: 1 },
        window: { createStatusBarItem: () => status },
        commands: {
            registerCommand(id, handler) {
                click = handler;
                return { dispose: () => { commandDisposed = true; } };
            }
        },
        CancellationTokenSource: class {
            token = { isCancellationRequested: false };
            cancel() { this.token.isCancellationRequested = true; }
            dispose() { this.token.disposed = true; }
        }
    };
    let token;
    const pending = withOperationProgress(vscode, { title: '重建索引', cancellable: true }, async (_progress, currentToken) => {
        token = currentToken;
        assert.match(status.text, /重建索引 · 点击取消/);
        click();
        assert.equal(token.isCancellationRequested, true);
        assert.equal(status.command, undefined);
        assert.equal(status.visible, true);
        assert.match(status.text, /正在取消/);
        return '已取消';
    });
    assert.equal(await pending, '已取消');
    assert.equal(commandDisposed, true);
    assert.equal(token.disposed, true);
    assert.equal(status.visible, false);
});
