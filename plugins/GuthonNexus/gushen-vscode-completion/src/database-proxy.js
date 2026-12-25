async function editProfile(window, profile = {}) {
  const input = (title, value, options = {}) => window.showInputBox({
    title:'SOCKS5 · ' + title, value, ignoreFocusOut:true, ...options,
  });
  const name = await input('代理名称', profile.name, {placeHolder:'公司内网'});
  if (!name?.trim()) return;
  const host = await input('代理主机', profile.host || '127.0.0.1', {prompt:'填写 IP 或域名，不含协议和端口'});
  if (!host?.trim()) return;
  const port = await input('代理端口', String(profile.port || 1080), {
    validateInput:value => /^\d+$/.test(value) && +value > 0 && +value <= 65535 ? undefined : '请输入 1 到 65535 的端口',
  });
  if (!port) return;
  const username = await input('代理用户名', profile.username, {prompt:'无需认证时留空'});
  if (username === undefined) return;
  const same = host.trim() === profile.host && +port === profile.port && username.trim() === profile.username;
  const password = username.trim() ? await input('代理密码', '', {password:true,
    prompt:same ? '留空沿用已有密码' : '密码保存到系统凭据库'}) : '';
  if (password === undefined) return;
  return {action:'proxy-save', id:profile.id || '', name:name.trim(), host:host.trim(), port:+port,
    username:username.trim(), password};
}

async function configureDatabaseProxy(window, workspace, request) {
  let state = await request({action:'proxy-list'});
  while (true) {
    const profiles = state.profiles.map(profile => ({label:profile.name,
      description:profile.host + ':' + profile.port, detail:profile.usage + ' 个项目使用', profile}));
    if (workspace) {
      const items = [{label:'直连', id:''}, ...profiles.map(item => ({...item, id:item.profile.id}))];
      const pick = await window.showQuickPick([
        ...items.map(item => ({...item, label:(item.id === state.selected ? '$(check) ' : '') + item.label})),
        {label:'$(settings-gear) 管理全局 SOCKS5 代理', manage:true},
      ], {title:workspace.displayName + ' · 数据库代理', placeHolder:'应用于本项目的源码数据库和内置数据库排查'});
      if (!pick) return;
      if (pick.manage) {
        await configureDatabaseProxy(window, undefined, request);
        state = await request({action:'proxy-list'});
        continue;
      }
      if (pick.id === state.selected) return;
      await request({action:'proxy-select', revision:state.revision, id:pick.id});
      return window.showInformationMessage(workspace.displayName + ' · 数据库连接已切换为' + (pick.profile?.name || '直连'));
    }
    const item = await window.showQuickPick([...profiles, {label:'$(add) 新增 SOCKS5 代理'}],
      {title:'管理全局 SOCKS5 代理', placeHolder:'选择已有代理可测试、编辑或删除'});
    if (!item) return;
    const profile = item.profile;
    const choice = profile ? await window.showQuickPick(['测试代理连接','编辑','删除'], {title:profile.name}) : '编辑';
    if (!choice) continue;
    let payload;
    if (choice === '测试代理连接') {
      await request({action:'proxy-test', revision:state.revision, id:profile.id});
      void window.showInformationMessage(profile.name + ' · SOCKS5 握手和认证通过，未测试目标数据库');
      continue;
    }
    if (choice === '删除') {
      if (await window.showWarningMessage('删除代理“' + profile.name + '”？', {modal:true}, '删除') !== '删除') continue;
      payload = {action:'proxy-delete', id:profile.id};
    } else {
      payload = await editProfile(window, profile);
      if (!payload) continue;
      if (profile?.usage && await window.showWarningMessage('修改将影响 ' + profile.usage + ' 个项目',
          {modal:true}, '保存') !== '保存') continue;
    }
    state = await request({...payload, revision:state.revision});
  }
}

module.exports = {configureDatabaseProxy};
