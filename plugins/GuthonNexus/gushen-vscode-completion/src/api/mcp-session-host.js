const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');
const { workspaceRoot } = require('../workspace-root');
const crypto=require('node:crypto');
const ACTIONS=new Set(['session','systems','data-sources','system-menu','create-function','sync-database','platform-request','module-parameter-load','module-upload','prepare-page-edit','upload-reviewed','verify-upload']);
const descriptorName=key=>'session-'+crypto.createHash('sha256').update(key).digest('hex')+'.json';
const isPidAlive=pid=>{
  if(!Number.isInteger(pid) || pid<=0)return false;
  try {process.kill(pid,0);return true;}
  catch(error){return error.code==='EPERM';}
};
const parseSemver = value => {
  if (typeof value !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  return match ? match.slice(1).map(Number) : null;
};
const compareLoadedVersions = (left, right) => {
  const a = parseSemver(left), b = parseSemver(right);
  if (!a && !b) return 0;
  if (a && !b) return 1;
  if (!a && b) return -1;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
};
const isStrictSuperset = (superset, subset) => {
  if (superset.size <= subset.size) return false;
  for (const item of subset) if (!superset.has(item)) return false;
  return true;
};
const normalizeActionSet = actions => {
  if (actions instanceof Set) return new Set([...actions].filter(item => typeof item === 'string'));
  if (!Array.isArray(actions)) return new Set();
  return new Set(actions.filter(item => typeof item === 'string'));
};
const shouldYieldToExisting = (existing, candidate, { isPidAliveFn = isPidAlive, onCheck = false } = {}) => {
  if (!existing || typeof existing !== 'object') return false;
  if (existing.token === candidate.token) return false;
  if (!isPidAliveFn(existing.pid)) return false;
  const existingAuth = existing.authenticated === true;
  const candidateAuth = candidate.authenticated === true;
  if (existingAuth && !candidateAuth) return true;
  if (!existingAuth && candidateAuth) return false;
  if (existing.pid === candidate.pid) return onCheck;
  const existingActions = normalizeActionSet(existing.actions);
  const candidateActions = normalizeActionSet(candidate.actions);
  if (isStrictSuperset(existingActions, candidateActions)) return true;
  if (isStrictSuperset(candidateActions, existingActions)) return false;
  if (existingActions.size !== candidateActions.size) return existingActions.size > candidateActions.size;
  const versionOrder = compareLoadedVersions(existing.loadedVersion, candidate.loadedVersion);
  if (versionOrder !== 0) return versionOrder > 0;
  return true;
};

class McpSessionHost {
  constructor({
    run,
    actions = ACTIONS,
    ideName = 'vscode',
    loadedVersion,
    buildId,
    pid = process.pid,
    checkIntervalMs = 1500,
    isPidAlive: isPidAliveFn = isPidAlive,
    onWarning = (message, error) => console.warn(message, error?.message || error || ''),
  }) {
    this.run = run;
    this.actions = new Set(actions);
    this.ideName = typeof ideName === 'string' && ideName.trim() ? ideName.trim() : 'vscode';
    this.loadedVersion = typeof loadedVersion === 'string' && loadedVersion.trim() ? loadedVersion.trim() : undefined;
    this.buildId = typeof buildId === 'string' && buildId.trim() ? buildId.trim() : undefined;
    this.pid = pid;
    this.checkIntervalMs = checkIntervalMs;
    this.isPidAliveFn = isPidAliveFn;
    this.onWarning = onWarning;
    this.keys = new Set();
    this.files = new Map();
    this.authenticated = new Map();
    this.token = crypto.randomBytes(32).toString('hex');
  }
  isAuthenticated(key) {
    return this.authenticated.get(key) === true;
  }
  candidateFor(key) {
    return {
      token: this.token,
      pid: this.pid,
      actions: this.actions,
      authenticated: this.isAuthenticated(key),
      loadedVersion: this.loadedVersion,
      buildId: this.buildId,
      ideName: this.ideName,
    };
  }
  sameDescriptor(existing, candidate, key, url) {
    if (!existing || existing.token !== this.token || existing.url !== url || existing.workspaceKey !== key) return false;
    if (existing.pid !== candidate.pid || existing.ideName !== candidate.ideName) return false;
    if ((existing.loadedVersion || undefined) !== candidate.loadedVersion) return false;
    if ((existing.buildId || undefined) !== candidate.buildId) return false;
    if (Boolean(existing.authenticated) !== candidate.authenticated) return false;
    const existingActions = normalizeActionSet(existing.actions);
    if (existingActions.size !== this.actions.size) return false;
    for (const action of this.actions) if (!existingActions.has(action)) return false;
    return true;
  }
  sync(home,keys) {
    this.tail=(this.tail || Promise.resolve()).catch(()=>{}).then(()=>this.synchronize(home,keys));
    return this.tail;
  }
  async synchronize(home,keys) {
    if(this.closed)return;
    const nextHome=path.resolve(home);
    if(this.home && this.home!==nextHome)throw new Error('MCP 会话需要先关闭旧数据目录');
    this.home=nextHome;
    if(!this.server) {
      this.server=http.createServer((request,response)=>{void this.handle(request,response);});
      await new Promise((resolve,reject)=>{this.server.once('error',reject);this.server.listen(0,'127.0.0.1',resolve);});
      this.server.unref();
    }
    const selected=new Set(keys);
    for(const [key,file] of this.files)if(!selected.has(key)){this.remove(file);this.files.delete(key);}
    this.keys=selected;
    const directory=path.join(workspaceRoot(this.home),'nexus','mcp');
    fs.mkdirSync(directory,{recursive:true,mode:0o700});
    for (const key of selected) {
        const file = path.join(directory, descriptorName(key));
        this.register(key, file, false);
        this.files.set(key, file);
    }
    clearInterval(this.registrationCheck);
    this.registrationCheck = undefined;
    if (selected.size) {
        // A second owner may open, crash, log out, or close between file notifications.
        this.registrationCheck = setInterval(() => {
            this.checkRegistrations();
        }, this.checkIntervalMs);
        this.registrationCheck.unref();
    }
  }
  checkRegistrations() {
    if (this.closed || !this.server) return;
    for (const [key, file] of this.files) {
        try {
            let existing;
            let missing = false;
            let corrupt = false;
            try {
                existing = JSON.parse(fs.readFileSync(file, 'utf8'));
            } catch (error) {
                if (error.code === 'ENOENT') missing = true;
                else if (error instanceof SyntaxError) corrupt = true;
                else throw error;
            }
            if (missing) {
                this.register(key, file, true);
                continue;
            }
            if (corrupt) {
                this.register(key, file, false, { onCheck: true, force: true });
                continue;
            }
            if (existing?.token === this.token) continue;
            if (!this.isPidAliveFn(existing?.pid)) {
                this.register(key, file, false, { onCheck: true });
                continue;
            }
            if (!shouldYieldToExisting(existing, this.candidateFor(key), { isPidAliveFn: this.isPidAliveFn, onCheck: true })) {
                this.register(key, file, false, { onCheck: true });
            }
        } catch (error) {
            // Never permanently disable self-healing on transient I/O errors; stop only on close/dispose.
            this.onWarning('无法恢复 Nexus 会话登记，将在下次检查重试', error);
        }
    }
  }
  setAuthenticated(key, authenticated) {
    const next = Boolean(authenticated);
    this.authenticated.set(key, next);
    if (!next) return this.releaseOwnership(key);
    if (this.closed || !this.server || !this.files.has(key)) return false;
    try {
      return this.register(key, this.files.get(key), false);
    } catch (error) {
      this.onWarning('无法更新 Nexus 会话登录状态登记', error);
      return false;
    }
  }
  releaseOwnership(key, { remove = false } = {}) {
    this.authenticated.set(key, false);
    if (this.closed || !this.files.has(key)) return false;
    const file = this.files.get(key);
    try {
      let existing;
      try {
        existing = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
        throw error;
      }
      if (existing?.token !== this.token) return false;
      if (remove) {
        this.remove(file);
        return true;
      }
      if (!this.server) return false;
      return this.register(key, file, false, { force: true });
    } catch (error) {
      this.onWarning('无法释放或降级 Nexus 会话登记', error);
      return false;
    }
  }
  register(key, file, onlyIfMissing, { onCheck = false, force = false } = {}) {
    const url = `http://127.0.0.1:${this.server.address().port}/mcp-api`;
    const candidate = this.candidateFor(key);
    if (!onlyIfMissing && !force) {
        let existing;
        try {
            existing = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (error) {
            if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
        }
        if (this.sameDescriptor(existing, candidate, key, url)) return false;
        if (existing && shouldYieldToExisting(existing, candidate, { isPidAliveFn: this.isPidAliveFn, onCheck })) return false;
    }
    const value = {
        schemaVersion: 1,
        workspaceKey: key,
        url,
        token: this.token,
        pid: this.pid,
        ideName: this.ideName,
        ...(this.loadedVersion ? { loadedVersion: this.loadedVersion } : {}),
        ...(this.buildId ? { buildId: this.buildId } : {}),
        authenticated: candidate.authenticated,
        updatedAt: new Date().toISOString(),
        actions: [...this.actions],
    };
    const temporary = file + '.' + crypto.randomUUID() + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    if (!onlyIfMissing) {
        try {
            fs.renameSync(temporary, file);
        } finally {
            try { fs.unlinkSync(temporary); } catch {}
        }
        return true;
    }
    // Publish complete bytes without replacing a registration just claimed by another window.
    try {
        fs.linkSync(temporary, file);
        return true;
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        return false;
    } finally {
        try { fs.unlinkSync(temporary); } catch {}
    }
  }
  async handle(request,response) {
    const send=(status,value)=>{response.writeHead(status,{'Content-Type':'application/json'});response.end(JSON.stringify(value));};
    if(request.method!=='POST' || request.url!=='/mcp-api' || request.headers.origin || request.headers.authorization!==`Bearer ${this.token}`) {
      request.resume();send(403,{error:{code:'API_MCP_SESSION_REJECTED',message:'MCP 会话请求未授权'}});return;
    }
    let platformAction = false;
    try {
      const chunks=[];let size=0;
      for await(const chunk of request) {size+=chunk.length;if(size>1048576)throw new Error('MCP 请求过大');chunks.push(chunk);}
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if(!this.keys.has(body.workspaceKey))throw new Error('MCP 项目未在当前 Nexus 会话登记，请在对应窗口刷新项目状态');
      if(!this.actions.has(body.action))throw new Error(`当前 Nexus 扩展不支持动作 ${String(body.action)}，请升级扩展或刷新新版 Nexus 窗口`);
      if(!body.input || typeof body.input!=='object' || Array.isArray(body.input))throw new Error('MCP 动作参数无效');
      if (body.action === 'session' && Object.keys(body.input).length) {
          throw Object.assign(new Error('核验 Nexus 登录状态无需输入参数'), { code: 'API_INPUT_INVALID' });
      }
      if (body.action === 'upload-reviewed') {
          const { paths, expectedHashes, operationId, confirm } = body.input;
          if (confirm !== true || typeof operationId !== 'string' || !/^[0-9a-f]{32}$/.test(operationId)
              || !Array.isArray(paths) || !paths.length || !expectedHashes || typeof expectedHashes !== 'object'
              || Array.isArray(expectedHashes)
              || paths.some(p => typeof p !== 'string' || !Object.hasOwn(expectedHashes, p))) {
              throw Object.assign(new Error('上传需要已确认的精确路径、逐项哈希和原操作编号'), { code: 'API_INPUT_INVALID' });
          }
      }
      platformAction = ['platform-request', 'sync-database', 'create-function'].includes(body.action);
      const result=await this.run(body.workspaceKey,body.action,body.input);
      send(200,{result});
    } catch(error) {
      const failure = {code:error.code || 'API_MCP_SESSION_FAILED',message:error.message};
      if (platformAction) {
        // ToolHost completing a command does not establish the platform outcome.
        const id = error.details?.operationId;
        if (typeof id === 'string' && /^[0-9a-f]{32}$/.test(id)) failure.operationId = id;
        if (error.dispatched === false) failure.dispatched = false;
        if (error.outcomeKnown === false) failure.outcomeKnown = false;
      }
      send(400,{error:failure});
    }
  }
  remove(file) {
    try {const value=JSON.parse(fs.readFileSync(file,'utf8'));if(value.token===this.token)fs.unlinkSync(file);}
    catch(error){if(error.code!=='ENOENT' && !(error instanceof SyntaxError))throw error;}
  }
  async close() {
    this.closed=true;await this.tail?.catch(()=>{});
    clearInterval(this.registrationCheck);
    this.registrationCheck = undefined;
    this.keys.clear();for(const file of this.files.values())this.remove(file);this.files.clear();
    if(this.server){const server=this.server;this.server=undefined;await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
  }
  dispose() {
    return this.close();
  }
}
module.exports={McpSessionHost,descriptorName,ACTIONS,isPidAlive,shouldYieldToExisting};
