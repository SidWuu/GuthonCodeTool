'use strict';

// Keep VS Code's filtering, keyboard and multi-selection behavior. Enter always
// saves without contacting the source again. Download requires its own button.
async function pickScope(vscode, items, options, canUpdate) {
  const {window, ThemeIcon} = vscode;
  if (!canUpdate || !window.createQuickPick || !ThemeIcon) {
    const selected = await window.showQuickPick(items, {...options, canPickMany:true});
    return selected && {selected, update:false};
  }
  const picker = window.createQuickPick();
  const save = {iconPath:new ThemeIcon('save'), tooltip:'仅保存范围'};
  const download = {iconPath:new ThemeIcon('cloud-download'), tooltip:'保存并更新源码'};
  picker.canSelectMany = true;
  picker.title = options.title + '　回车仅保存 · 右上角下载按钮保存并更新';
  picker.placeholder = options.placeHolder || '输入名称搜索，勾选本次同步范围';
  picker.matchOnDescription = true;
  picker.matchOnDetail = true;
  picker.items = items;
  picker.selectedItems = items.filter(item => item.picked);
  picker.buttons = [save,download];
  try {
    return await new Promise(resolve => {
      const accept = update => resolve({selected:[...picker.selectedItems],update});
      picker.onDidAccept(() => accept(false));
      picker.onDidTriggerButton(button => {
        if (button === save || button === download) accept(button === download);
      });
      picker.onDidHide(() => resolve());
      picker.show();
    });
  } finally {
    picker.dispose();
  }
}

module.exports = {pickScope};
