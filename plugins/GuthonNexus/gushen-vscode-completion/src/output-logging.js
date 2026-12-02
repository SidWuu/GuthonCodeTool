const { performance } = require('node:perf_hooks');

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

module.exports = { timestamp, timedOutput, operationTimer, indexResultSummary, limitedResultLines };
