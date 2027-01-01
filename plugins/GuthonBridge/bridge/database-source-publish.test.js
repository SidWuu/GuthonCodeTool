const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createDatabasePublishJournal, sourceHash } = require('./database-source-publish');
const { comparePageModels } = require('./database-page-comparison');

const request = {
  workspaceKey: 'ws_fixture_database', operationId: 'a'.repeat(64),
  target: { origin: 'https://example.test', systemId: 'SYS-1', dataSourceId: 'DS-1',
    procedureId: 'PR-1', procedureAlias: 'com.golden.fixture', funId: 'example', sourceId: 'FN-ROW' },
  databaseBaseVersion: 'db-v1', expectedVersion: 'v1', expectedContent: 'original', content: 'candidate',
};

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'database-publish-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('PAGE comparison ignores only scoped defaults and a verified hydrated alias', () => {
    const target = {pageId:'PG-FIXTURE', pageAlias:'fixture.page'};
    const base = {pageId:target.pageId, pageType:1, views:{rows:[{component:{
        fields:[{fieldId:'F1', label:'Before'}, {fieldId:'F2'}],
        params:{sortable:0}, datasource:{fields:[{fieldId:'F1'}]},
    }}]}};
    const readback = structuredClone(base);
    readback.pageAliasId = target.pageAlias;
    readback.pageType = '1';
    readback.isProduct = 0;
    const row = readback.views.rows[0];
    Object.assign(row.component.fields[0], {sortable:1, isDefaultLike:1, isDisAdvSearch:0});
    row.component.datasource.fields[0].isPk = 0;
    const hash = model => sourceHash(target, JSON.stringify(model));
    assert.equal(hash(base), hash(readback));
    assert.notEqual(sourceHash(target, JSON.stringify(base), 1), sourceHash(target, JSON.stringify(readback), 1));
    for (const makeChange of [
        model => { model.pageAliasId = 'other.page'; },
        model => { model.views.rows[0].component.fields[0].sortable = 0; },
        model => { model.views.rows[0].component.fields[0].isDefaultLike = '1'; },
        model => { model.views.rows[0].component.datasource.fields[0].isPk = 1; },
        model => { model.views.rows[0].component.fields.reverse(); },
        model => { delete model.views.rows[0].component.params.sortable; },
        model => { model.views.rows[0].component.fields[0].label = 'Actual source edit'; },
    ]) {
        const changed = structuredClone(readback);
        makeChange(changed);
        assert.notEqual(hash(base), hash(changed));
    }
});

test('PAGE readback folds scoped formatting and prioritizes configured selection boxes over defaults', () => {
    const fields = Array.from({length:28}, (_, index) => ({fieldId:`F${index}`, type:'text', label:`字段 ${index}`}));
    fields.push({fieldId:'CURRENCY', type:'select', label:'币种', selectBox:{ownerSystemId:'OLD'}});
    const candidate = {views:{rows:[{component:{id:'QUERY', type:'search-box', fields}}]}};
    const saved = structuredClone(candidate);
    const after = saved.views.rows[0].component.fields;
    for (const field of after.slice(0,28)) Object.assign(field, {isHide:0, isMust:1});
    after[0].dataType = 'VARCHAR';
    after[0].pageEvents = {onChange:'run()'};
    after[1].params = {};
    after.at(-1).selectBox.ownerSystemId = 'NEW';
    const comparison = comparePageModels(candidate, saved, true);
    assert.equal(comparison.total, 31);
    assert.equal(comparison.formatCount, 29);
    const [first] = comparison.changes;
    assert.equal(first.label, '币种 · 选择框归属系统');
    assert.equal(first.before, '"OLD"');
    assert.equal(first.after, '"NEW"');
    assert.equal(first.canReapply, true);
    assert.ok(comparison.changes.some(row => row.pointer.endsWith('/dataType')));
    assert.ok(comparison.changes.some(row => row.pointer.endsWith('/pageEvents') && !row.canReapply));
    assert.ok(comparison.changes.some(row => row.pointer.endsWith('/isMust')));
    assert.ok(comparison.formatChanges.every(row => !row.canReapply && /\/(isHide|params)$/.test(row.pointer)));
    assert.ok(comparison.formatChanges.some(row => row.pointer.endsWith('/params')));
    const submitted = comparePageModels(candidate, saved, false);
    assert.equal(submitted.formatCount, 0);
    assert.equal(submitted.total, comparison.total + comparison.formatCount);
});

test('competing confirms use the latest equivalent version for a single write', async t => {
  const directory = fixture(t);
  let writes = 0, mirrorVisible = false;
  let actual = { ...request.target, version: 'v1-current', content: 'original\r\n', canSave: true };
  const platform = {
    readPlatform: async () => ({ ...actual }),
    savePlatform: async (_target, { operationId, expectedVersion, expectedContent }) => {
      assert.equal(expectedVersion, 'v1-current');
      assert.equal(expectedContent, 'original\r\n');
      writes++;
      actual = { ...actual, version: 'v2', content: 'candidate\n' };
      return { operationId, version: 'v2' };
    },
    refreshMirror: async (target, evidence) => {
      assert.deepEqual(target, request.target);
      assert.deepEqual(evidence, {workspaceKey:request.workspaceKey, operationId:request.operationId,
        baseVersion:'db-v1', version:'v2', content:'candidate\n'});
      if (!mirrorVisible) throw new Error('[COMMAND_FAILED] 源库连接被拒绝（localhost:3306），请检查数据库服务或端口转发');
      return {verified:true};
    },
  };
  const first = createDatabasePublishJournal(directory, platform);
  const other = createDatabasePublishJournal(directory, platform);
  await Promise.all([first.publish(request), other.publish(request)]);
  assert.equal(writes, 1);
  assert.equal(first.status(request.workspaceKey, request.operationId).reviewedVersion, 'v1');
  assert.equal(first.status(request.workspaceKey, request.operationId).expectedVersion, 'v1-current');
  const pending = require('./database-publication').publicationStatus(await other.verify(request.workspaceKey, request.operationId));
  assert.equal(pending.state, 'MIRROR_PENDING');
  assert.equal(pending.reason, 'MIRROR_FAILED');
  assert.match(pending.mirrorMessage, /源库连接被拒绝.*localhost:3306/);
  await assert.rejects(other.publish({ ...request, content: 'different' }), /已绑定/);
  mirrorVisible = true;
  assert.equal((await other.verify(request.workspaceKey, request.operationId)).state, 'VERIFIED');
  assert.equal((await other.publish(request)).state, 'VERIFIED');
  assert.equal(writes, 1);
});

test('lost response is unknown; restarting only reconciles, never resends', async t => {
  const directory = fixture(t);
  let writes = 0, actual = { ...request.target, version: 'v1', content: 'original', canSave: true };
  const platform = {
    readPlatform: async () => ({ ...actual }),
    savePlatform: async () => { writes++; actual = { ...actual, version: 'v2', content: 'candidate' }; throw new Error('timeout'); },
    refreshMirror: async () => ({ verified: true }),
  };
  const first = createDatabasePublishJournal(directory, platform);
  assert.equal((await first.publish(request)).state, 'PLATFORM_UNKNOWN');
  const restarted = createDatabasePublishJournal(directory, platform);
  assert.equal((await restarted.verify(request.workspaceKey, request.operationId)).state, 'PLATFORM_UNKNOWN');
  actual.appliedOperationId = request.operationId;
  assert.equal((await restarted.verify(request.workspaceKey, request.operationId)).state, 'VERIFIED');
  assert.equal(writes, 1);
});

test('the synchronized empty version remains available when checking an interrupted first save', async t => {
    const directory = fixture(t);
    const input = {...request, databaseBaseVersion:'v1', expectedContent:'', emptyBaseVersion:'v1'};
    let saves = 0;
    const transport = {
        async readPlatform(target, evidence) {
            assert.equal(evidence.emptyBaseVersion, 'v1');
            return {...target, version:'v1', content:'', canSave:true};
        },
        async savePlatform(_target, evidence) {
            assert.equal(evidence.emptyBaseVersion, 'v1');
            assert.equal(evidence.expectedContent, '');
            saves++;
            throw new Error('first save response lost');
        },
        refreshMirror:async () => assert.fail('the unchanged version must not advance the local baseline'),
    };
    assert.equal((await createDatabasePublishJournal(directory, transport).publish(input)).state, 'PLATFORM_UNKNOWN');
    const restarted = createDatabasePublishJournal(directory, transport);
    assert.equal((await restarted.verify(input.workspaceKey, input.operationId, true)).state, 'CLOSED_UNCHANGED');
    assert.equal(saves, 1);
});

test('an empty-version PAGE with a lost save response can only be checked on its original receipt', async t => {
    const directory = fixture(t);
    const target = {origin:request.target.origin, systemId:'SYS-1', pageId:'PG-FORM',
        pageAlias:'PG-FORM', pageType:'1', sourceId:'PG-FORM'};
    const model = title => JSON.stringify({pageId:target.pageId, pageType:1, title});
    const input = {...request, target, databaseBaseVersion:'', expectedVersion:'', expectedContent:model('original'),
        content:model('candidate'), reviewedContent:model('candidate'), reviewedWorkcopyHash:'b'.repeat(64)};
    let saves = 0;
    const transport = {
        readPlatform:async () => ({...target, version:'', content:input.expectedContent, canSave:true}),
        savePlatform:async (_target, evidence) => {
            assert.equal(evidence.expectedVersion, '');
            assert.equal(evidence.expectedContent, input.expectedContent);
            saves++;
            throw new Error('native response lost');
        },
        refreshMirror:async () => assert.fail('an empty platform version cannot advance the mirror'),
    };
    assert.equal((await createDatabasePublishJournal(directory, transport).publish(input)).state, 'PLATFORM_UNKNOWN');
    const restarted = createDatabasePublishJournal(directory, transport);
    const blocked = await restarted.publish({...input, operationId:'c'.repeat(64)});
    assert.equal(blocked.reason, 'VERSION_RESERVED');
    assert.equal(blocked.originalOperationId, input.operationId);
    assert.equal((await restarted.verify(input.workspaceKey, input.operationId)).reason, 'PLATFORM_BASE_UNCHANGED');
    assert.equal((await restarted.verify(input.workspaceKey, input.operationId, true)).state, 'CLOSED_UNCHANGED');
    assert.equal(saves, 1);
});

test('a new request based on the latest version cannot resend a rebased operation', async t => {
  const directory = fixture(t);
  let writes = 0;
  const transport = {
    readPlatform: async target => ({...target, version:'v1-current', content:'original', canSave:true}),
    savePlatform: async () => { writes++; throw new Error('response lost'); },
    refreshMirror: async () => assert.fail('no version was verified'),
  };
  const first = createDatabasePublishJournal(directory, transport);
  assert.equal((await first.publish(request)).state, 'PLATFORM_UNKNOWN');
  const restarted = createDatabasePublishJournal(directory, transport);
  const competing = await restarted.publish({...request, operationId:'b'.repeat(64), expectedVersion:'v1-current'});
  assert.equal(competing.state, 'NOT_WRITTEN');
  assert.equal(competing.reason, 'VERSION_RESERVED');
  assert.equal(competing.originalOperationId, request.operationId);
  assert.deepEqual(await restarted.verify(request.workspaceKey, competing.operationId), competing);
  const other = await restarted.publish({...request, workspaceKey:'projects.other', operationId:'c'.repeat(64),
    target:{...request.target, systemId:'SYS-2'}});
  assert.equal(other.state, 'NOT_WRITTEN');
  assert.equal(other.originalOperationId, undefined);
  assert.equal((await restarted.verify(request.workspaceKey, request.operationId)).state, 'PLATFORM_UNKNOWN');
  assert.equal(writes, 1);
});

test('an interruption after reservation leaves the original operation queryable without dispatch', async t => {
  const directory = fixture(t);
  let reads = 0;
  const transport = {
    readPlatform: async () => {reads++; return {...request.target, version:'v1', content:'original', canSave:true};},
    savePlatform: async () => assert.fail('must not dispatch'),
    refreshMirror: async () => assert.fail('must not refresh'),
  };
  const link = fs.linkSync;
  const interrupted = t.mock.method(fs, 'linkSync', (from, to) => {
    if (to.endsWith('.dispatch')) throw new Error('interrupted before dispatch');
    return link(from, to);
  });
  await assert.rejects(createDatabasePublishJournal(directory, transport).publish(request), /interrupted/);
  interrupted.mock.restore();
  const restarted = createDatabasePublishJournal(directory, transport);
  assert.equal((await restarted.verify(request.workspaceKey, request.operationId)).reason, 'DISPATCH_NOT_RECORDED');
  assert.equal((await restarted.publish(request)).state, 'NOT_WRITTEN');
  assert.equal(reads, 1);
  const competing = await restarted.publish({...request, operationId:'d'.repeat(64)});
  assert.equal(competing.originalOperationId, request.operationId);
  assert.equal(competing.state, 'NOT_WRITTEN');
});

test('changed content, wrong identity and a blocked checkout prevent rebinding', async t => {
  const directory = fixture(t);
  let actual = { ...request.target, version: 'v2', content: 'new content', canSave: true };
  const journal = createDatabasePublishJournal(directory, {
    readPlatform: async () => actual,
    savePlatform: async () => assert.fail('must not dispatch'),
    refreshMirror: async () => assert.fail('must not refresh'),
  });
  assert.equal((await journal.publish(request)).state, 'NOT_WRITTEN');
  assert.equal((await journal.publish(request)).reason, 'PLATFORM_VERSION_CHANGED');
  actual = { ...actual, dataSourceId: 'other' };
  await assert.rejects(journal.publish({ ...request, operationId: 'b'.repeat(64) }), /对象与审阅目标不一致/);
  actual = { ...request.target, version: 'v1', content: 'new content', canSave: true };
  assert.equal((await journal.publish({ ...request, operationId: 'c'.repeat(64) })).reason, 'PLATFORM_CONTENT_CHANGED');
  actual = { ...request.target, version: 'v2', content: 'original', canSave: false, blockedReason:'CHECKED_OUT_BY_OTHER' };
  assert.equal((await journal.publish({ ...request, operationId: 'd'.repeat(64) })).reason, 'CHECKED_OUT_BY_OTHER');
});

test('procedure comparison normalizes line endings and only one final line terminator', () => {
    const {target} = request;
    assert.equal(sourceHash(target, 'a\rb\r\n'), sourceHash(target, 'a\nb'));
    assert.notEqual(sourceHash(target, 'a\nb\n\n'), sourceHash(target, 'a\nb'));
    assert.notEqual(sourceHash(target, 'ab '), sourceHash(target, 'ab'));
});

test('preexisting procedure receipts still verify and retry with their original hashes', async t => {
    const directory = fixture(t);
    const input = {...request, content:'candidate\n'};
    const {workspaceKey, operationId, target, databaseBaseVersion, expectedVersion, expectedContent, content} = input;
    const sha256 = value => createHash('sha256').update(value).digest('hex');
    const file = path.join(directory, sha256(`${workspaceKey}\n${operationId}`) + '.json');
    const candidateHash = sha256(content);
    const fingerprint = sha256(JSON.stringify([target, undefined, databaseBaseVersion,
        expectedVersion, sha256(expectedContent), candidateHash]));
    fs.writeFileSync(file, JSON.stringify({
        workspaceKey, operationId, target, databaseBaseVersion, expectedVersion, candidateHash, fingerprint,
        state:'PLATFORM_UNKNOWN',
    }));
    fs.writeFileSync(file + '.dispatch', JSON.stringify({operationId}));
    fs.writeFileSync(file + '.accepted', JSON.stringify({version:'v2'}));
    let actual = 'candidate';
    const journal = createDatabasePublishJournal(directory, {
        readPlatform: async () => ({...target, version:'v2', content:actual}),
        savePlatform: async () => assert.fail('must not dispatch an existing operation'),
        refreshMirror: async () => ({verified:true}),
    });
    assert.equal((await journal.publish(input)).state, 'PLATFORM_UNKNOWN');
    assert.equal((await journal.verify(workspaceKey, operationId)).state, 'PLATFORM_UNKNOWN');
    actual = content;
    assert.equal((await journal.verify(workspaceKey, operationId)).state, 'VERIFIED');
    assert.equal((await journal.publish(input)).state, 'VERIFIED');
});

test('checkout failures keep the source unsaved and a fresh confirmation can retry the same revision', async t => {
    const directory = fixture(t);
    let actual = {...request.target, version:'v1', content:'original', canSave:false, blockedReason:'CHECKED_OUT_BY_OTHER'};
    let rejectCheckout = true;
    let writes = 0;
    const journal = createDatabasePublishJournal(directory, {
        readPlatform:async () => actual,
        savePlatform:async (_target, {operationId}) => {
            if (rejectCheckout) return {operationId, rejected:'CHECKOUT_UNVERIFIED'};
            writes++;
            actual = {...actual, version:'v2', content:'candidate'};
            return {operationId, version:'v2'};
        },
        refreshMirror:async () => ({verified:true}),
    });
    const missingCheckout = await journal.publish(request);
    assert.equal(missingCheckout.state, 'NOT_WRITTEN');
    assert.equal(missingCheckout.reason, 'CHECKED_OUT_BY_OTHER');

    actual = {...actual, canSave:true, blockedReason:undefined};
    const lostCheckout = await journal.publish({...request, operationId:'b'.repeat(64)});
    assert.equal(lostCheckout.state, 'NOT_WRITTEN');
    assert.equal(lostCheckout.reason, 'CHECKOUT_UNVERIFIED');
    assert.deepEqual(await journal.publish(request), missingCheckout);
    assert.equal(writes, 0);

    rejectCheckout = false;
    const next = {...request, operationId:'c'.repeat(64)};
    assert.equal((await journal.publish(next)).state, 'VERIFIED');
    assert.deepEqual(await journal.publish({...request, operationId:'b'.repeat(64)}), lostCheckout);
    assert.equal((await journal.publish(next)).state, 'VERIFIED');
    assert.equal(writes, 1);
});

test('explicit native PAGE and procedure rejections require an unchanged platform readback', async t => {
    const page = {
        ...request, operationId:'c'.repeat(64),
        target:{origin:request.target.origin, systemId:'SYS-1', pageId:'PG-FORM', pageAlias:'PG-FORM', pageType:'1', sourceId:'PG-FORM'},
        expectedContent:JSON.stringify({pageId:'PG-FORM', pageType:1, title:'before'}),
        content:JSON.stringify({pageId:'PG-FORM', pageType:1, title:'after'}),
    };
    const directory = fixture(t);
    const dependencies = {
        readPlatform:async target => ({...target, version:'v1', content:target.pageId ? page.expectedContent : 'original', canSave:true}),
        savePlatform:async (target, {operationId}) => ({operationId, rejected:'PLATFORM_SAVE_REJECTED', platformCode:7,
            ...(target.pageId ? {platformMessage:'控件 ID 重复：detail'} : {})}),
        refreshMirror:async () => assert.fail('an unwritten change cannot refresh the mirror'),
    };
    const journal = createDatabasePublishJournal(directory, dependencies);
    for (const candidate of [request, page]) {
        const result = await journal.publish(candidate);
        assert.equal(result.state, 'NOT_WRITTEN');
        assert.equal(result.reason, 'PLATFORM_SAVE_REJECTED');
        assert.equal(result.platformCode, 7);
        assert.equal(result.platformMessage, candidate === page ? '控件 ID 重复：detail' : undefined);
        const restarted = createDatabasePublishJournal(directory, dependencies);
        assert.deepEqual(restarted.status(candidate.workspaceKey, candidate.operationId), result);
    }
});

test('a PAGE with a durable save receipt reconciles the exact saved version without repeating the write', async t => {
    const directory = fixture(t);
    const target = {origin:request.target.origin, systemId:'SYS-1', pageId:'PG-FORM', pageAlias:'PG-FORM',
        pageType:'1', sourceId:'PG-FORM'};
    const model = title => JSON.stringify({pageId:target.pageId, pageType:1, title});
    const input = {...request, target, expectedContent:model('mirror'), content:model('candidate')};
    let saves = 0;
    const original = createDatabasePublishJournal(directory, {
        readPlatform:async () => {
            if (saves) throw new Error('first readback unavailable');
            return {...target, version:'v1', content:input.expectedContent, canSave:true};
        },
        savePlatform:async () => { saves++; return {operationId:input.operationId, version:'v2'}; },
        refreshMirror:async () => assert.fail('no readback reached the mirror'),
    });
    assert.equal((await original.publish(input)).state, 'PLATFORM_UNKNOWN');
    assert.equal(original.list(input.workspaceKey)[0].platformVersion, 'v2');

    let currentVersion = 'v3';
    let mirrorMatches = false;
    let mirrorChecks = 0;
    const returned = model('different saved body');
    const resumed = createDatabasePublishJournal(directory, {
        readPlatform:async () => ({...target, version:currentVersion, content:returned}),
        savePlatform:async () => assert.fail('readback must never save'),
        refreshMirror:async (_target, evidence) => {
            assert.equal(evidence.version,'v2');
            assert.equal(evidence.content,returned);
            mirrorChecks++;
            return {verified:mirrorMatches, workcopyState:'EDITED'};
        },
    });
    const verify = close => resumed.verify(input.workspaceKey,input.operationId,close);
    assert.equal((await verify()).state, 'PLATFORM_UNKNOWN');
    assert.equal(mirrorChecks, 0);
    currentVersion = 'v2';
    await assert.rejects(verify(true), /已返回保存回执/);
    const pending = await verify();
    assert.equal(pending.state, 'MIRROR_PENDING');
    assert.equal(pending.platformDiffers, true);
    mirrorMatches = true;
    const result = await verify();
    assert.equal(result.state, 'SAVED_WITH_DIFFERENCES');
    assert.equal(result.workcopyState, 'EDITED');
    assert.deepEqual(await verify(), result);
    assert.equal(mirrorChecks, 2);
    assert.equal(saves, 1);
});

test('checkout retains reviewed and submitted content across recovery and scopes the saved comparison', async t => {
    const directory = fixture(t);
    const target = {origin:request.target.origin, systemId:'SYS-1', pageId:'PG-FORM', pageAlias:'PG-FORM',
        pageType:'1', sourceId:'PG-FORM'};
    const model = title => JSON.stringify({pageId:target.pageId, pageType:1, title});
    const input = {...request, target, expectedContent:model('upstream'), reviewedContent:model('local'), content:model('merged')};
    const saved = model('platform');
    let calls = 0;
    const transport = {
        readPlatform:async () => {
            if (++calls === 1) return {...target, version:'v1', content:input.expectedContent, canSave:true};
            if (calls === 2) throw new Error('readback unavailable');
            return {...target, version:'v2', content:saved};
        },
        savePlatform:async () => ({operationId:input.operationId, version:'v2'}),
        refreshMirror:async (_target, evidence) => {
            assert.equal(evidence.reviewedContent, input.reviewedContent);
            assert.equal(evidence.submittedContent, input.content);
            return {verified:true};
        },
    };
    assert.equal((await createDatabasePublishJournal(directory, transport).publish(input)).state, 'PLATFORM_UNKNOWN');
    const resumed = createDatabasePublishJournal(directory, transport);
    const result = await resumed.verify(input.workspaceKey, input.operationId);
    assert.equal(result.state, 'SAVED_WITH_DIFFERENCES');
    assert.deepEqual(result.pageDifferences, {total:1, changes:[{pointer:'/title', kind:'modified'}]});
    const section = (before, after, canReapply) => ({total:1, formatCount:0, formatChanges:[],
        changes:[{pointer:'/title', kind:'modified', label:'标题', before:JSON.stringify(before), after:JSON.stringify(after), canReapply}]});
    assert.deepEqual(resumed.differences(input.workspaceKey, input.operationId), {
        submittedContent:input.content, actualContent:saved, target,
        pageDifferences:{total:1, changes:[{pointer:'/title', kind:'modified'}]},
        pageComparison:{submitted:section('upstream','merged',false),readback:section('merged','platform',true)},
    });
    assert.deepEqual(resumed.differences(input.workspaceKey, input.operationId, true), {baseContent:input.expectedContent});
    assert.throws(() => resumed.differences('projects.other', input.operationId), /ENOENT/);
    const file = path.join(directory, createHash('sha256').update(`${input.workspaceKey}\n${input.operationId}`).digest('hex') + '.json');
    fs.writeFileSync(`${file}.before`, JSON.stringify({version:'v1',content:model('tampered')}));
    assert.throws(() => resumed.differences(input.workspaceKey, input.operationId), /上传前平台正文与原审阅证据不一致/);
    // Older receipts carry the candidate and saved body, without the upload-before snapshot.
    delete result.hasBeforeContent;
    fs.writeFileSync(`${file}.verified`, JSON.stringify(result));
    assert.deepEqual(resumed.differences(input.workspaceKey, input.operationId).pageComparison,
        {submitted:null,readback:section('merged','platform',true)});
    assert.throws(() => resumed.differences(input.workspaceKey, input.operationId, true), /未保存上传前平台正文/);
});

test('an acknowledged PAGE save with exact canonical readback also supports the upload comparisons', async t => {
    const target = {origin:request.target.origin, systemId:'SYS-1', pageId:'PG-FORM', pageAlias:'PG-FORM',
        pageType:'1', sourceId:'PG-FORM'};
    const model = title => JSON.stringify({pageId:target.pageId, pageType:1, title});
    const input = {...request, target, expectedContent:model('old'), reviewedContent:model('new'), content:model('new')};
    let reads = 0;
    const journal = createDatabasePublishJournal(fixture(t), {
        readPlatform:async () => reads++ === 0
            ? {...target, version:'v1', content:input.expectedContent, canSave:true}
            : {...target, version:'v2', content:input.content},
        savePlatform:async () => ({operationId:input.operationId, acknowledged:true}),
        refreshMirror:async () => ({verified:true}),
    });
    assert.equal((await journal.publish(input)).state, 'VERIFIED');
    const {pageComparison} = journal.differences(input.workspaceKey, input.operationId);
    assert.equal(pageComparison.submitted.total, 1);
    assert.equal(pageComparison.readback.total, 0);
});

test('PAGE readback reports reordered collections and compares attributes by native member ID', async t => {
    const target = {origin:request.target.origin, systemId:'SYS-1', pageId:'PG-FORM', pageAlias:'PG-FORM',
        pageType:'1', sourceId:'PG-FORM'};
    const model = buttons => JSON.stringify({pageId:target.pageId, pageType:1, buttons});
    const submitted = model([{id:'A', name:'first'}, {id:'B', name:'second'}]);
    const saved = model([{id:'B', name:'first'}, {id:'A', name:'second'}]);
    const input = {...request, target, expectedContent:model([]), reviewedContent:submitted, content:submitted};
    let reads = 0;
    const journal = createDatabasePublishJournal(fixture(t), {
        readPlatform:async () => reads++ === 0
            ? {...target, version:'v1', content:input.expectedContent, canSave:true}
            : {...target, version:'v2', content:saved},
        savePlatform:async () => ({operationId:input.operationId, version:'v2'}),
        refreshMirror:async () => ({verified:true}),
    });
    const result = await journal.publish(input);
    assert.equal(result.state, 'SAVED_WITH_DIFFERENCES');
    assert.deepEqual(result.pageDifferences, {total:3, changes:[
        {pointer:'/buttons', kind:'collection'},
        {pointer:'/buttons/0/name', kind:'modified'},
        {pointer:'/buttons/1/name', kind:'modified'},
    ]});
});

test('an unresolved request with the original platform source can only be closed after a fresh exact reread', async t => {
    let content = 'original', saves = 0;
    const journal = createDatabasePublishJournal(fixture(t), {
        readPlatform:async () => ({...request.target, version:'v1', content, canSave:true}),
        savePlatform:async () => {saves++; throw new Error('response was lost');},
        refreshMirror:async () => assert.fail('closing a record cannot refresh the mirror'),
    });
    const {workspaceKey, operationId} = request;
    assert.equal((await journal.publish(request)).state, 'PLATFORM_UNKNOWN');
    assert.equal((await journal.verify(workspaceKey, operationId)).reason, 'PLATFORM_BASE_UNCHANGED');
    assert.equal(journal.status(workspaceKey, operationId).state, 'PLATFORM_UNKNOWN');
    assert.equal((await journal.publish({...request, operationId:'b'.repeat(64)})).reason, 'VERSION_RESERVED');

    content = 'other source';
    await assert.rejects(journal.verify(workspaceKey, operationId, true), /源码与上传前不一致/);
    assert.equal(journal.status(workspaceKey, operationId).state, 'PLATFORM_UNKNOWN');
    content = 'original';
    assert.equal((await journal.verify(workspaceKey, operationId, true)).state, 'CLOSED_UNCHANGED');
    assert.equal((await journal.verify(workspaceKey, operationId)).state, 'CLOSED_UNCHANGED');
    assert.equal(saves, 1);
    assert.equal((await journal.publish({...request, operationId:'c'.repeat(64)})).state, 'PLATFORM_UNKNOWN');
    assert.equal(saves, 2);
});

test('archiving an unattributed version requires the same observation and preserves the old reservation', async t => {
  const directory = fixture(t);
  const {workspaceKey, operationId} = request;
  let actual = {version:'v1', content:'original'}, writes = 0;
  const transport = {
    readPlatform:async target => ({...target, canSave:true, ...actual}),
    savePlatform:async () => {writes++; throw new Error('response lost');},
    refreshMirror:async () => assert.fail('no baseline advancement'),
  };
  const journal = createDatabasePublishJournal(directory, transport);
  await journal.publish(request);
  const check = proof => journal.verify(workspaceKey, operationId, false, proof);
  actual = {version:'v2', content:'candidate'};
  const result = await check();
  assert.equal(result.reason,'NO_MATCHING_RECEIPT');
  assert.equal(result.matchesCandidate,true);
  assert.match(result.archiveProof,/^[a-f0-9]{64}$/);
  for (const change of [{version:'v3'}, {content:'later'}, {funId:'other'}, {version:'v1'},
      {appliedOperationId:operationId}, {content:null}, {version:''}]) {
    actual = {version:'v2', content:'candidate', ...change};
    await assert.rejects(check(result.archiveProof), /归档/);
    assert.equal(journal.list(workspaceKey,true).length,1);
  }
  actual = {version:'v2', content:'later'};
  const later = await check();
  assert.equal(later.matchesCandidate,false);
  await assert.rejects(check('invalid'),/归档/);
  await assert.rejects(journal.verify(workspaceKey,operationId,true,later.archiveProof),/归档/);
  const archived = await check(later.archiveProof);
  assert.equal(archived.state,'CLOSED_UNATTRIBUTED');
  assert.equal(archived.receiptStatus, 'closed_unattributed');
  assert.equal(archived.localWrite, 'unchanged');
  assert.equal(archived.dispatchStatus, 'dispatched_unknown');
  assert.equal(archived.platformResult, 'unknown');
  assert.equal(archived.readbackStatus, 'unattributed');
  assert.deepEqual(archived.recoveryActions.map(item => [item.action, item.safeToRetry]), [['sync-and-re-review', false]]);
  assert.equal(archived.archiveProof, undefined);
  const {publicationStatus} = require('./database-publication');
  const visible = publicationStatus(archived);
  assert.equal(visible.observedVersion, 'v2');
  assert.equal(visible.matchesCandidate, false);
  assert.equal(visible.submittedContent, undefined);
  const restarted = createDatabasePublishJournal(directory, transport);
  assert.deepEqual(await restarted.verify(workspaceKey,operationId),archived);
  assert.deepEqual(restarted.list(workspaceKey,true),[]);
  assert.equal(restarted.list(workspaceKey).length,1);
  assert.deepEqual(publicationStatus(restarted.list(workspaceKey)[0]), visible);
  assert.deepEqual(publicationStatus(restarted.status(workspaceKey, operationId)), visible);
  actual = {version:'v1',content:'original'};
  assert.equal((await restarted.publish({...request,operationId:'c'.repeat(64)})).reason,'VERSION_RESERVED');
  assert.equal(writes,1);
});

test('read failures and same-version anomalies explain the blocker without granting archival', async t => {
  let failure, actual = {version:'v1', content:'original'};
  const journal = createDatabasePublishJournal(fixture(t), {
    readPlatform:async target => {
      if (failure) throw new Error(failure + ' private details');
      return {...target, canSave:true, ...actual};
    },
    savePlatform:async () => {throw new Error('response lost');},
  });
  await journal.publish(request);
  const check = () => journal.verify(request.workspaceKey, request.operationId);
  for (const [message,reason] of [['HTTP 403','READ_ACCESS_DENIED'],['未及时返回','READ_TIMEOUT'],
      ['原生只读核对失败','READ_FAILED'],['页签变化','READ_TARGET_MISMATCH'],['缺少正文','READ_INVALID_SOURCE']]) {
    failure = message;
    const result = await check();
    assert.equal(result.reason,reason);
    assert.equal(result.archiveProof,undefined);
    assert.doesNotMatch(JSON.stringify(result),/private details/);
  }
  failure = undefined;
  actual.content = 'candidate';
  assert.equal((await check()).reason,'SAME_VERSION_DIFFERENT_CONTENT');
  assert.equal((await check()).archiveProof,undefined);
  for (const receipt of [{acknowledged:true},{version:'v2'}]) {
    const acknowledged = createDatabasePublishJournal(fixture(t), {
      readPlatform:async target => ({...target, canSave:true, ...actual}),
      savePlatform:async () => ({operationId:request.operationId,...receipt}),
    });
    actual = {version:'v1',content:'original'};
    assert.equal((await acknowledged.publish(request)).reason,'RECEIPT_BASE_VERSION');
    actual = {version:'v3',content:'newer'};
    const result = await acknowledged.verify(request.workspaceKey, request.operationId);
    assert.equal(result.reason,receipt.version ? 'RECEIPT_VERSION_CHANGED' : 'READBACK_DIFFERS');
    assert.equal(result.state,'PLATFORM_UNKNOWN');
  }
});

test('archive persists the accepted version separately from the observation and keeps the old version occupied', async t => {
  const {publicationStatus} = require('./database-publication');
  const directory = fixture(t);
  const {workspaceKey,operationId} = request;
  let actual = {version:'v1', content:'original'}, writes = 0;
  const transport = {
    readPlatform:async target => ({...target,canSave:true,...actual}),
    savePlatform:async () => {writes++; return {operationId,version:'v2'};},
    refreshMirror:async () => assert.fail('never refresh an unattributed version'),
  };
  const journal = createDatabasePublishJournal(directory, transport);
  const accepted = await journal.publish(request);
  assert.equal(accepted.platformVersion,'v2');
  const id = 'b'.repeat(64);
  const blocked = await journal.publish({...request,operationId:id});
  assert.equal(blocked.reason,'VERSION_RESERVED');
  assert.equal(blocked.originalOperationId,operationId);
  assert.equal(publicationStatus(blocked).originalState,'PLATFORM_UNKNOWN');
  assert.equal(blocked.recoveryActions[0].action,'check-original-operation');
  actual = {version:'v3', content:'later'};
  const pending = await journal.verify(workspaceKey,operationId);
  assert.equal(pending.reason,'RECEIPT_VERSION_CHANGED');
  const archived = await journal.verify(workspaceKey,operationId,false,pending.archiveProof);
  const reopened = createDatabasePublishJournal(directory, transport);
  for (const item of [archived,reopened.status(workspaceKey,operationId),await reopened.verify(workspaceKey,operationId)]) {
    const visible = publicationStatus(item);
    assert.equal(visible.state,'CLOSED_UNATTRIBUTED');
    assert.equal(visible.platformVersion,'v2');
    assert.equal(visible.observedVersion,'v3');
    assert.equal(visible.platformResult,'unknown');
    assert.equal(visible.dispatchStatus,'dispatched_accepted');
  }
  assert.deepEqual(reopened.list(workspaceKey,true),[]);
  actual = {version:'v1',content:'original'};
  for (const item of [reopened.status(workspaceKey,id),await reopened.publish({...request,operationId:'c'.repeat(64)})]) {
    const visible = publicationStatus(item);
    assert.equal(visible.reason,'VERSION_RESERVED');
    assert.equal(visible.originalState,'CLOSED_UNATTRIBUTED');
    assert.equal(visible.dispatchStatus,'not_dispatched');
    assert.deepEqual(visible.recoveryActions.map(a=>[a.action,a.safeToRetry]),[['sync-and-re-review',false]]);
  }
  const cross = publicationStatus(await reopened.publish({...request,workspaceKey:'projects.other',operationId:'d'.repeat(64)}));
  assert.equal(cross.reason,'VERSION_RESERVED');
  assert.equal(cross.originalOperationId,undefined);
  assert.equal(cross.originalState,undefined);
  assert.equal(writes,1);
});

test('an absent reservation owner keeps the version blocked without losing the rest of the history', async t => {
  const {publicationStatus} = require('./database-publication');
  const directory = fixture(t);
  const {workspaceKey, operationId} = request;
  let writes = 0;
  const transport = {
    readPlatform:async target => ({...target, canSave:true, version:'v1', content:'original'}),
    savePlatform:async () => { writes++; return {operationId, version:'v2'}; },
    refreshMirror:async () => assert.fail('the reserved version must stay blocked'),
  };
  const journal = createDatabasePublishJournal(directory, transport);
  await journal.publish(request);
  const id = 'b'.repeat(64);
  await journal.publish({...request, operationId:id});
  const file = path.join(directory, createHash('sha256').update(workspaceKey + '\n' + operationId).digest('hex') + '.json');
  const original = fs.readFileSync(file);
  fs.renameSync(file, file + '.backup');
  const reopened = createDatabasePublishJournal(directory, transport);
  const next = await reopened.publish({...request, operationId:'c'.repeat(64)});
  const items = reopened.list(workspaceKey);
  assert.equal(items.length, 2);
  for (const record of [next, reopened.status(workspaceKey, id), ...items]) {
    const visible = publicationStatus(record);
    assert.equal(visible.reason, 'VERSION_RESERVED');
    assert.equal(visible.originalOperationId, operationId);
    assert.equal(visible.originalState, 'UNAVAILABLE');
    assert.equal(visible.dispatchStatus, 'not_dispatched');
    assert.equal(visible.recoveryActions[0].safeToRetry, false);
    assert.match(visible.recoveryActions[0].label, /缺失.*勿.*上传/);
  }
  assert.equal(writes, 1);
  fs.writeFileSync(file, 'broken');
  assert.throws(() => reopened.status(workspaceKey, id), SyntaxError);
  fs.writeFileSync(file, JSON.stringify({...JSON.parse(original), workspaceKey:'projects.other'}));
  assert.throws(() => reopened.status(workspaceKey, id), /占用不一致/);
  fs.writeFileSync(file, original);
  assert.equal(reopened.status(workspaceKey, id).originalState, 'PLATFORM_UNKNOWN');
  assert.equal(writes, 1);
});

test('an accepted version stays visible after archival without changing the unknown platform result', async t => {
  const directory = fixture(t);
  let version = 'v1';
  const journal = createDatabasePublishJournal(directory, {
    readPlatform:async target => ({...target,canSave:true,version,content:'original'}),
    savePlatform:async () => ({operationId:request.operationId,version:'v2'}),
    refreshMirror:async () => assert.fail('no baseline for a later platform version'),
  });
  assert.equal((await journal.publish(request)).platformVersion,'v2');
  version = 'v3';
  const unknown = await journal.verify(request.workspaceKey,request.operationId);
  assert.equal(unknown.platformVersion,'v2');
  const archived = await journal.verify(request.workspaceKey,request.operationId,false,unknown.archiveProof);
  assert.deepEqual([archived.state,archived.platformVersion,archived.observedVersion,archived.platformResult],
    ['CLOSED_UNATTRIBUTED','v2','v3','unknown']);
});
