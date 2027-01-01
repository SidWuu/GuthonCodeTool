'use strict';

const {repositoryUrl} = require('../onboarding-team');

function entryForm(model, escape) {
  const setup = model.kind === 'initialize';
  const title = setup ? '初始化开发目录' : '添加项目';
  const fields = setup ? `
    <dl>${[['开发目录',model.root],['数据目录',model.home],['运行入口',model.runtime]].map(([label,value])=>
      `<div><dt>${label}</dt><dd>${escape(value)}</dd></div>`).join('')}</dl>
    <label for="team-source">团队仓库地址</label>
    <input id="team-source" name="source" type="text" value="${escape(model.source || '')}" placeholder="团队提供的 Git 地址" ${model.source?'readonly':''} required>
    ${model.allowLocal ? '<label class="remember"><input name="local" type="checkbox">仅初始化本地工具，稍后接入团队规范</label>' : ''}
    <p class="provider-notice" id="team-note">将同步团队规范、Linter 和 Git 提交检查。</p>`
    : `
    <label for="project-name">项目名称</label>
    <input id="project-name" name="name" type="text" placeholder="同时用作本地目录名" autocomplete="off" required>
    <label for="project-mode">同步方式</label>
    <select id="project-mode" name="sourceMode" required>
      <option value="">请选择同步方式</option>
      ${model.modes.map(mode=>`<option value="${escape(mode.sourceMode)}">${escape(mode.label)} · ${escape(mode.description)}</option>`).join('')}
    </select>
    <p class="provider-notice">已有同名文件夹时会先检查目录归属。创建后仍需登录并选择同步范围。</p>`;
  return `<section class="project-card login-card entry-card">
    <h2>${title}</h2>
    <form id="project-entry" data-form="${escape(model.id)}">
      ${fields}
      <div class="primary-actions single-action">
        <button type="submit" value="continue">${setup?'初始化并添加项目':'创建并在本窗口继续'}</button>
        <button type="submit" value="save" class="secondary">${setup?'仅初始化':'仅创建'}</button>
        <button type="button" id="entry-cancel" class="secondary">取消</button>
      </div>
    </form>
  </section>`;
}

function entryResult(model, message) {
  const proceed = message.intent === 'continue';
  if (!proceed && message.intent !== 'save') throw new Error('请选择操作');
  if (model.kind === 'initialize') {
    if (message.local === true) {
      if (!model.allowLocal) throw new Error('此目录需要团队规范');
      return {local:true, proceed};
    }
    const source = model.source || (typeof message.source==='string' && message.source.trim());
    if (!source) throw new Error('请输入团队仓库地址');
    repositoryUrl(source);
    return {source, proceed};
  }
  const name = typeof message.name==='string' && message.name.trim();
  if (!name || /[\\/:*?"<>|\x00-\x1f\x7f]|\.$/.test(name)) throw new Error('请输入有效的项目目录名');
  if (!model.modes.some(mode=>mode.sourceMode===message.sourceMode)) throw new Error('请选择当前后端支持的同步方式');
  return {name, sourceMode:message.sourceMode, proceed};
}

module.exports = {entryForm, entryResult};
