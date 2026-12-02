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
    REMOTE_VERIFIED_LOCAL_CONFLICT: '本地冲突',
    REMOTE_VERIFIED_LOCAL_PENDING: '本地待同步',
};

const completion = value => value === true ? '完成' : value === false ? '未完成' : '未返回';
const resultError = error => [error.code, error.message].filter(Boolean).join(' · ');

function receiptLines({ operationId, stage, complete }) {
    const lines = [];
    if (operationId) lines.push(`操作编号：${operationId}`);
    if (typeof complete === 'boolean') lines.push(`总体结果：${completion(complete)}${stage ? `（${stage}）` : ''}`);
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
        const label = item.localConflicts?.length ? '本地冲突' : pending ? '待核对' : UPLOAD_FILE_LABELS[item.stage] || item.stage;
        counts.set(label, (counts.get(label) || 0) + 1);
        if (rows.length === 1 || !UPLOAD_DONE.has(item.stage) || item.localConflicts?.length) {
            details.push([item.path, label, pending && item.stage !== 'UNKNOWN' && item.stage, item.code, item.message]
                .filter(Boolean).join(' · '));
        }
    }
    const lines = receiptLines(result);
    if (counts.size) lines.push([...counts].map(([label, count]) => `${label} ${count} 项`).join(' · '));
    lines.push(...limitedResultLines(details, line => line));
    const normalized = results.filter(item => item.stage === 'REMOTE_READBACK_VERIFIED' && item.sourceNormalized).length;
    if (normalized) lines.push(`平台规范化并同步到本地 ${normalized} 项`);
    if (counts.has('待核对')) lines.push('请按原操作编号回读核对，避免重复上传');
    if (result.mutationRetried === false) lines.push('本次仅核对原上传');
    lines.push('平台最终提交：未执行');
    return lines;
}

function needsUploadVerification(item) {
    return ['upload', 'module-upload'].includes(item.kind) && [item, ...(item.results || [])].some(row =>
        UPLOAD_UNVERIFIED_STAGES.has(row.stage) || item.kind === 'module-upload' && row.stage === 'PREPARED');
}

module.exports = { UPLOAD_DONE, receiptLines, sourceSyncLines, scopeReportLines, uploadResultLines, needsUploadVerification, resultError };
