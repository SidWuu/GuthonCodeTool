const test = require('node:test');
const assert = require('node:assert/strict');
const {configureSourceScope} = require('../src/project-source-settings');

const group = ['datasources/D1','systems/S1','systems/S2'];
const workspace = {workspaceKey:'svn-fixture',sourceMode:'svn',displayName:'Fixture'};

async function choose(scopePaths, chooseItems, confirm) {
    const saves = [], prompts = [];
    const form = {...workspace,scopePaths,scopeConfigured:true,revision:'cfg',optionsRevision:'catalog',
        options:[{id:group[0],label:'D1',paths:group},{id:'public',label:'Public',paths:['public']}]};
    await configureSourceScope({workspace,request:async payload=>{
        if(payload.action==='scope-save') saves.push(payload);
        return form;
    },vscode:{window:{
        showQuickPick:async items=>chooseItems(items),
        showWarningMessage:async (title,{detail},accept)=>{prompts.push(detail);return confirm?accept:undefined;},
        showInformationMessage:async()=>{},
    }},refreshProjects:async()=>{}});
    return {saves,prompts};
}

test('unchanged partial, grouped, parent, and whole SVN scopes retain the original exact selection',async()=>{
    for (const paths of [['systems/S1'],group,['systems'],['.'],['systems/S1','public']]) {
        const {saves,prompts}=await choose(paths,items=>items.filter(item=>item.picked));
        assert.deepEqual(saves,[]);
        assert.deepEqual(prompts,[]);
    }
});

test('editing another group cannot expand one selected system into a shared group',async()=>{
    const {saves,prompts}=await choose(['systems/S1'],items=>{
        assert.match(items.find(item=>item.picked).description,/1\/3/);
        return items.filter(item=>item.picked || item.id==='public');
    },true);
    assert.deepEqual(saves[0].selected,['systems/S1','public']);
    assert.equal(saves[0].optionsRevision,'catalog');
    assert.match(prompts[0],/public/);
});

test('explicit group completion shows new paths and permits cancellation',async()=>{
    for(const confirm of [false,true]) {
        const {saves,prompts}=await choose(['systems/S1'],items=>items.filter(item=>item.id!=='public'),confirm);
        assert.match(prompts[0],/datasources\/D1/);
        assert.match(prompts[0],/systems\/S2/);
        if(confirm) assert.deepEqual(new Set(saves[0].selected),new Set(group));
        else assert.deepEqual(saves,[]);
    }
});
