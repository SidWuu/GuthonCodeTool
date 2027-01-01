const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

function fixture() {
  let listener;
  const calls = [];
  const id = 'a'.repeat(32);
  const context = {
    importScripts() {},
    GuthonBridgeHost: require('./host-config'),
    GuthonBridgeNexusLocator: require('./nexus-locator'),
    URL, AbortController, setTimeout, clearTimeout,
    GuthonBridgeEvents: {consume: async () => new Promise(() => {})},
    chrome: {
      runtime: { id, getURL: (name) => `chrome-extension://${id}/${name}`, onInstalled: { addListener() {} }, onMessage: { addListener(value) { listener = value; } } },
      storage: { local: { async get() { return { guthonBridgeToken: 'f'.repeat(64), guthonBridgePort: 17499, guthonBridgeClientId: 'a'.repeat(32) }; } } },
      tabs: { async query() { return [{id:1,url:'https://gusen.steel56.com.cn/guthon/'}]; } }
    },
    async fetch(url, options) { calls.push({url,options}); return {ok:true,status:200,async json(){return {ok:true, workspaceKey: 'products.demo'};}}; }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'background.js'), 'utf8'), context);
  return { id, calls, context, send: (message, sender) => new Promise((resolve) => listener(message, sender, resolve)) };
}

test('background rejects foreign extension and untrusted page senders', async () => {
  const f = fixture();
  const message = { type: 'route-workspace', payload: {} };
  assert.equal((await f.send(message, {id:'b'.repeat(32),tab:{url:'https://gusen.steel56.com.cn/guthon/'}})).ok, false);
  assert.equal((await f.send(message, {id:f.id,tab:{url:'https://malicious.example/guthon/'}})).ok, false);
  assert.equal(f.calls.length, 0);
});

test('background owns snapshot client/tab/origin and rejects popup publication', async () => {
  const f = fixture();
  const payload = {clientId: 'forged', tabId: 999, pageOrigin: 'https://forged.example', workspaceKey: 'products.demo', metadata: {dataSourceId: 'DS-1'}};
  const popup = {id:f.id,url:`chrome-extension://${f.id}/popup.html`};
  assert.equal((await f.send({type: 'publish-page-context', payload}, popup)).ok, false);
  const result = await f.send({type: 'publish-page-context', payload}, {id: f.id, tab: {id: 1, url: 'https://gusen.steel56.com.cn/guthon/'}});
  assert.equal(result.ok, true);
  const posted = JSON.parse(f.calls.find(call => call.url.endsWith('/pageContext')).options.body);
  assert.equal(posted.clientId, 'a'.repeat(32)); assert.equal(posted.tabId, 1);
  assert.equal(posted.pageOrigin, 'https://gusen.steel56.com.cn');
});

test('reverse event rechecks current platform identity before navigation and reports explicit failure', async () => {
  const f = fixture(); const pageCalls = [];
  const tab = {id: 1, windowId: 2, url: 'https://gusen.steel56.com.cn/guthon/'};
  f.context.chrome.tabs.get = async () => tab;
  f.context.chrome.tabs.update = async () => {};
  f.context.chrome.windows = {update: async () => {}};
  f.context.chrome.tabs.sendMessage = async (tabId, message) => {
    pageCalls.push(message);
    return message.command === 'inspect-page-context' ? {ok: true, data: {dataSourceId: 'DS-1'}} : {ok: true};
  };
  await f.send({type: 'publish-page-context', payload: {workspaceKey: 'products.demo', metadata: {dataSourceId: 'DS-1'}}}, {id: f.id, tab});
  const command = {requestId: 'request-1', clientId: 'a'.repeat(32), contextId: `${'a'.repeat(32)}:1`,
    tabId: 1, workspaceKey: 'products.demo', pageOrigin: 'https://gusen.steel56.com.cn', target: {type: 'procedure', alias: 'demo.pkg', funId: 'save'}};
  await f.context.handleBridgeEvent('navigate', command);
  assert.equal(pageCalls.find(message => message.command === 'open-source-target').payload.dataSourceId, 'DS-1');
  assert.equal(JSON.parse(f.calls.find(call => call.url.endsWith('/navigationResult')).options.body).ok, true);
  pageCalls.length = 0; f.calls.length = 0;
  f.context.fetch = async (url, options) => {f.calls.push({url, options}); return {ok: true, json: async () => ({ok: true, workspaceKey: 'projects.other'})};};
  await f.context.handleBridgeEvent('navigate', command);
  assert.equal(pageCalls.some(message => message.command === 'open-source-target'), false);
  const receipt = JSON.parse(f.calls.find(call => call.url.endsWith('/navigationResult')).options.body);
  assert.equal(receipt.ok, false); assert.match(receipt.message, /工作区/);
});

test('background owns origin and pairs every backend request at the configured port', async () => {
  const f = fixture();
  const result = await f.send({type:'route-workspace',payload:{workspaceKey:'products.demo',pageOrigin:'https://forged.example'}},{id:f.id,tab:{id:1,url:'https://gusen.steel56.com.cn/guthon/'}});
  assert.equal(result.ok, true);
  assert.equal(f.calls[0].url,'http://127.0.0.1:17499/routeWorkspace');
  assert.equal(f.calls[0].options.headers.Authorization, `Bearer ${'f'.repeat(64)}`);
  assert.equal(JSON.parse(f.calls[0].options.body).pageOrigin,'https://gusen.steel56.com.cn');
});

test('PAGE lifecycle writes are injected only after exact workspace and edit capability verification', async () => {
  const f=fixture();const tab={id:1,url:'https://gusen.steel56.com.cn/guthon/'};
  f.context.chrome.tabs.get=async()=>tab;
  f.context.chrome.tabs.sendMessage=async()=>({ok:true,data:{systemId:'SYS-1',systemIds:['SYS-1']}});
  let injected=0;
  f.context.runPageLifecycle=async()=>{};
  f.context.chrome.scripting={executeScript:async options=>{injected++;assert.equal(options.world,'MAIN');return [{result:{state:'SUCCEEDED',page:{pageId:'PG-NEW'}}}];}};
  await f.send({type:'publish-page-context',payload:{workspaceKey:'products.demo',metadata:{systemId:'SYS-1'}}},{id:f.id,tab});
  const command={requestId:'lifecycle-1',clientId:'a'.repeat(32),contextId:`${'a'.repeat(32)}:1`,tabId:1,
    workspaceKey:'products.demo',pageOrigin:'https://gusen.steel56.com.cn',target:{type:'page-lifecycle',action:'create'}};
  f.context.fetch=async(url,options)=>{f.calls.push({url,options});return {ok:true,json:async()=>({ok:true,workspaceKey:'products.demo',workspace:{capabilities:{'source.read':true,'api.edit':false}}})};};
  await f.context.handleBridgeEvent('page-lifecycle',command);
  assert.equal(injected,0);
  assert.match(JSON.parse(f.calls.filter(call=>call.url.endsWith('/navigationResult')).at(-1).options.body).message,/写入/);
  f.context.fetch=async(url,options)=>{f.calls.push({url,options});return {ok:true,json:async()=>({ok:true,workspaceKey:'products.demo',workspace:{capabilities:{'source.read':true,'api.edit':true}}})};};
  await f.context.handleBridgeEvent('page-lifecycle',command);
  assert.equal(injected,1);
  const receipt=JSON.parse(f.calls.filter(call=>call.url.endsWith('/navigationResult')).at(-1).options.body);
  assert.equal(receipt.data.page.pageId,'PG-NEW');
});

test('popup health uses authenticated status and reports non-JSON proxy responses', async () => {
  const f = fixture();
  const sender = {id:f.id,url:`chrome-extension://${f.id}/popup.html`};
  assert.equal((await f.send({type:'bridge-health'},sender)).ok,true);
  assert.equal(f.calls[0].url,'http://127.0.0.1:17499/status');
  f.context.fetch = async () => ({ok:false,status:502,json:async()=>{throw new Error('HTML');}});
  const result = await f.send({type:'bridge-health'},sender);
  assert.equal(result.ok,false);
  assert.match(result.message,/无效响应.*502/);
});

test('native metadata loads only its fixed extension adapter after authenticating the current context',async()=>{
  const f=fixture(),tab={id:1,url:'https://gusen.steel56.com.cn/guthon/'};const injected=[];
  f.context.chrome.tabs.get=async()=>tab;
  f.context.chrome.tabs.sendMessage=async()=>({ok:true,data:{dataSourceId:'DS-1',systemId:'SYS-1'}});
  f.context.chrome.scripting={executeScript:async options=>{injected.push(options);return options.files?[]:[{result:{state:'SUCCEEDED'}}];}};
  await f.send({type:'publish-page-context',payload:{workspaceKey:'products.demo',metadata:{dataSourceId:'DS-1'}}},{id:f.id,tab});
  const command={requestId:'metadata-1',clientId:'a'.repeat(32),contextId:`${'a'.repeat(32)}:1`,tabId:1,
    workspaceKey:'products.demo',pageOrigin:'https://gusen.steel56.com.cn',target:{type:'native-metadata',action:'inspect-runtime'}};
  await f.context.handleBridgeEvent('native-metadata',command);assert.equal(injected.length,0);
  f.context.fetch=async(url,options)=>{f.calls.push({url,options});return {ok:true,json:async()=>({ok:true,workspaceKey:'products.demo',workspace:{capabilities:{'svn.edit':true}}})};};
  await f.context.handleBridgeEvent('native-metadata',command);
  assert.equal(injected.length,2);assert.deepEqual(Array.from(injected[0].files),['native-metadata.js']);
  assert.equal(injected[1].args[0].expectedOrigin,command.pageOrigin);
  assert.deepEqual(Array.from(injected[1].args[0].systemIds),['SYS-1']);
});

test('DATABASE procedure MAIN results preserve errors and successful receipts', async () => {
  const f = fixture();
  const tab = {id:1, url:'https://gusen.steel56.com.cn/guthon/'};
  f.context.chrome.tabs.get = async () => tab;
  f.context.fetch = async (url, options) => {
    f.calls.push({url, options});
    return {ok:true, json:async () => ({ok:true, workspaceKey:'products.demo',
      workspace:{sourceMode:'database', capabilities:{'database.sourceSync':true}}})};
  };
  f.context.chrome.scripting = {executeScript:async options => {
    if (options.files) return [];
    return [{result:await options.func(...options.args)}];
  }};
  await f.send({type:'publish-page-context', payload:{workspaceKey:'products.demo', metadata:{}}}, {id:f.id, tab});
  const command = {requestId:'procedure-1', clientId:'a'.repeat(32), contextId:`${'a'.repeat(32)}:1`,
    tabId:1, workspaceKey:'products.demo', pageOrigin:'https://gusen.steel56.com.cn',
    target:{type:'database-procedure', action:'read', target:{origin:'https://gusen.steel56.com.cn',
      systemId:'SYS-1', dataSourceId:'0001'}}};
  for (const message of ['谷神未返回过程函数正文（funScript），无法核对源码', 'DATABASE 原生接口返回 HTTP 503']) {
    f.context.runDatabaseProcedure = async () => {throw new Error(message);};
    await f.context.handleBridgeEvent('database-procedure', command);
    const receipt = JSON.parse(f.calls.filter(call => call.url.endsWith('/navigationResult')).at(-1).options.body);
    assert.equal(receipt.ok, false);
    assert.equal(receipt.message, message);
  }
  f.context.runDatabaseProcedure = async () => ({version:'v1', content:'body'});
  await f.context.handleBridgeEvent('database-procedure', command);
  const receipt = JSON.parse(f.calls.filter(call => call.url.endsWith('/navigationResult')).at(-1).options.body);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.data.version, 'v1');
  assert.equal(receipt.data.content, 'body');
});

test('PAGE lifecycle rejects ambiguous platform systems before injection', async () => {
  const f = fixture(); const tab = {id: 1, url: 'https://gusen.steel56.com.cn/guthon/'};
  f.context.chrome.tabs.get = async () => tab;
  f.context.chrome.tabs.sendMessage = async () => ({ok: true, data: {systemId: '', systemIds: ['SYS-1', 'SYS-2']}});
  let injections = 0;
  f.context.chrome.scripting = {executeScript: async () => {injections++;}};
  f.context.fetch = async (url, options) => {f.calls.push({url, options}); return {ok: true, json: async () => ({ok: true, workspaceKey: 'products.demo', workspace: {capabilities: {'source.read': true, 'api.edit': true}}})};};
  await f.send({type: 'publish-page-context', payload: {workspaceKey: 'products.demo', metadata: {}}}, {id: f.id, tab});
  await f.context.handleBridgeEvent('page-lifecycle', {requestId: 'request-ambiguous', clientId: 'a'.repeat(32), contextId: `${'a'.repeat(32)}:1`, tabId: 1, workspaceKey: 'products.demo', pageOrigin: 'https://gusen.steel56.com.cn', target: {type: 'page-lifecycle', action: 'create'}});
  assert.equal(injections, 0);
  const receipt = JSON.parse(f.calls.filter(call => call.url.endsWith('/navigationResult')).at(-1).options.body);
  assert.equal(receipt.ok, false);
  assert.match(receipt.message, /唯一.*系统/);
});


test('PAGE lifecycle rejects missing read authority or a changed platform origin', async () => {
  const f = fixture(); const tab = {id: 1, url: 'https://gusen.steel56.com.cn/guthon/'};
  f.context.chrome.tabs.get = async () => tab;
  f.context.chrome.tabs.sendMessage = async () => ({ok: true, data: {systemId: 'SYS-1', systemIds: ['SYS-1']}});
  let injections = 0;
  f.context.chrome.scripting = {executeScript: async () => {injections++;}};
  f.context.fetch = async (url, options) => {f.calls.push({url, options}); return {ok: true, json: async () => ({ok: true, workspaceKey: 'products.demo', workspace: {capabilities: {'api.edit': true, 'source.read': false}}})};};
  await f.send({type: 'publish-page-context', payload: {workspaceKey: 'products.demo', metadata: {}}}, {id: f.id, tab});
  const command = {requestId: 'request-no-read', clientId: 'a'.repeat(32), contextId: `${'a'.repeat(32)}:1`, tabId: 1, workspaceKey: 'products.demo', pageOrigin: 'https://gusen.steel56.com.cn', target: {type: 'page-lifecycle', action: 'inspect'}};
  await f.context.handleBridgeEvent('page-lifecycle', command);
  assert.match(JSON.parse(f.calls.filter(call => call.url.endsWith('/navigationResult')).at(-1).options.body).message, /读取/);
  await f.context.handleBridgeEvent('page-lifecycle', {...command, requestId: 'request-origin', pageOrigin: 'https://other.example'});
  assert.match(JSON.parse(f.calls.filter(call => call.url.endsWith('/navigationResult')).at(-1).options.body).message, /来源/);
  assert.equal(injections, 0);
});

test('pairing requires compatible heartbeat and status, then recovers on a valid bridge', async () => {
  const f = fixture();
  const sender = {id: f.id, url: f.context.chrome.runtime.getURL('popup.html')};
  f.context.chrome.runtime.getManifest = () => ({version: '0.5.0'});
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'component-client.js'), 'utf8'), f.context);
  let heartbeat = 1, protocol = 2;
  f.context.fetch = async url => {
    if (url.startsWith('chrome-extension:')) return {ok: false};
    const protocolVersion = url.endsWith('/status') ? protocol : heartbeat;
    return {ok: true, json: async () => ({ok: true, protocolVersion, version: '0.5.0'})};
  };
  for (const [reported, actual] of [[1, 2], [2, 1], [1, 1]]) {
    heartbeat = reported;
    protocol = actual;
    const result = await f.send({type: 'bridge-health'}, sender);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BRIDGE_PROTOCOL_MISMATCH');
    assert.equal(result.componentState.state, 'version-mismatch');
    assert.match(result.message, /协议/);
  }
  heartbeat = protocol = 2;
  const connected = await f.send({type: 'bridge-health'}, sender);
  assert.equal(connected.ok, true);
  assert.equal(connected.componentState.state, 'active-running');
});
