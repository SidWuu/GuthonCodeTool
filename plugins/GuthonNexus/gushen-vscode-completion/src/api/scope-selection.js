'use strict';
const {pickScope} = require('../scope-picker');

function scopeItems(form) {
    const current = form?.pendingScope ?? form?.settings;
    if (typeof form?.scopeRevision !== 'string' || !form.scopeRevision.trim() || !Array.isArray(form.systems) ||
        (form.dataSources !== undefined && !Array.isArray(form.dataSources)) || !Array.isArray(current?.systemIds) ||
        !Array.isArray(current.dataSourceIds) || typeof current.allSystems !== 'boolean') {
        throw new Error('无法核对同步范围和版本，请检查配套后端');
    }
    const {systems, dataSources = []} = form;
    const selected = new Set(current.systemIds);
    const items = [{label: '全部子系统', description: '明确选择后才拉取全部', all: true, picked: current.allSystems}];
    const ids = new Set();
    for (const {systemId, systemName, dataSourceId} of systems) {
        if (!systemId || ids.has(systemId)) throw new Error('平台子系统身份缺失或重复，未改变范围');
        ids.add(systemId);
        items.push({label: systemName || systemId, systemId, picked: selected.has(systemId),
            description: [systemId, dataSourceId && `关联 ${dataSourceId}`].filter(Boolean).join(' · ')});
    }
    for (const id of selected) {
        if (!ids.has(id)) items.push({label:id,systemId:id,picked:true,missing:true,description:'当前目录不可用，退出需另行确认'});
    }
    // Keep explicit inclusion even if the very same source is linked to a selected system.
    const explicit = new Set(current.dataSourceIds);
    const names = new Map(dataSources.map(row=>[row.dataSourceId,row.dataSourceName]));
    for (const id of new Set([...explicit, ...names.keys()])) {
        if (id) items.push({label:`共享数据源 · ${names.get(id) || id}`,dataSourceId:id,picked:explicit.has(id),
            description:`${id} · 单独保留，独立于子系统关联`});
    }
    return items;
}

function scopeRequest(form, selected) {
    if (selected.some(item=>item.missing)) throw new Error('已选子系统不在当前目录，请核对后重新选择');
    const allSystems = selected.some(item=>item.all);
    const systemIds = selected.filter(item=>item.systemId).map(item=>item.systemId);
    if (allSystems && systemIds.length) throw new Error('全部子系统不能与指定子系统同时选择');
    if (!allSystems && !systemIds.length) throw new Error('请至少选择一个子系统');
    const dataSourceIds = selected.filter(item=>item.dataSourceId).map(item=>item.dataSourceId);
    const wanted = new Set(systemIds);
    const associations = Object.fromEntries(form.systems.filter(s=>allSystems || wanted.has(s.systemId))
        .map(s=>[s.systemId,s.dataSourceId || '']));
    if (!Object.values(associations).some(Boolean) && !dataSourceIds.length) {
        throw new Error('所选子系统缺少数据源关联，请先核对平台配置或明确选择共享数据源');
    }
    return {allSystems,systemIds,dataSourceIds,associations,expectedRevision:form.scopeRevision};
}

async function selectScope({vscode, key, run, onUpdated, update}) {
    const form = await run(key,'systems',{forScope:true});
    const items = scopeItems(form);
    const choice = await pickScope(vscode, items, {
        title: form.pendingScope ? '调整待更新范围' : '选择同步范围',
        placeHolder:'子系统自动带入关联数据源，单独勾选的共享数据源始终保留',
    }, !!update);
    if (!choice) return;
    if (choice.selected.some(item=>!items.includes(item))) throw new Error('请选择当前目录中的同步范围');
    const request = scopeRequest(form, choice.selected);
    let result = await run(key,'scope-save',request);
    if (result.requiresConfirmation) {
        const paths = result.excludedPaths || [];
        const detail = [
            `项目 ${key}`,
            result.restoreCurrent && '将取消当前待更新选择，恢复生效范围。',
            result.removedSystems?.length && `退出子系统　${result.removedSystems.join('、')}`,
            result.changedSystems?.length && `关联发生变化　${result.changedSystems.join('、')}`,
            result.removedDataSourceIds?.length && `取消单独保留　${result.removedDataSourceIds.join('、')}`,
            result.excludeProjectFiles && '将移出项目资料',
            paths.length && `更新时将移出 ${paths.length} 项。现有文件先备份到本次操作记录的 cleanup 目录。`,
            ...paths,
        ].filter(Boolean).join('\n');
        const answer = await vscode.window.showWarningMessage('确认更改同步范围？',{modal:true,detail},'确认范围');
        if (answer !== '确认范围') return;
        result = await run(key,'scope-save',{...request,impactHash:result.impactHash});
    }
    if (choice.update) {
        if (!result.scopeRevision || result.requiresConfirmation) throw new Error('没有取得已确认的范围版本，请重新核对范围');
        try {
            return await update(result.scopeRevision);
        } finally {
            onUpdated?.();
        }
    }
    if (result.changed) {
        onUpdated?.();
        await vscode.window.showInformationMessage(result.pendingScope
            ? '同步范围已保存。点击“更新源码”后开始拉取并更新索引。' : '已恢复当前生效范围。');
    }
    return result;
}

module.exports = {selectScope};
