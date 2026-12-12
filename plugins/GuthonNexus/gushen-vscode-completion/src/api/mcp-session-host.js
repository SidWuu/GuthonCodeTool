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
const hasStrictlyBroaderActions=(existingActions,ownActions)=>{
  if(!Array.isArray(existingActions) || !existingActions.length)return false;
  const existing=new Set(existingActions.filter(item=>typeof item==='string'));
  for(const action of ownActions)if(!existing.has(action))return false;
  return existing.size>ownActions.size;
};

class McpSessionHost {
  constructor({run,actions=ACTIONS}) {this.run=run;this.actions=new Set(actions);this.keys=new Set();this.files=new Map();this.token=crypto.randomBytes(32).toString('hex');}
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
    if (selected.size) {
        // A second owner may open and close between file change notifications.
        this.registrationCheck = setInterval(() => {
            for (const [key, file] of this.files) {
                if (fs.existsSync(file)) continue;
                try {
                    this.register(key, file, true);
                } catch (error) {
                    console.warn('无法恢复 Nexus 会话登记，请刷新项目状态', error.message);
                    clearInterval(this.registrationCheck);
                    break;
                }
            }
        }, 1500);
        this.registrationCheck.unref();
    }
  }
  register(key, file, onlyIfMissing) {
    const url = `http://127.0.0.1:${this.server.address().port}/mcp-api`;
    if (!onlyIfMissing) {
        let existing;
        try {
            existing = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (error) {
            if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
        }
        if (existing?.token === this.token && existing.url === url && existing.workspaceKey === key) return;
        if (existing && existing.pid !== process.pid && isPidAlive(existing.pid)
            && hasStrictlyBroaderActions(existing.actions, this.actions)) return;
    }
    const value = { schemaVersion: 1, workspaceKey: key, url, token: this.token, pid: process.pid, actions: [...this.actions] };
    const temporary = file + '.' + crypto.randomUUID() + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    if (!onlyIfMissing) {
        fs.renameSync(temporary, file);
        return;
    }
    // Publish complete bytes without replacing a registration just claimed by another window.
    try {
        fs.linkSync(temporary, file);
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    } finally {
        fs.unlinkSync(temporary);
    }
  }
  async handle(request,response) {
    const send=(status,value)=>{response.writeHead(status,{'Content-Type':'application/json'});response.end(JSON.stringify(value));};
    if(request.method!=='POST' || request.url!=='/mcp-api' || request.headers.origin || request.headers.authorization!==`Bearer ${this.token}`) {
      request.resume();send(403,{error:{code:'API_MCP_SESSION_REJECTED',message:'MCP 会话请求未授权'}});return;
    }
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
      const result=await this.run(body.workspaceKey,body.action,body.input);
      send(200,{result});
    } catch(error) {send(400,{error:{code:error.code || 'API_MCP_SESSION_FAILED',message:error.message}});}
  }
  remove(file) {
    try {const value=JSON.parse(fs.readFileSync(file,'utf8'));if(value.token===this.token)fs.unlinkSync(file);}
    catch(error){if(error.code!=='ENOENT')throw error;}
  }
  async close() {
    this.closed=true;await this.tail?.catch(()=>{});
    clearInterval(this.registrationCheck);
    this.keys.clear();for(const file of this.files.values())this.remove(file);this.files.clear();
    if(this.server){const server=this.server;this.server=undefined;await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
  }
}
module.exports={McpSessionHost,descriptorName,ACTIONS};
