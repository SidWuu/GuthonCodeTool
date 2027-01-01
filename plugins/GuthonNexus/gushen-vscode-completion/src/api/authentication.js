const {credentialScope}=require('./login-store');

class ApiAuthentication {
  constructor({invoke,scopeFor,store,onWarning=()=>{},onAuthChange=()=>{}}) {
    Object.assign(this,{invoke,scopeFor,store,onWarning,onAuthChange});this.pending=new Map();this.restoreFailures=new Map();
    this.lastLoginIds=new Map();
  }
  async notifyAuthChange(key, authenticated) {
    try {
      await this.onAuthChange(key, Boolean(authenticated));
    } catch { /* Auth state notification must not break authentication operations. */ }
  }
  loginIdFor(scope) {
    return scope.serverUrl && this.lastLoginIds.size ? this.lastLoginIds.get(credentialScope(scope)) : undefined;
  }
  serial(key,action) {
    const previous=this.pending.get(key) || Promise.resolve();
    const request=previous.catch(()=>{}).then(action);this.pending.set(key,request);
    void request.then(()=>{if(this.pending.get(key)===request)this.pending.delete(key);},()=>{if(this.pending.get(key)===request)this.pending.delete(key);});
    return request;
  }
  async restoreSession(key) {
    const result=await this.invoke(key,'session',{localOnly:true});
    if(result.authenticated){await this.notifyAuthChange(key,true);return result;}
    if(result.error)return result;
    const scope=await this.scopeFor(key);if(!scope.serverUrl){await this.notifyAuthChange(key,false);return result;}
    const id=credentialScope(scope);
    if (this.restoreFailures.has(id)) {
      const failure = this.restoreFailures.get(id);
      await this.notifyAuthChange(key,false);
      return failure ? { ...result, error: failure } : result;
    }
    try {
      const saved=this.store.read(scope);if(!saved){await this.notifyAuthChange(key,false);return result;}
      // Passwords only cross the local process boundary over stdin, never logs or config.
      const logged=await this.invoke(key,'login',saved);
      this.lastLoginIds.set(id,saved.userId);
      await this.notifyAuthChange(key,true);
      return {...result,authenticated:true,session:logged.session};
    } catch (error) {
      // The backend's TLS diagnostic identifies the failing service without including credentials.
      const failure = error?.code === 'API_TLS_CERTIFICATE_ERROR'
        ? { code: error.code, message: error.message }
        : error?.code==='API_CAPTCHA_REQUIRED' || /验证码|captcha|randCode/i.test(error?.message)
        ? { code: 'API_CAPTCHA_REQUIRED', message: '平台要求验证码，请在当前项目手动登录' }
        : { code: 'API_LOGIN_RESTORE_FAILED', message: '本地登录信息不可用或自动登录未完成，请手动重新登录并保存密码' };
      this.restoreFailures.set(id,failure);
      await this.notifyAuthChange(key,false);
      return {...result,error:failure};
    }
  }
  async session(key,input) {
    const result=await this.invoke(key,'session',input);
    if(result.authenticated){await this.notifyAuthChange(key,true);return result;}
    if(result.error)return result;
    if(this.store.canRestore===false){await this.notifyAuthChange(key,false);return result;}
    return this.serial(key,()=>this.restoreSession(key));
  }
  async ensure(key) {
    const result=await this.session(key,{localOnly:true});
    if(!result.authenticated) {
      const error=new Error(result.error?.message || '请在当前项目登录后再操作');error.code=result.error?.code || 'API_LOGIN_REQUIRED';throw error;
    }
  }
  login(key,input) {
    return this.serial(key,async()=>{
      const {remember,...credentials}=input;
      if(remember!==undefined && typeof remember!=='boolean')throw new Error('保存密码选项必须为布尔值');
      const scope=await this.scopeFor(key),id=credentialScope(scope);
      // Suppress saved-account restoration while the UI reports the result of this explicit login.
      this.restoreFailures.set(id, null);
      const result=await this.invoke(key,'login',credentials);
      this.lastLoginIds.set(id,credentials.userId);
      this.restoreFailures.delete(id);
      await this.notifyAuthChange(key,true);
      try {
        if(remember===true)this.store.save(scope,credentials);
        else this.store.forget(scope);
      } catch(error) {await this.onWarning('已登录，但本地保存密码设置未完成：'+error.message);}
      return result;
    });
  }
  logout(key) {
    return this.serial(key,async()=>{
      const scope=await this.scopeFor(key);
      const id=scope.serverUrl ? credentialScope(scope) : undefined;
      if(id)this.restoreFailures.set(id,{code:'API_LOGIN_RESTORE_FAILED',message:'已请求退出登录，请手动登录后再操作'});
      let storageError,sessionError,result;
      try {if(id)this.store.forget(scope);} catch(error) {storageError=error;}
      try {result=await this.invoke(key,'logout');} catch(error) {sessionError=error;}
      await this.notifyAuthChange(key,false);
      if(storageError || sessionError) throw new Error(`退出登录未全部完成：${storageError?'本地保存的登录信息未能删除':'本地保存的登录信息已清除'}；${sessionError?'当前会话清理结果未确认':'当前运行会话已清理'}`);
      if(id)this.restoreFailures.delete(id);
      return result;
    });
  }
}
module.exports={ApiAuthentication};
