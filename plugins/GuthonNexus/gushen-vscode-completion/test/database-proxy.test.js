const test = require('node:test');
const assert = require('node:assert/strict');
const {configureDatabaseProxy} = require('../src/database-proxy');

test('create a global SOCKS5 profile, test it, then bind only the selected project', async () => {
  const choices = [1,0,0,0,null,1];
  const inputs = ['office','localhost','1080','reader','test-secret'];
  const calls = [];
  const window = {
    showQuickPick(items) {return items[choices.shift()];},
    showInputBox(options) {
      if (inputs.length === 1) assert.equal(options.password,true);
      return inputs.shift();
    },
    showInformationMessage() {},
  };
  let state = {revision:'1',selected:'',profiles:[]};
  await configureDatabaseProxy(window, {displayName:'A'}, async payload => {
    calls.push(payload);
    if (payload.action === 'proxy-save') {
      assert.equal(payload.password,'test-secret');
      state = {revision:'2',selected:'',profiles:[{name:'office',host:'localhost',port:1080,id:'p',usage:0}]};
    }
    return state;
  });
  assert.deepEqual(calls.map(x=>x.action),['proxy-list','proxy-list','proxy-save','proxy-test','proxy-list','proxy-select']);
  assert.deepEqual(calls.at(-1),{action:'proxy-select',id:'p',revision:'2'});
});

test('direct database access clears the project binding without deleting the profile', async () => {
  const calls = [];
  await configureDatabaseProxy({showQuickPick:items=>items[0],showInformationMessage(){}},
    {displayName:'A'}, async p => {calls.push(p);return {revision:'r',selected:'p',profiles:[{id:'p'}]};});
  assert.deepEqual(calls.at(-1),{action:'proxy-select',id:'',revision:'r'});
});
