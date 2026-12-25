const { randomUUID } = require('node:crypto');

class ReadonlyDiffEditor {
  constructor(vscode, scheme) {
    this.vscode = vscode;
    this.scheme = scheme;
    this.documents = new Map();
    this.registration = vscode.workspace?.registerTextDocumentContentProvider?.(scheme, this);
    this.closeListener = vscode.workspace?.onDidCloseTextDocument?.(document => {
      if (document.uri.scheme === scheme) this.documents.delete(document.uri.path);
    });
  }

  provideTextDocumentContent(uri) {
    const snapshot = this.documents.get(uri.path);
    if (!snapshot) throw new Error('差异快照已关闭，请重新比较');
    return snapshot.content;
  }

  contextFor(uri) {
    return uri?.scheme === this.scheme ? this.documents.get(uri.path)?.context : undefined;
  }

    async openSnapshot(content, filename) {
        const uri = this.vscode.Uri.from({scheme:this.scheme, path:`/${randomUUID()}/${filename}`});
        this.documents.set(uri.path, {content});
        try {
            return await this.vscode.window.showTextDocument(uri);
        } catch (error) {
            this.documents.delete(uri.path);
            throw error;
        }
    }

  async show(before, after, { beforeName, afterName, title, editorOptions, rightUri, context }) {
    if (!this.registration) throw new Error('只读差异文档不可用');
    const id = randomUUID();
    const left = this.vscode.Uri.from({ scheme: this.scheme, path: `/${id}/${beforeName}` });
    const right = rightUri || this.vscode.Uri.from({ scheme: this.scheme, path: `/${id}/${afterName}` });
    this.documents.set(left.path, {content:before, context});
    if (!rightUri) this.documents.set(right.path, {content:after, context});
    try {
      await this.vscode.commands.executeCommand('vscode.diff', left, right, title, editorOptions);
    } catch (error) {
      this.documents.delete(left.path);
      if (!rightUri) this.documents.delete(right.path);
      throw error;
    }
  }

  dispose() {
    this.closeListener?.dispose();
    this.registration?.dispose();
    this.documents.clear();
  }
}

module.exports = { ReadonlyDiffEditor };
