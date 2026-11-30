const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const vm = require("node:vm");
const core = require("./fields-mover-core");

function mover(source, fetch = async () => { throw new Error("unexpected platform request"); }) {
  let current = source;
  let currentPage = "PG-FIXTURE";
  const code = fs.readFileSync(require.resolve("./page-bridge.js"), "utf8");
  const selected = {get children() {return current.children || [];}, querySelector: selector =>
    current.columns && selector === ".input-box" ? null : {querySelectorAll: () => []}};
  const context = { window: { GuthonFieldsMoverCore: core }, getVueInstance: element => element?.vue || current,
    getCurrentPageCode: () => currentPage, isVisible: () => true, fetch, URLSearchParams, AbortSignal,
    document: { querySelectorAll: () => [selected] } };
  vm.runInNewContext(code.slice(code.indexOf("  function toFormBody"), code.indexOf("  function collectMatches")), context);
  vm.runInNewContext(code.slice(code.indexOf("  let copiedFields = null;"), code.indexOf("  function getAllVueInstances()")), context);
  return { context, select: (value) => { current = value; }, openPage: id => { currentPage = id; } };
}

test("hidden fields are selectable and paste into hideFields with cross-list deduplication", async () => {
  const source = { fields: [{ fieldId: "A", label: "Visible" }], hideFields: [
    { fieldId: "B", label: "Hidden", pageEvents: { onChangeScript: "@inherit();" }, superPageEvents: {} },
    { fieldId: "C" }
  ] };
  const { context, select } = mover(source);
  assert.deepEqual(JSON.parse(JSON.stringify(context.readFieldsMoverSource())), [
    { index: 0, label: "Visible", fieldId: "A", hidden: false },
    { index: 1, label: "Hidden", fieldId: "B", hidden: true },
    { index: 2, label: "C", fieldId: "C", hidden: true }
  ]);
  await context.copyFieldsMoverSource({ indexes: [0, 1, 2, 1] });
  const target = { fields: [{ fieldId: "C" }], hideFields: [{ fieldId: "A" }] };
  select(target);
  const result = context.pasteFieldsMoverSource();
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { pasted: 1, duplicate: 2, invalid: 0 });
  assert.equal(target.fields.length, 1);
  assert.equal(target.hideFields[1].fieldId, "B");
  assert.equal(target.hideFields[1].pageEvents.onChangeScript, "");
  assert.equal(source.hideFields[0].pageEvents.onChangeScript, "@inherit();");
  assert.equal(context.pasteFieldsMoverSource().pasted, 0);
});

test("field copy recovers product scripts from the exact native PAGE component in one read", async () => {
  const pageId = "PG-FIXTURE", version = "designer-version", systemId = "SYS-FIXTURE";
  const live = { columns: [{ fieldId: "PR_ITEM", type: "text", id: "field-a",
    pageEvents: { onChangeScript: "@inherit();\nunsavedProjectChange();" } }], hideFields: [
    { fieldId: "PR_HIDDEN", type: "text", serviceEvents: { beforeSaveScript: "@inherit();" } },
    { fieldId: "PR_LOCAL", type: "text", pageEvents: { onChangeScript: "inherit();" },
      superPageEvents: { onChangeScript: "designerParent();" } }
  ], $parent: { pageId, pageVersion: version, systemId, pageBean: {pageId} } };
  const component = { info: {guid: "selected-component"}, $refs: {
    gdTableBase: {form: {id: "table-id"}, $refs: {table: live}}
  } };
  live.children = [{classList: {contains: type => type === "table-main"}, vue: component}];
  const saved = {type: "table-main", id: "table-id", guid: "selected-component", fields: [
    {...live.columns[0], pageEvents: {onChangeScript: "savedProjectChange();"},
      superPageEvents: {onChangeScript: "productChange();"}},
    {...live.hideFields[0], superServiceEvents: {beforeSaveScript: "productSave();"}},
    {...live.hideFields[1], superPageEvents: {onChangeScript: "savedParent();"}}
  ]};
  const decoy = {...saved, guid: "other-component", id: "other-table",
    fields: [{...saved.fields[0], superPageEvents: {onChangeScript: "wrongParent();"}}]};
  const bean = {pageId, systemId, views: {rows: [{component: decoy}, {component: saved}]}};
  const calls = [];
  const { context, select } = mover(live, async (url, request) => {
    calls.push({url, method: request.method, credentials: request.credentials, body: request.body.toString()});
    return {ok: true, text: async () => JSON.stringify({code: 0, data: {bean, version}})};
  });
  assert.equal((await context.copyFieldsMoverSource({indexes: [2]})).copied, 1);
  assert.equal(calls.length, 0);
  assert.equal((await context.copyFieldsMoverSource({indexes: [0, 1, 2]})).copied, 3);
  assert.deepEqual(calls, [{url: "/develop/dev/pages/getPageModuleXml.htm", method: "POST",
    credentials: "include", body: "pageId=PG-FIXTURE"}]);
  const target = { columns: [], hideFields: [] };
  select(target);
  assert.equal(context.pasteFieldsMoverSource().pasted, 3);
  assert.equal(target.columns[0].pageEvents.onChangeScript, "productChange();\nunsavedProjectChange();");
  assert.equal(target.hideFields[0].serviceEvents.beforeSaveScript, "productSave();");
  assert.equal(target.hideFields[1].pageEvents.onChangeScript, "designerParent();");
  assert.equal(live.columns[0].pageEvents.onChangeScript, "@inherit();\nunsavedProjectChange();");
});

test("missing or unverified product scripts report the field and event before copying the batch", async () => {
  const pageId = "PG-FIXTURE", version = "designer-version";
  const live = {param: {id: "form-id"}, fields: [{fieldId: "GOOD"}, {fieldId: "PR_ITEM", id: "field-a",
    pageEvents: {onChangeScript: "@inherit();"}}], $parent: {pageId, pageVersion: version, pageBean: {pageId}}};
  live.children = [{classList: {contains: type => type === "input-box"}, vue: {
    info: {guid: "form-guid"}, $refs: {gdInputBox: live}
  }}];
  const saved = {type: "input-box", id: "form-id", guid: "form-guid", fields: [
    {...live.fields[1], superPageEvents: {onChangeScript: "product();"}}
  ]};
  const fixture = (component, overrides = {}) => ({version,
    bean: {pageId, views: {rows: [{component}]}}, ...overrides});
  const missing = /字段 PR_ITEM 的 pageEvents\.onChangeScript 缺少产品继承源码/;
  const scenarios = [
    fixture(saved, {version: "other-version"}),
    fixture({...saved, guid: "other-component"}),
    fixture({...saved, fields: [{...saved.fields[0], id: "other-field"}]}),
    fixture({...saved, fields: [...saved.fields, ...saved.fields]}),
    fixture({...saved, fields: live.fields}),
    null
  ];
  for (const data of scenarios) {
    const {context} = mover(live, async () => {
      if (!data) throw new Error("network error");
      return {ok: true, text: async () => JSON.stringify({code: 0, data})};
    });
    await assert.rejects(context.copyFieldsMoverSource({indexes: [0, 1]}), missing);
    assert.throws(() => context.pasteFieldsMoverSource(), /没有已复制的字段/);
  }
});

const batch = {
  format: "guthon-database-page-fields-v1", pageId: "PG-FIXTURE", component: "mainTable", componentType: "table-main",
  anchors: [{fieldId: "A", id: "field-a"}, {fieldId: "B", id: "field-b"}],
  updates: [
    {identity: {fieldId: "A", id: "field-a"}, type: "text", changes: [
      {path: ["width"], before: 100, after: 120},
      {path: ["pageEvents", "onChangeScript"], before: "old();", after: "new();"}
    ]},
    {identity: {fieldId: "B", id: "field-b"}, type: "text", changes: [
      {path: ["label"], before: "Old label", after: "New label"}
    ]}
  ],
  additions: [{field: {fieldId: "C", id: "field-c", type: "text"}, hidden: true}]
};

function designerTable() {
  return {columns: [{fieldId: "A", id: "field-a", type: "text", width: 100,
    pageEvents: {onChangeScript: "old();", getCellStyleScript: "keep();"}}],
  hideFields: [{fieldId: "B", id: "field-b", type: "text", label: "Old label", width: 95}]};
}

test("local clipboard preview applies existing and hidden fields together while keeping unrelated settings", () => {
  const table = designerTable();
  const {context} = mover(table);
  const text = JSON.stringify(batch);
  const [visible] = table.columns;
  const preview = context.previewLocalFieldBatch({text});
  assert.equal(preview.changes.length, 3);
  assert.equal(preview.additions.length, 1);
  assert.equal(visible.width, 100);
  assert.equal(table.hideFields[0].label, "Old label");
  const result = context.applyLocalFieldBatch({id: preview.id});
  assert.equal(result.changed, 3);
  assert.equal(result.added, 1);
  assert.equal(table.columns[0], visible);
  assert.equal(visible.width, 120);
  assert.deepEqual(visible.pageEvents, {onChangeScript: "new();", getCellStyleScript: "keep();"});
  assert.equal(table.hideFields[0].width, 95);
  assert.equal(table.hideFields[0].label, "New label");
  assert.equal(table.hideFields[1].fieldId, "C");
  assert.throws(() => context.applyLocalFieldBatch({id: preview.id}), /重新预览/);
  const retry = context.previewLocalFieldBatch({text});
  assert.equal(retry.changes.length + retry.additions.length, 0);
  assert.equal(retry.already, 4);
});

test("local field batch refuses mismatched pages, changed selections and conflicts before any edit", () => {
  const table = designerTable();
  const {context, select, openPage} = mover(table);
  const text = JSON.stringify(batch);
  openPage("PG-OTHER");
  assert.throws(() => context.previewLocalFieldBatch({text}), /PG-FIXTURE/);
  openPage(batch.pageId);
  const preview = context.previewLocalFieldBatch({text});
  select(designerTable());
  assert.throws(() => context.applyLocalFieldBatch({id: preview.id}), /目标组件已变化/);
  select(table);
  const confirmed = context.previewLocalFieldBatch({text});
  table.hideFields[0].label = "Changed in browser";
  assert.throws(() => context.applyLocalFieldBatch({id: confirmed.id}), /字段 B.*已在设计器中变化/);
  assert.equal(table.columns[0].width, 100);
  assert.equal(table.hideFields.length, 1);
  table.columns[0].id = "different-field";
  assert.throws(() => context.previewLocalFieldBatch({text}), /来源组件不匹配/);
  assert.throws(() => context.previewLocalFieldBatch({text: text.replace('"width"', '"__proto__"')}), /请粘贴 Nexus/);
});

test("first fields reach the native lists read by search, input and table serializers", () => {
  for (const componentType of ["search-box", "input-box", "table-main", "table-item"]) {
    const table = componentType.startsWith("table-");
    const actualFields = [];
    const owner = table ? {columns: actualFields} : {param: {id: "target"}, fields: actualFields};
    const refs = table ? {gdTableBase: {form: {id: "target"}, $refs: {table: owner}}} : {gdInputBox: owner};
    const component = {info: {guid: "other-guid"}, $refs: refs};
    const host = {classList: {contains: type => type === componentType}, vue: component};
    const {context} = mover({children: [host]});
    const input = {...batch, component: "query", componentType, updates: [], anchors: [],
      additions: [{...batch.additions[0], hidden: false}],
      componentIdentity: {id: "target", guid: "native-guid"}};
    const text = JSON.stringify(input);
    assert.throws(() => context.previewLocalFieldBatch({text}), /原生身份/);
    assert.throws(() => context.previewLocalFieldBatch({text: JSON.stringify({...input, componentIdentity: undefined})}),
      /请粘贴 Nexus/);
    component.info.guid = "native-guid";
    const preview = context.previewLocalFieldBatch({text});
    assert.equal(preview.additions.length, 1);
    assert.equal(actualFields.length, 0);
    const params = table ? refs.gdTableBase.form : owner.param;
    params.id = "different-id";
    assert.throws(() => context.applyLocalFieldBatch({id: preview.id}), /原生身份/);
    assert.equal(actualFields.length, 0);
    params.id = "target";
    const confirmed = context.previewLocalFieldBatch({text});
    assert.equal(context.applyLocalFieldBatch({id: confirmed.id}).added, 1);
    assert.equal(actualFields[0].fieldId, "C");
  }
});

test("table columns and missing target hidden array use the same copy flow", async () => {
  const source = { columns: [{ fieldId: "A" }], hideFields: [{ fieldId: "B" }] };
  const { context, select } = mover(source);
  await context.copyFieldsMoverSource({ indexes: [0, 1] });
  let reactiveSets = 0;
  const target = { columns: [], $set: (object, key, value) => { reactiveSets++; object[key] = value; } };
  select(target);
  assert.equal(context.pasteFieldsMoverSource().pasted, 2);
  assert.equal(target.columns[0].fieldId, "A");
  assert.equal(target.hideFields[0].fieldId, "B");
  assert.equal(reactiveSets, 1);
});
