const { limitedResultLines } = require('../output-logging');

const UPLOAD_UNVERIFIED_STAGES = new Set([
    'UNKNOWN', 'REMOTE_REQUEST_STARTED', 'REMOTE_ACKNOWLEDGED', 'SAVE_REQUEST_STARTED', 'CHECKOUT_REQUEST_STARTED',
]);
const UPLOAD_DONE = new Set(['REMOTE_READBACK_VERIFIED', 'ALREADY_REMOTE', 'UNCHANGED']);
const UPLOAD_FILE_LABELS = {
    REMOTE_READBACK_VERIFIED: '已回读',
    ALREADY_REMOTE: '无需上传',
    UNCHANGED: '无需上传',
    FAILED: '失败',
    NOT_PERFORMED: '未执行',
    FIRST_SAVE_READY: '可首次保存',
    CONFIRMED_NOT_SAVED: '核实未保存',
    REMOTE_VERIFIED_LOCAL_CONFLICT: '本地冲突',
    REMOTE_VERIFIED_LOCAL_PENDING: '本地待同步',
};

const completion = value => value === true ? '完成' : value === false ? '未完成' : '未返回';
const resultError = error => [error.code, error.message].filter(Boolean).join(' · ');

function receiptLines({ operationId, stage, complete, index }) {
    const lines = [];
    if (operationId) lines.push(`操作编号：${operationId}`);
    if (stage === 'REMOTE_READBACK_VERIFIED' && index?.complete === false) lines.push('上传已核验，本地索引待处理');
    else if (typeof complete === 'boolean') lines.push(`总体结果：${completion(complete)}${stage ? `（${stage}）` : ''}`);
    else if (stage) lines.push(`状态：${stage}`);
    return lines;
}

function publicationLines(publication, index) {
    const lines = [];
    if (publication) {
        const counts = [
            ['更新', publication.updated], ['保留', publication.preserved],
            ['删除', publication.deleted], ['冲突', publication.conflicts],
        ].filter(([, files]) => Array.isArray(files));
        if (counts.length) lines.push(counts.map(([label, files]) => `${label} ${files.length} 个`).join('，'));
        if (Number.isInteger(publication.downloadedParameters)) {
            lines.push(`模块参数 ${publication.downloadedParameters} 项，同步 ${publication.downloadedFiles} 个文件`);
        }
        if (Number.isInteger(publication.registeredReferences)) lines.push(`登记参考资料 ${publication.registeredReferences} 份`);
        if (publication.preservedLocalReferences?.length) {
            lines.push('保留的本地参考资料', ...limitedResultLines(publication.preservedLocalReferences, path => path));
        }
        if (publication.uploadRecovery?.length) {
            lines.push('先前 PAGE 上传回读', ...limitedResultLines(publication.uploadRecovery, item => [
                item.path, item.stage === 'REMOTE_READBACK_VERIFIED' ? '已确认保存并更新基线' : '仍待核对',
                item.code, item.operationId,
            ].filter(Boolean).join(' · ')));
        }
        if (publication.conflicts?.length) {
            lines.push('文件冲突', ...limitedResultLines(publication.conflicts, item => `${item.path} · ${item.reason}`));
        }
    }
    if (index) {
        const diagnostics = index.diagnosticCount;
        lines.push(`索引结果：${completion(index.complete)}${diagnostics ? ` · 索引诊断数量：${diagnostics}` : ''}`);
        if (diagnostics || index.complete === false) lines.push('诊断详情可在项目源码中查看');
    }
    return lines;
}

function sourceSyncLines(result) {
    const lines = receiptLines(result);
    if (typeof result.downloadComplete === 'boolean') lines.push(`文件拉取与合并：${completion(result.downloadComplete)}`);
    if (result.menuError) lines.push(`菜单更新未完成：${resultError(result.menuError)}`);
    return [...lines, ...publicationLines(result, result.index)];
}

function scopeReportLines(result) {
    const publication = result.publication;
    const index = result.index || publication?.index;
    const lines = [
        ...receiptLines(result),
        `范围设置：${result.settingsSaved === true ? '已保存' : result.settingsSaved === false ? '未保存' : '未返回'}`,
        `平台源码读取：${completion(result.remoteDownloadComplete)} · 本地发布与合并：${completion(result.downloadComplete)}`,
    ];
    if (result.failedStage) lines.push(`失败阶段：${result.failedStage}`);
    if (result.error) lines.push(`错误：${resultError(result.error)}`);
    if (result.menuError) lines.push(`菜单更新未完成：${resultError(result.menuError)}`);
    if (result.publicationState && result.complete !== true) lines.push(`源码发布：${result.publicationState}`);
    const publicationId = publication?.operationId || result.publicationOperationId;
    if (publicationId && publicationId !== result.operationId) lines.push(`发布操作编号：${publicationId}`);
    lines.push(...publicationLines(publication, index));
    if (!index && result.complete === false) lines.push('索引结果：未返回');
    const cleanup = result.cleanup;
    if (cleanup) {
        if (Number.isInteger(cleanup.removedCount)) lines.push(`已清理文件：${cleanup.removedCount} 个`);
        if (cleanup.backupPath) lines.push(`备份位置：${cleanup.backupPath}`);
        if (cleanup.blocked?.length) {
            lines.push('清理受阻', ...limitedResultLines(cleanup.blocked, item => typeof item === 'string' ? item : resultError(item)));
        }
    }
    if (result.complete === false) lines.push('请按操作编号核对操作记录');
    return lines;
}

function uploadResultLines(result, paths = result.paths || []) {
    const results = result.results || [];
    const attempted = new Set(results.map(item => item.path));
    const rows = [
        ...results,
        ...paths.filter(path => !attempted.has(path)).map(path => ({ path, stage: 'NOT_PERFORMED' })),
    ];
    const counts = new Map();
    const details = [];
    for (const item of rows) {
        const pending = UPLOAD_UNVERIFIED_STAGES.has(item.stage) || item.stage === 'PREPARED' || !item.stage;
        const failedFirstSave = item.stage === 'FIRST_SAVE_READY' && item.procedureProtocol === 'native-first';
        const label = failedFirstSave ? '首次保存未完成' : item.localConflicts?.length ? '本地冲突' : pending ? '待核对' : UPLOAD_FILE_LABELS[item.stage] || item.stage;
        counts.set(label, (counts.get(label) || 0) + 1);
        if (rows.length === 1 || !UPLOAD_DONE.has(item.stage) || item.localConflicts?.length) {
            details.push([item.path, label, pending && item.stage !== 'UNKNOWN' && item.stage, item.code,
                item.saveError, item.saveHttpStatus && 'HTTP '+item.saveHttpStatus, item.message]
                .filter(Boolean).join(' · '));
        }
    }
    const lines = receiptLines(result);
    if (counts.size) lines.push([...counts].map(([label, count]) => `${label} ${count} 项`).join(' · '));
    lines.push(...limitedResultLines(details, line => line));
    const normalized = results.filter(item => item.stage === 'REMOTE_READBACK_VERIFIED' && item.sourceNormalized).length;
    if (normalized) lines.push(`平台规范化并同步到本地 ${normalized} 项`);
    if (counts.has('待核对') && result.kind === 'module-upload') {
        lines.push('请核对谷神模块参数的签出人、版本和保存内容。结果未确认时不要重发。');
    } else if (counts.has('待核对')) lines.push(result.mutationRetried === false
      ? '请对照原提交与平台当前内容，核对谷神修改历史。结果未确认时不要重发。'
      : '在「当前项目」点「核对当前修改」，工具会查找对应的上传记录。');
    if (counts.has('可首次保存')) lines.push('原操作未重发。核对差异并确认后，仅保存所选函数。');
    if (counts.has('未执行')) lines.push('未执行的文件没有发送，可在本地修改中单独选择和审阅。');
    if (counts.has('本地待同步')) lines.push('平台已回读，按原操作编号同步本地，切勿重新上传');
    if (result.index?.complete === false) lines.push('已回读的文件无需再上传。请在“项目源码”中点击索引提示查看处理方法。');
    if (result.checkedAfterSave) lines.push('已自动核对本次保存，未重发');
    else if (result.mutationRetried === false) lines.push('本次仅核对原上传');
    lines.push('平台最终提交：未执行');
    return lines;
}

module.exports = { UPLOAD_DONE, receiptLines, sourceSyncLines, scopeReportLines, uploadResultLines, resultError };
