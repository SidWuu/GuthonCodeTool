const { spawn } = require('node:child_process');
const readline = require('node:readline');

// Generated from the Python ToolHost authority by npm run build:bridge.
const COMMAND_METADATA = require('../data/tool-command-metadata.json');

function commandMetadata(command, args) {
  const actions = command === 'api' ? COMMAND_METADATA.apiActions : command === 'svn' ? COMMAND_METADATA.svnActions : undefined;
  const registry = actions || COMMAND_METADATA.commands;
  const key = actions ? args[0] : command;
  return Object.hasOwn(registry, key) ? registry[key] : undefined;
}

function requestTimeoutMs(command, args = []) {
  return commandMetadata(command, args)?.timeoutMs ?? COMMAND_METADATA.defaultTimeoutMs;
}

function requestKind(command, args = []) {
  // Unknown actions must remain non-replayable.
  const metadata = commandMetadata(command, args);
  if (metadata?.writeFlags?.some((flag) => args.some((arg) => arg === flag || arg.startsWith(`${flag}=`)))) return 'write';
  if(metadata?.writeArguments?.some(argument=>args.includes(argument)))return 'write';
  return metadata?.kind ?? 'write';
}

function runtimeKey(tool) {
  return JSON.stringify([tool.mode, tool.toolPath, tool.toolEntry || '', tool.toolHome, tool.env || {}, tool.developmentVersion || '']);
}

function toolHostError(message, { code, dispatched, outcomeKnown, details } = {}) {
  const error = new Error(message);
  if (code !== undefined) error.code = code;
  error.dispatched = Boolean(dispatched);
  error.outcomeKnown = Boolean(outcomeKnown);
  if (details !== undefined) error.details = details;
  return error;
}

function stoppedBeforeDispatch() {
  return toolHostError('ToolHost 已停止，本请求尚未发送。', {
    code: 'TOOLHOST_STOPPED_BEFORE_DISPATCH', dispatched: false, outcomeKnown: true,
  });
}

function missingCapability() {
  return toolHostError('当前工具后端不支持此操作，请更新配套后端并重新加载窗口。请求尚未发送。', {
    code: 'TOOLHOST_CAPABILITY_REQUIRED', dispatched: false, outcomeKnown: true,
  });
}

function defaultRejectionMessage(code) {
  if (code === 'ID_CONFLICT') return 'ToolHost 请求编号冲突，请求未执行';
  if (code === 'QUEUE_FULL') return 'ToolHost 队列已满，请等待当前操作完成';
  return 'ToolHost 拒绝了请求';
}

class ToolProcessClient {
  constructor({ spawnProcess = spawn, env = process.env, onError = () => {}, onProgress = () => {}, allowReadLane = true } = {}) {
    this.allowReadLane = allowReadLane;
    this._clearBackend();
    this.readClient = null;
    this.readClientOptions = {spawnProcess,env,onError,onProgress,allowReadLane:false};
    this.spawnProcess = spawnProcess;
    this.env = env;
    this.onError = onError;
    this.onProgress = onProgress;
    this.child = null;
    this.key = '';
    this.preparing = 0;
    this.stopGeneration = 0;
    this.starting = null;
    this.startTimer = null;
    this.startReject = null;
    this.jobs = [];
    this.active = null;
    this.sequence = 0;
    this.disposed = false;
  }

  get hasPendingRequests() {
    return Boolean(this.preparing || this.starting || this.active || this.jobs.length || this.readClient?.hasPendingRequests);
  }

  _clearBackend() {
    this.backendVersion = undefined;
    this.backendBuildId = undefined;
    this.capabilities = new Set();
  }

  runtimeMetadata(tool) {
    if (!tool || !this.child || this.starting || this.key !== runtimeKey(tool)) return {};
    return {
      toolVersion: this.backendVersion,
      buildId: this.backendBuildId,
      capabilities: this.capabilities.size ? [...this.capabilities] : undefined,
    };
  }

  async confirmRuntime(tool) {
    const current = this.runtimeMetadata(tool);
    // Older ToolHosts return the build ID only on the read-only version request.
    if (!current.toolVersion || current.buildId || this.active?.kind === 'write') return current;
    const child = this.child;
    const details = await this.request(tool, 'version');
    if (this.child !== child || this.key !== runtimeKey(tool)) return {};
    if (details?.version !== current.toolVersion) throw new Error('ToolHost 握手版本与版本查询不一致');
    if (typeof details.buildId === 'string' && /^sha256:[a-f0-9]{64}$/.test(details.buildId)) {
      this.backendBuildId = details.buildId;
    }
    return this.runtimeMetadata(tool);
  }

  _takeJobById(id) {
    if (this.active && this.active.id === id) {
      const job = this.active;
      this.active = null;
      return { job, wasActive: true };
    }
    const index = this.jobs.findIndex(item => item.id === id);
    if (index !== -1) {
      const [job] = this.jobs.splice(index, 1);
      return { job, wasActive: false };
    }
    return null;
  }

  async _start(tool) {
    const key = runtimeKey(tool);
    if (this.child && this.key === key && !this.starting) return this.child;
    if (this.starting && this.key === key) return this.starting;
    if (this.child && this.key !== key && (this.preparing || this.starting || this.active?.kind === 'write' || this.jobs.some(job => job.kind === 'write'))) {
      throw toolHostError('旧运行环境仍有请求正在启动或写入；请等待完成后重试切换，原写入未被中断。', {
        code: 'TOOLHOST_BUSY',
        dispatched: false,
        outcomeKnown: true,
      });
    }
    if (this.child) {
      const stopping = this.stop();
      const generation = this.stopGeneration;
      await stopping;
      if (this.disposed || generation !== this.stopGeneration) throw stoppedBeforeDispatch();
      return this._start(tool);
    }
    if (tool.mode === 'script') {
      require('./script-runtime').verifyScriptChecksum(tool.toolEntry);
    }
    this.key = key;
    this._clearBackend();
    const args = [
      ...(tool.toolEntry ? [tool.toolEntry] : []),
      'serve', '--stdio', '--home', tool.toolHome,
    ];
    const child = this.spawnProcess(tool.toolPath, args, {
      shell: false, env: { ...this.env, ...(tool.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    let readyResolve;
    let readyReject;
    this.starting = new Promise((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    this.startReject = readyReject;
    this.startTimer = setTimeout(() => {
      readyReject(toolHostError('ToolHost 启动超时', {
        code: 'TOOLHOST_START_TIMEOUT',
        dispatched: false,
        outcomeKnown: true,
      }));
      child.kill('SIGKILL');
    }, 30000);
    let protocolBytes = 0;
    child.stdout.on('data', (chunk) => {
      for (const part of chunk.toString().split(/(?<=\n)/)) {
        protocolBytes += Buffer.byteLength(part);
        if (protocolBytes > 8 * 1024 * 1024) {
          child.protocolFailure = toolHostError('ToolHost 协议输出超过限制', {
            code: 'TOOLHOST_PROTOCOL',
            dispatched: true,
            outcomeKnown: false,
          });
          this.onError(child.protocolFailure);
          child.kill('SIGKILL');
          return;
        }
        if (part.endsWith('\n')) protocolBytes = 0;
      }
    });
    const lineReader = readline.createInterface({ input: child.stdout });
    lineReader.on('line', (line) => {
      if (child.protocolFailure || this.child !== child) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        child.protocolFailure = toolHostError(`ToolHost 协议输出无效：${line.slice(0, 200)}`, {
          code: 'TOOLHOST_PROTOCOL',
          dispatched: true,
          outcomeKnown: false,
        });
        this.onError(child.protocolFailure);
        child.kill('SIGKILL');
        return;
      }
      if (message.type === 'ready') {
        if (message.protocolVersion !== 1) {
          readyReject(toolHostError(`ToolHost 协议版本不匹配：${message.protocolVersion}`, {
            code: 'TOOLHOST_PROTOCOL',
            dispatched: false,
            outcomeKnown: true,
          }));
          child.kill('SIGKILL');
        } else {
          this.capabilities = new Set(Array.isArray(message.capabilities)
            ? message.capabilities.filter(item => typeof item === 'string') : []);
          if (typeof message.version === 'string' && /^\d+\.\d+\.\d+$/.test(message.version)) this.backendVersion = message.version;
          if (typeof message.buildId === 'string' && message.buildId.trim()) this.backendBuildId = message.buildId.trim();
          clearTimeout(this.startTimer);
          this.startTimer = null;
          this.startReject = null;
          readyResolve(child);
          this.starting = null;
          this._next();
        }
        return;
      }
      if (message.type === 'control') {
        if (message.operation === 'cancel' && this.active?.id === message.id) {
          this.active.onOutput?.(message.accepted
            ? '已请求协作式取消，等待安全检查点结果。\n'
            : '当前阶段未接受取消，任务继续；请以最终结果为准。\n');
          return;
        }
        if (message.operation === 'request-rejected'
            || message.errorCode === 'ID_CONFLICT'
            || message.errorCode === 'QUEUE_FULL') {
          const matched = typeof message.id === 'string' ? this._takeJobById(message.id) : null;
          if (matched) {
            const { job, wasActive } = matched;
            clearTimeout(job.timer);
            clearTimeout(job.queueTimer);
            job.cancelSubscription?.dispose();
            if (!job.settled) {
              job.settled = true;
              const code = message.errorCode || 'REQUEST_REJECTED';
              job.reject(toolHostError(message.message || defaultRejectionMessage(code), {
                code,
                dispatched: false,
                outcomeKnown: true,
              }));
            }
            if (wasActive) this._next();
          }
        }
        return;
      }
      if (message.type === 'progress') {
        if (message.id !== undefined && message.id !== this.active?.id) return;
        if (this.active?.request.command === 'setup' && message.id === this.active.id
            && typeof message.setupPhase === 'string' && message.setupPhase) {
          this.active.setupPhase = message.setupPhase;
        }
        this.active?.onOutput?.(`${message.message}\n`);
        this.onProgress(message);
        return;
      }
      if (message.type === 'result') {
        const rejectionCode = !message.ok && ['ID_CONFLICT', 'QUEUE_FULL'].includes(message.error?.code)
          ? message.error.code : undefined;
        let matched = null;
        if (this.active && message.id === this.active.id) {
          matched = { job: this.active, wasActive: true };
          this.active = null;
        } else if (rejectionCode && typeof message.id === 'string') {
          matched = this._takeJobById(message.id);
        }
        if (!matched) {
          this.onError(new Error('ToolHost 返回了未匹配的请求结果'));
          child.kill('SIGKILL');
          return;
        }
        const { job, wasActive } = matched;
        clearTimeout(job.timer);
        clearTimeout(job.queueTimer);
        job.cancelSubscription?.dispose();
        if (!job.settled) {
          job.settled = true;
          if (message.ok) job.resolve(message.result);
          else if (rejectionCode) {
            job.reject(toolHostError(message.error?.message || defaultRejectionMessage(rejectionCode), {
              code: rejectionCode,
              dispatched: false,
              outcomeKnown: true,
              details: message.error?.details,
            }));
          } else {
            job.reject(toolHostError(message.error?.message || 'ToolHost 命令失败', {
              code: message.error?.code || 'TOOLHOST_COMMAND_FAILED',
              dispatched: true,
              outcomeKnown: true,
              details: message.error?.details,
            }));
          }
        }
        if (wasActive) this._next();
        return;
      }
      this.onError(new Error('ToolHost 返回了未匹配的请求结果'));
      child.kill('SIGKILL');
    });
    child.stderr.on('data', (chunk) => {
      if (this.child !== child) return;
      this.active?.onOutput?.(chunk.toString());
      this.onProgress({ type: 'stderr', message: chunk.toString() });
    });
    const failed = (error) => {
      if (this.child !== child) return;
      if (child.protocolFailure) error = child.protocolFailure;
      this.child = null;
      this.key = '';
      this._clearBackend();
      clearTimeout(this.startTimer);
      this.startTimer = null;
      if (this.starting) {
        const startError = toolHostError(error.message, {
          code: child.protocolFailure ? 'TOOLHOST_PROTOCOL' : 'TOOLHOST_EXIT',
          dispatched: false,
          outcomeKnown: true,
        });
        readyReject(startError);
        this.starting = null;
        this.startReject = null;
      }
      const activeJob = this.active;
      const queuedJobs = this.jobs;
      this.active = null;
      this.jobs = [];
      if (activeJob) {
        clearTimeout(activeJob.timer);
        clearTimeout(activeJob.queueTimer);
        activeJob.cancelSubscription?.dispose();
        if (!activeJob.settled) {
          activeJob.settled = true;
          if (activeJob.timeoutError) {
            activeJob.reject(activeJob.timeoutError);
          } else {
            const code = child.protocolFailure ? 'TOOLHOST_PROTOCOL' : 'TOOLHOST_EXIT';
            const message = activeJob.kind === 'write'
              ? `ToolHost 已退出，写入结果未知；请先重新读取状态。${error.message}`
              : `ToolHost 已退出：${error.message}`;
            activeJob.reject(toolHostError(message, {
              code,
              dispatched: true,
              outcomeKnown: activeJob.kind === 'read',
            }));
          }
        }
      }
      for (const job of queuedJobs) {
        clearTimeout(job.timer);
        clearTimeout(job.queueTimer);
        job.cancelSubscription?.dispose();
        if (!job.settled) {
          job.settled = true;
          job.reject(toolHostError('ToolHost 在发送请求前已退出；本请求尚未发送，未执行写入。', {
            code: 'TOOLHOST_EXIT_BEFORE_DISPATCH',
            dispatched: false,
            outcomeKnown: true,
          }));
        }
      }
    };
    child.on('error', failed);
    child.on('exit', (code) => {
      if (this.child !== child || !this.active?.timeoutError) return;
      // A descendant process may still hold an inherited output handle after ToolHost exits.
      failed(new Error(`退出码 ${code}`));
      child.stdout.destroy();
      child.stderr.destroy();
    });
    child.on('close', (code) => failed(new Error(`退出码 ${code}`)));
    return this.starting;
  }

  _next() {
    if (this.active || !this.child || this.starting) return;
    const job = this.jobs.shift();
    if (!job) return;
    clearTimeout(job.queueTimer);
    this.active = job;
    if (job.queuedAt) job.onOutput?.(`[ToolHost] 排队结束 · ${job.request.command} ${job.request.args[0] || ''} · 等待 ${Date.now() - job.queuedAt} ms\n`);
    job.timer = setTimeout(() => {
      if (!job.settled) {
        if (job.request.command === 'setup') {
          const phase = job.setupPhase ? `最后进入「${job.setupPhase}」` : '后端尚未返回初始化阶段';
          job.timeoutError = toolHostError(
            `工作空间初始化等待超时（${job.timeoutMs / 1000} 秒） · ${phase}。写入结果未知。`,
            { code: 'SETUP_REQUEST_TIMEOUT', dispatched: true, outcomeKnown: false }
          );
        } else {
          job.timeoutError = toolHostError(
            job.kind === 'write'
              ? 'ToolHost 写入等待超时，结果未知；请先重新读取状态。'
              : 'ToolHost 读取等待超时',
            { code: 'TOOLHOST_REQUEST_TIMEOUT', dispatched: true, outcomeKnown: job.kind === 'read' }
          );
        }
        this.child?.kill('SIGKILL');
      }
    }, job.timeoutMs);
    this.child.stdin.write(`${JSON.stringify(job.request)}\n`);
  }

  async request(tool, command, args = [], workspaceKey = '', input = undefined, options = {}) {
    if (this.disposed) {
      throw toolHostError('ToolHost 客户端已关闭', {
        code: 'TOOLHOST_DISPOSED',
        dispatched: false,
        outcomeKnown: true,
      });
    }
    if (options.token?.isCancellationRequested) {
      throw toolHostError('已取消尚未执行的请求', {
        code: 'TOOLHOST_CANCELLED_BEFORE_DISPATCH',
        dispatched: false,
        outcomeKnown: true,
      });
    }
    const kind = requestKind(command, args);
    const isCancellable = Boolean(commandMetadata(command, args)?.cancellable);
    if (kind === 'read' && this.allowReadLane && this.active?.kind === 'write') {
      this.readClient ||= new ToolProcessClient(this.readClientOptions);
      return this.readClient.request(tool, command, args, workspaceKey, input, options);
    }
    for (let attempt = 0; attempt <= (kind === 'read' ? 1 : 0); attempt += 1) {
      try {
        // Even a ready host yields at await. Reserve it until the job is in its queue.
        const ready = this._start(tool);
        this.preparing++;
        let child;
        try { child = await ready; } finally { this.preparing--; }
        if (!child || this.child !== child || this.disposed) throw stoppedBeforeDispatch();
        // Only the handshake of the process that will receive the request counts.
        if (options.requiredCapability && !this.capabilities.has(options.requiredCapability)) throw missingCapability();
        const id = `req-${++this.sequence}`;
        return await new Promise((resolve, reject) => {
          const job = {
            id, kind, resolve, reject, settled: false,
            timeoutMs: options.timeoutMs || requestTimeoutMs(command, args),
            onOutput: options.onOutput,
            request: { id, command, args, workspaceKey, input, requestKind: kind },
          };
          const cancel = () => {
            if (job.settled) return;
            if (this.active !== job) {
              this.jobs = this.jobs.filter(item => item !== job);
              clearTimeout(job.queueTimer);
              job.settled = true;
              job.cancelSubscription?.dispose();
              reject(toolHostError('已取消尚未执行的请求', {
                code: 'TOOLHOST_CANCELLED_BEFORE_DISPATCH',
                dispatched: false,
                outcomeKnown: true,
              }));
            } else if (!isCancellable) {
              job.onOutput?.('当前命令不支持执行中取消，原任务继续。\n');
            } else if (this.capabilities.has('cancel-index-v1')) {
              if (!job.cancelSent) {
                job.cancelSent = true;
                try {this.child.stdin.write(`${JSON.stringify({type:'cancel',id:job.id})}\n`);} catch {
                  job.onOutput?.('取消控制消息未发送成功，等待原任务最终结果。\n');
                }
              }
            } else job.onOutput?.('当前 ToolHost 版本不支持协作式取消，原任务继续。\n');
          };
          if (this.active || this.jobs.length) {
            job.queuedAt = Date.now();
            job.onOutput?.(`[ToolHost] 请求排队 · ${command} ${args[0] || ''} · 等待前一个操作完成，最多 120 秒\n`);
            job.queueTimer = setTimeout(() => {
              if (job.settled || this.active === job) return;
              this.jobs = this.jobs.filter(item => item !== job);
              job.settled = true;
              job.cancelSubscription?.dispose();
              job.reject(toolHostError('ToolHost 排队超过等待上限，请等待当前操作完成后重试；本请求尚未发送，未执行写入。', {
                code: 'TOOLHOST_QUEUE_TIMEOUT',
                dispatched: false,
                outcomeKnown: true,
              }));
            }, options.queueTimeoutMs || 120000);
          }
          this.jobs.push(job);
          if (options.token) {
            job.cancelSubscription = options.token.onCancellationRequested(cancel);
            if (options.token.isCancellationRequested) cancel();
            if (job.settled) job.cancelSubscription?.dispose();
          }
          this._next();
        });
      } catch (error) {
        if (kind !== 'read' || attempt === 1 || !['TOOLHOST_EXIT', 'TOOLHOST_REQUEST_TIMEOUT'].includes(error.code)) throw error;
      }
    }
  }

  async stop() {
    this.stopGeneration++;
    const readClient = this.readClient;
    this.readClient = null;
    let readStopError;
    const readStop = readClient ? readClient.stop().catch((error) => { readStopError=error; }) : Promise.resolve();
    const child = this.child;
    this._clearBackend();
    if (!child) { await readStop; if(readStopError)throw readStopError; return; }
    this.child = null;
    this.key = '';
    clearTimeout(this.startTimer);
    this.startTimer = null;
    this.startReject?.(toolHostError('ToolHost 已停止', {
      code: 'TOOLHOST_STOPPED_BEFORE_DISPATCH',
      dispatched: false,
      outcomeKnown: true,
    }));
    this.startReject = null;
    this.starting = null;
    const activeJob = this.active;
    const queuedJobs = this.jobs;
    this.active = null;
    this.jobs = [];
    if (activeJob) {
      clearTimeout(activeJob.timer);
      clearTimeout(activeJob.queueTimer);
      activeJob.cancelSubscription?.dispose();
      if (!activeJob.settled) {
        activeJob.settled = true;
        activeJob.reject(toolHostError(activeJob.kind === 'write'
          ? 'ToolHost 已停止，写入结果未知；请先重新读取状态。'
          : 'ToolHost 已停止', {
          code: 'TOOLHOST_STOPPED',
          dispatched: true,
          outcomeKnown: activeJob.kind === 'read',
        }));
      }
    }
    for (const job of queuedJobs) {
      clearTimeout(job.timer);
      clearTimeout(job.queueTimer);
      job.cancelSubscription?.dispose();
      if (!job.settled) {
        job.settled = true;
        job.reject(toolHostError('ToolHost 已停止；本请求尚未发送，未执行写入。', {
          code: 'TOOLHOST_STOPPED_BEFORE_DISPATCH',
          dispatched: false,
          outcomeKnown: true,
        }));
      }
    }
    let stopError;
    try {
      await new Promise((resolve, reject) => {
      const terminate = setTimeout(() => child.kill('SIGKILL'), 2000);
      const deadline = setTimeout(() => reject(toolHostError('ToolHost 停止超时', {
        code: 'TOOLHOST_STOP_TIMEOUT',
        dispatched: true,
        outcomeKnown: false,
      })), 5000);
      child.once('close', () => {
        clearTimeout(terminate);
        clearTimeout(deadline);
        resolve();
      });
      try { child.stdin.end(); } catch { child.kill('SIGKILL'); }
      });
    } catch(error) { stopError=error; }
    await readStop;
    if(stopError || readStopError)throw stopError || readStopError;
  }

  dispose() {
    this.disposed = true;
    void this.stop().catch(this.onError);
  }
}

module.exports = { ToolProcessClient, requestKind, requestTimeoutMs, runtimeKey, missingCapability, ...require('./workspace-scheduler') };
