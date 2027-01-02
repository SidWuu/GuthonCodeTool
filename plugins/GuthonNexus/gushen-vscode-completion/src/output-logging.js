const { performance } = require('node:perf_hooks');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MAX_LOG_TEXT_LENGTH = 4096;
const MAX_SOURCE_BODY_LENGTH = 1024;
const SOURCE_BODY_PREVIEW_LENGTH = 256;

function sanitizeOperationId(operationId) {
  if (typeof operationId !== 'string') return '';
  const trimmed = operationId.trim();
  if (!trimmed) return '';
  return trimmed.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
}

function redactSensitiveText(text, { maxLength = MAX_LOG_TEXT_LENGTH, maxBodyLength = MAX_SOURCE_BODY_LENGTH } = {}) {
  if (text === null || text === undefined) return '';
  let result = String(text);
  // DSN URL password segments (e.g. postgres://user:pass@host/db, jdbc:mysql://user:pass@host)
  result = result.replace(/((?:jdbc:)?[a-z][a-z0-9+.-]*:\/\/[^:@/\s]+:)([^@/\s]+)(@)/gi, '$1[REDACTED]$3');
  // JSON-encoded Authorization / Cookie / Set-Cookie
  result = result.replace(/"(authorization|(?:set-)?cookie)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/gi, '"$1": "[REDACTED]"');
  // Header-style Authorization and Cookie / Set-Cookie
  result = result.replace(/(\bAuthorization\s*:\s*)(?:(?:Bearer|Basic|Token)\s+\S+|[^\r\n;,]+)/gi, '$1[REDACTED]');
  result = result.replace(/(\b(?:Set-)?Cookie\s*:\s*)([^\r\n]+)/gi, '$1[REDACTED]');
  // JSESSIONID tokens
  result = result.replace(/(\bJSESSIONID\s*=\s*)([^\s;&"',}\])]+)/gi, '$1[REDACTED]');
  // JSON-encoded credential fields
  result = result.replace(
    /"((?:[A-Za-z0-9_.-]*_)?(?:password|passwd|pwd|token|access_token|refresh_token|api_token|client_secret|secret))"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/gi,
    '"$1": "[REDACTED]"'
  );
  // Key/value credential segments (query strings, ADO/ODBC DSN Pwd=..., CLI/log params)
  result = result.replace(
    /(\b(?:[A-Za-z0-9_.-]*_)?(?:password|passwd|pwd|token|access_token|refresh_token|api_token)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;&"',}\])]+)/gi,
    '$1[REDACTED]'
  );
  // Truncate oversized raw source bodies embedded in JSON payloads
  result = result.replace(
    /"(content|sourceText|source|rawSource|scriptBody|viewSql|body)"\s*:\s*"((?:[^"\\]|\\.)*)"/g,
    (match, field, value) => {
      if (value.length <= maxBodyLength) return match;
      return `"${field}": "${value.slice(0, SOURCE_BODY_PREVIEW_LENGTH)}… [truncated ${value.length - SOURCE_BODY_PREVIEW_LENGTH} chars]"`;
    }
  );
  if (Number.isInteger(maxLength) && maxLength > 0 && result.length > maxLength) {
    const omitted = result.length - maxLength;
    result = `${result.slice(0, maxLength)}… [truncated ${omitted} chars]`;
  }
  return result;
}

function timestamp(now = new Date()) {
  return [now.getHours(), now.getMinutes(), now.getSeconds()].map(value => String(value).padStart(2, '0')).join(':')
    + `.${String(now.getMilliseconds()).padStart(3, '0')}`;
}

function formatLineWithOperation(line, operationId) {
  const redacted = redactSensitiveText(line);
  const opTag = operationId ? `[op:${operationId}]` : '';
  if (/^\[\d{2}:\d{2}:\d{2}\.\d{3}\]/.test(redacted)) {
    if (!opTag || redacted.includes(opTag)) return redacted;
    return redacted.replace(/^(\[\d{2}:\d{2}:\d{2}\.\d{3}\])\s*/, `$1 ${opTag} `);
  }
  return opTag && !redacted.includes(opTag)
    ? `[${timestamp()}] ${opTag} ${redacted}`
    : `[${timestamp()}] ${redacted}`;
}

// Buffer partial process chunks so a timestamp is added once per physical line.
function timedOutput(channel, options = {}) {
  const defaultOperationId = sanitizeOperationId(typeof options === 'string' ? options : options?.operationId);
  let pending = '';
  const write = (value, operationId = defaultOperationId) => {
    const opId = sanitizeOperationId(operationId) || defaultOperationId;
    pending += String(value);
    let end;
    while ((end = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, end).replace(/\r$/, '');
      pending = pending.slice(end + 1);
      channel.appendLine(formatLineWithOperation(line, opId));
    }
  };
  const api = {
    append: (value, operationId) => write(value, operationId),
    appendLine: (value, operationId) => write(`${value ?? ''}\n`, operationId),
    showResult(title, lines, operationIdOrOptions) {
        if (pending) write('\n');
        const opId = sanitizeOperationId(
          typeof operationIdOrOptions === 'string' ? operationIdOrOptions : operationIdOrOptions?.operationId
        ) || defaultOperationId;
        const safeTitle = redactSensitiveText(title);
        const header = opId
          ? `──────── ${safeTitle} · [op:${opId}] · ${timestamp()} ────────`
          : `──────── ${safeTitle} · ${timestamp()} ────────`;
        channel.appendLine([
            '',
            header,
            ...lines.filter(Boolean).map(line => redactSensitiveText(line).replace(/[\r\n]+/g, ' ')),
            '────────────────────────────────────────',
            '',
        ].join('\n'));
        if (operationIdOrOptions?.reveal !== false) channel.show(true);
    },
    withOperation(operationId) {
      const scopedOpId = sanitizeOperationId(operationId);
      return {
        append: value => write(value, scopedOpId),
        appendLine: value => write(`${value ?? ''}\n`, scopedOpId),
        showResult: (title, lines, overrideOp) => api.showResult(title, lines, overrideOp || scopedOpId),
        show: (...args) => channel.show(...args),
        dispose: () => channel.dispose(),
      };
    },
    show: (...args) => channel.show(...args),
    dispose: () => channel.dispose(),
  };
  return api;
}

function openDiagnosticLog(directory, operation, onError, options = {}) {
    if (!directory) {
        onError('扩展日志目录不可用');
        return null;
    }
    const opId = sanitizeOperationId(typeof options === 'string' ? options : options?.operationId);
    const filename = opId
      ? `${operation}-op-${opId}-${randomUUID()}.log`
      : `${operation}-${randomUUID()}.log`;
    const file = path.join(directory, filename);
    try {
        fs.mkdirSync(directory, {recursive:true, mode:0o700});
        const initialContent = opId
          ? `[${timestamp()}] [op:${opId}] diagnostic-log operation=${redactSensitiveText(operation)}\n`
          : '';
        fs.writeFileSync(file, initialContent, {flag:'wx', mode:0o600});
    } catch (error) {
        onError(error.code || error.message);
        return null;
    }
    let failed = false;
    const append = value => {
        if (failed) return;
        try {
            fs.appendFileSync(file, redactSensitiveText(value), 'utf8');
        } catch (error) {
            failed = true;
            onError(error.code || error.message);
        }
    };
    const opPrefix = opId ? `[op:${opId}] ` : '';
    return {
      url: pathToFileURL(file).href,
      file,
      ...(opId ? { operationId: opId } : {}),
      append,
      appendLine: value => append(`[${timestamp()}] ${opPrefix}${redactSensitiveText(value)}\n`),
    };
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

function databaseSyncProgress(output, progress) {
    let pending = '';
    let latestPhase = '';
    let latestActivity = '';
    let sourceResult = '';
    let indexResult = '';
    const recentDiagnostics = [];
    const append = value => {
        const lines = (pending + value).split(/\r?\n/);
        pending = lines.pop();
        let latestMessage;
        for (const line of lines) {
            output.appendLine(line);
            const message = line.replace(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\] /, '');
            if (/^表结构未导出 · |^\[ToolHost\] (?:请求排队|排队结束)|^(?:\[DATABASE\] )?(?:警告|错误)[：:]/.test(message)) {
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

module.exports = { timestamp, timedOutput, operationTimer, indexResultSummary, limitedResultLines, databaseSyncProgress, openDiagnosticLog, redactSensitiveText };
