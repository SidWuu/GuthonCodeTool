const test = require('node:test');
const assert = require('node:assert/strict');
const {selectScope} = require('../src/api/scope-selection');

function fixture({pendingScope, review, answer} = {}) {
    const calls = [], messages = [];
    const form = {
        settings:{systemIds:['S1'],dataSourceIds:['D1','D2'],allSystems:false}, pendingScope,
        systems:[{systemId:'S1',dataSourceId:'D1'}],dataSources:[{dataSourceId:'D1'}],scopeRevision:'before',
    };
    const window = {
        showQuickPick:async items=>items.filter(item=>item.picked),
        showWarningMessage:async (_message,{detail})=>{ messages.push(detail); return answer; },
        showInformationMessage:async message=>messages.push(message),
    };
    async function run(key, action, input) {
        assert.equal(key,'one');
        if(action==='systems') { assert.deepEqual(input,{forScope:true}); return form; }
        assert.equal(action,'scope-save');
        calls.push(input);
        if(review && !input.impactHash) return {requiresConfirmation:true,impactHash:'snapshot',excludedPaths:['D2/old.gss']};
        return {changed:!!review,pendingScope:input};
    }
    return {calls,messages,window,open:()=>selectScope({vscode:{window},key:'one',run})};
}

test('missing scope settings or revision fails before presenting choices or saving anything',async()=>{
    const settings = {allSystems:false,systemIds:['S1'],dataSourceIds:['D1']};
    const valid = {scopeRevision:'r',settings,systems:[{systemId:'S1',dataSourceId:'D1'}]};
    for(const form of [{systems:valid.systems}, {...valid,settings:undefined}, {...valid,scopeRevision:''},
                       {...valid,pendingScope:{systemIds:['S1']}}, {...valid,systems:null},
                       {...valid,dataSources:{}}, {...valid,scopeRevision:42}]) {
        const requests=[];
        const run=async(_key,action)=>{ requests.push(action); return form; };
        await assert.rejects(selectScope({key:'one',vscode:{window:{showQuickPick:assert.fail}},run}),
          /核对同步范围.*配套后端/);
        assert.deepEqual(requests,['systems']);
    }
});

test('unchanged scope retains explicit linked and unlisted extra sources',async()=>{
    for(const pendingScope of [undefined,{systemIds:['S1'],allSystems:false,dataSourceIds:['D2']}]) {
        const f=fixture({pendingScope});
        await f.open();
        assert.deepEqual(f.calls,[{systemIds:['S1'],allSystems:false,dataSourceIds:pendingScope?['D2']:['D1','D2'],
            expectedRevision:'before',associations:{S1:'D1'}}]);
        assert.deepEqual(f.messages,[]);
    }
});
test('exit cancellation never confirms the preview, acceptance binds the original version',async()=>{
    for(const answer of [undefined,'确认范围']) {
        const f=fixture({answer,review:true});
        f.window.showQuickPick=async items=>items.filter(item=>item.picked && item.dataSourceId!=='D2');
        await f.open();
        assert.match(f.messages[0],/D2\/old.gss/);
        assert.equal(f.calls.length,answer?2:1);
        if(answer) assert.deepEqual(f.calls[1],{...f.calls[0],impactHash:'snapshot'});
    }
});
