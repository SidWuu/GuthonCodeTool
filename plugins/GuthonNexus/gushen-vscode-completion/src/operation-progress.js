const { randomUUID } = require('node:crypto');

// Native progress bars schedule a looping IDE sound. Status bar items provide
// progress and cancellation without starting that scheduler.
async function withOperationProgress(vscode, { title, cancellable = false }, task) {
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
    const cancellation = cancellable ? new vscode.CancellationTokenSource() : undefined;
    let cancelCommand;
    let message = '';
    function render() {
        const text = message ? `${title} · ${message}` : title;
        const action = cancellation
            ? cancellation.token.isCancellationRequested ? '正在取消' : '点击取消'
            : '';
        status.text = `$(loading~spin) ${text}${action ? ` · ${action}` : ''}`;
        status.tooltip = action ? `${text}\n${action}` : text;
    }
    try {
        if (cancellation) {
            const command = `gushenCompletion.cancelOperation.${randomUUID()}`;
            cancelCommand = vscode.commands.registerCommand(command, () => {
                cancellation.cancel();
                status.command = undefined;
                render();
            });
            status.command = command;
        }
        status.name = 'Guthon Nexus 操作进度';
        render();
        status.show();
        return await task({ report(update) { message = update.message; render(); } }, cancellation?.token);
    } finally {
        cancelCommand?.dispose();
        cancellation?.dispose();
        status.dispose();
    }
}

module.exports = { withOperationProgress };
