const { performance } = require('node:perf_hooks');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

function timestamp(now = new Date()) {
  return [now.getHours(), now.getMinutes(), now.getSeconds()].map(value => String(value).padStart(2, '0')).join(':')
    + `.${String(now.getMilliseconds()).padStart(3, '0')}`;
}

// Buffer partial process chunks so a timestamp is added once per physical line.
function timedOutput(channel) {
  let pending = '';
  const write = (value) => {
    pending += String(value);
    let end;
    while ((end = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, end).replace(/\r$/, '');
      pending = pending.slice(end + 1);
      channel.appendLine(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\]/.test(line) ? line : `[${timestamp()}] ${line}`);
    }
  };
  return {
    append: write,
    appendLine: value => write(`${value ?? ''}\n`),
    showResult(title, lines) {
        if (pending) write('\n');
        channel.appendLine([
            '',
            `──────── ${title} · ${timestamp()} ────────`,
            ...lines.filter(Boolean).map(line => line.replace(/[\r\n]+/g, ' ')),
            '────────────────────────────────────────',
            '',
        ].join('\n'));
        channel.show(true);
    },
    show: (...args) => channel.show(...args),
    dispose: () => channel.dispose(),
  };
}

function openDiagnosticLog(directory, operation, onError) {
    if (!directory) {
        onError('扩展日志目录不可用');
        return null;
    }
    const file = path.join(directory, `${operation}-${randomUUID()}.log`);
    try {
        fs.mkdirSync(directory, {recursive:true, mode:0o700});
        fs.writeFileSync(file, '', {flag:'wx', mode:0o600});
    } catch (error) {
        onError(error.code || error.message);
        return null;
    }
    let failed = false;
    const append = value => {
        if (failed) return;
        try {
            fs.appendFileSync(file, value, 'utf8');
        } catch (error) {
            failed = true;
            onError(error.code || error.message);
        }
    };
    return {url:pathToFileURL(file).href, append, appendLine:value => append(`[${timestamp()}] ${value}\n`)};
}

function limitedResultLines(items, format) {
    const lines = items.slice(0, 10).map(item => `  ${format(item)}`);
    if (items.length > lines.length) lines.push(`  … 另有 ${items.length - lines.length} 项`);
    return lines;
}

function operationTimer() {
  const started = performance.now();
  return () => {
    const elapsed = Math.max(0, Math.round(performance.now() - started));
    const hours = Math.floor(elapsed / 3600000);
    const minutes = Math.floor(elapsed / 60000) % 60;
    const seconds = Math.floor(elapsed / 1000) % 60;
    return `${[hours, minutes, seconds].map(value => String(value).padStart(2, '0')).join(':')}.${String(elapsed % 1000).padStart(3, '0')}`;
  };
}

function indexResultSummary(command, result) {
  if (!['api','reindex'].includes(command)) return undefined;
  let payload = result;
  if (typeof result?.stdout === 'string') {
    try { payload = JSON.parse(result.stdout); } catch { return undefined; }
  }
  const index=payload?.index || (command==='reindex' ? payload : undefined);
  if (!index || typeof index !== 'object' || Array.isArray(index) || typeof index.complete !== 'boolean') return undefined;
  const diagnostics=Array.isArray(index.diagnostics) ? index.diagnostics : [];
  return JSON.stringify({ok:payload.ok,workspaceKey:payload.workspaceKey,complete:payload.complete,
    index:{complete:index.complete,objects:index.objects,diagnosticCount:index.diagnosticCount,
      diagnostics:diagnostics.slice(0,10),truncated:!!index.truncated || diagnostics.length>10}},null,2);
}

function databaseSyncProgress(output, details, progress) {
    let pending = '';
    let latestPhase = '';
    let latestActivity = '';
    let sourceResult = '';
    let indexResult = '';
    const recentDiagnostics = [];
    const append = value => {
        details?.append(value);
        const lines = (pending + value).split(/\r?\n/);
        pending = lines.pop();
        let latestMessage;
        for (const line of lines) {
            const message = line.replace(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\] /, '');
            if (/^表结构未导出 · |^\[ToolHost\] (?:请求排队|排队结束)|^(?:\[DATABASE\] )?(?:警告|错误)[：:]/.test(message)) {
                output.appendLine(line);
                continue;
            }
            if (!message.startsWith('[DATABASE] ')) {
                const diagnostic = message.trim();
                if (diagnostic && !/^(?:\{|\[\s*[\[{"\]\d-]|表结构导出 · 跳过 )/.test(diagnostic)) {
                    recentDiagnostics.push(diagnostic);
                    if (recentDiagnostics.length > 3) recentDiagnostics.shift();
                }
                continue;
            }
            latestMessage = message.slice('[DATABASE] '.length);
            const phase = /\[\d+\/\d+\] .+/.exec(latestMessage)?.[0];
            if (phase) {
                latestPhase = phase;
                if (!phase.includes(' · 失败 · 耗时 ')) {
                    recentDiagnostics.length = 0;
                    latestActivity = '';
                }
                if (phase.includes(' · 完成 · 耗时 ')) output.appendLine(line);
            } else if (/^(?:table|view|system-script|bill-type) · /.test(latestMessage)) {
                output.appendLine(line);
            } else {
                latestActivity = latestMessage;
            }
            if (latestMessage.startsWith('源码同步完成 · ')) sourceResult = latestMessage;
            if (latestMessage.startsWith('本地导出对象索引 · ')) indexResult = latestMessage;
        }
        if (latestMessage) progress?.report({message:latestMessage});
    };
    const flush = () => {
        if (pending) append('\n');
    };
    return {
        append,
        flush,
        failure(errorMessage) {
            flush();
            const seen = new Set(String(errorMessage).split(/\r?\n/).map(line => line.trim()));
            const diagnostics = [...new Set(recentDiagnostics)].filter(line => !seen.has(line));
            return {
                phase:latestPhase,
                activity:latestActivity,
                diagnostics:diagnostics.map(line => line.length > 500 ? `${line.slice(0, 500)}…` : line),
            };
        },
        summary(result) {
            const exports = [];
            const results = typeof result?.stdout === 'string' ? result.stdout.split(/\r?\n/).flatMap(line => {
                if (!line.trimStart().startsWith('{')) return [];
                try { return [JSON.parse(line)]; } catch { return []; }
            }) : [result];
            for (const item of results) {
                if (Number.isSafeInteger(item?.exported_table_count)) {
                    const count = item.exported_table_count;
                    exports.push(`表结构 ${count}/${item.table_count ?? count} 张`);
                }
                if (Number.isSafeInteger(item?.exported_view_count)) exports.push(`视图 ${item.exported_view_count} 项`);
                if (Number.isSafeInteger(item?.exported_system_script_count)) exports.push(`系统脚本 ${item.exported_system_script_count} 项`);
                if (Number.isSafeInteger(item?.exported_bill_type_count)) exports.push(`单据类型 ${item.exported_bill_type_count} 项`);
            }
            return [sourceResult, exports.join(' · '), indexResult].filter(Boolean);
        },
    };
}

module.exports = { timestamp, timedOutput, operationTimer, indexResultSummary, limitedResultLines, databaseSyncProgress, openDiagnosticLog };
