const {test} = require('node:test');
const assert = require('node:assert/strict');
const {ApiTiming} = require('../src/api/operation-timing');
const {timedOutput} = require('../src/output-logging');

test('automatic readback does not replace the original save timing', () => {
  const lines = [], id='a'.repeat(32);
  const clock=new ApiTiming('uploadApiSource',{appendLine:line=>lines.push(line)});
  clock.summary(`计时 ${id} 总18000000μs 保存18000000 提交22284B`);
  clock.recordSave();
  clock.summary(`计时 ${id} 总200000μs 回读200000`);
  clock.finish();
  assert.match(lines.at(-2),/保存请求 a{32} .*保存18000000 提交22284B/);
  assert.match(lines.at(-1),/回读200000/);
});

test('wall time includes preflight, queue and final SCM, never sums simultaneous requests', () => {
  const lines = [], times = [0, 1, 4, 8, 9, 13, 19, 22];
  const clock = new ApiTiming('pull', {appendLine: line => lines.push(line)}, () => times.shift());
  clock.mark('登录');
  clock.mark('后端');
  clock.progress('[ToolHost] 请求排队 · private');
  clock.progress('[ToolHost] 排队结束 · private');
  const operation = 'a'.repeat(32);
  clock.progress(`[谷神 API] 计时 ${operation} 总6000μs 准备1000 远端源码下载5000 增量/2项 候选2 写入60B 请求(次/累计/最长) GET/pages=2/8000/5000\n`);
  clock.mark('SCM');
  clock.outcome = '已返回';
  clock.finish();
  assert.equal(times.length, 0);
  assert.equal(lines.length, 2);
  assert.match(lines.at(-1), /已返回 操作编号 a{32} 首反馈1.0 准备4.0 登录4.0 后端7.0 后端排队4.0 SCM3.0 耗时 22.0 ms 后端分段 总6000μs .*GET\/pages=2\/8000\/5000$/);
  assert.doesNotMatch(lines.join(''), /private/);
});

test('cancels remain visible, untrusted and old host details stay out of progress logs', () => {
  const lines = [];
  const clock = new ApiTiming('upload', {appendLine: line => lines.push(line)});
  clock.bind('private/path');
  clock.progress('已请求协作式取消，等待安全检查点结果。\n[谷神 API] 已记录阶段 · op · CHECKED · private/path\n');
  clock.progress('[谷神 API] 计时 pull 总9μs 候选2 private\n[谷神 API] API 基线 · private\n');
  clock.progress('[谷神 API] 平台请求未完成 · /develop/vscode/source/download/getPages.htm · API_TIMEOUT · TimeoutError · errno=110 · 耗时 100 ms');
  clock.finish();
  assert.match(lines.at(-1), /取消 .*CHECKED/);
  assert.match(lines.join(''), /已请求协作式取消.*API_TIMEOUT.*errno=110/);
  assert.doesNotMatch(lines.join(''), /private/);
});

test('inline upload timing accepts only the matching operation and protocol fields',()=>{
  const lines=[],id='d'.repeat(32);
  const clock=new ApiTiming('uploadApiSource',{appendLine:line=>lines.push(line)});
  clock.bind(id);
  clock.summary('计时 '+id+' 总30μs 预检10 保存10 回读10 增量/1项 候选1 提交90B');
  clock.summary('计时 '+'e'.repeat(32)+' 总90μs 预检90');
  clock.summary('计时 '+id+' 总90μs 私有项目90');
  clock.summary('计时 '+id+' 总90μs 预检90\nsecret');
  clock.finish();
  assert.match(lines.at(-1),/d{32}.*总30μs 预检10 保存10 回读10 增量\/1项 候选1 提交90B/);
  assert.doesNotMatch(lines.join(''),/私有项目|secret|e{32}|90μs/);
});

test('reviewed session logs fit the previous three-line budget with independent readback visible',()=>{
  const lines=[],id='a'.repeat(32);
  const output=timedOutput({appendLine:line=>lines.push(line),show(){}});
  let elapsed=0;
  const clock=new ApiTiming('upload-reviewed',output,()=>elapsed+=1.2);
  clock.bind(id);
  clock.runtime='后端 0.5.0 · packaged · darwin';
  for(const phase of ['发送前复核','排队','登录','后端','呈现','SCM'])clock.mark(phase);
  clock.summary('计时 '+id+' 总4934532μs 准备432 预检1070112 保存2103910 回读1240112 本地源码更新180110 索引核对与更新210000 其他129856 增量/20项 候选20 写入0B 提交23456B 请求(次/累计/最长) GET/getProcFun=40/1200234/51500 POST/commitProcFun=20/1000000/51050');
  clock.outcome='已返回';
  clock.finish();
  const log=lines.join('\n')+'\n';
  assert.match(log,/a{32}.*排队.*登录.*SCM.*耗时.*预检1070112.*保存2103910.*回读1240112.*增量\/20项.*提交23456B/);
  assert.ok(Buffer.byteLength(log)<=344,Buffer.byteLength(log)+' bytes');
});
