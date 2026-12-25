const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("./page-bridge.js"), "utf8");

function fixture({ native = false, nativeButton = false } = {}) {
    const calls = [];
    const errors = [];
    const listeners = new Map();
    const tabs = ["legacy_package_a", "legacy_package_b"].map((procedureId, index) => ({
        id: `${procedureId}@save`,
        data: { procedureId },
        funId: "save",
        dataSourceId: `DS-${index + 1}`
    }));
    let selected = null;
    let treeLoaded;
    const tree = {
        nodeKey: "id",
        getNode(id) {
            const data = tabs.find(tab => tab.id === id);
            return { data, parent: { level: 2, expand: (_callback, parents) => calls.push(["expand", id, parents]) } };
        },
        setCurrentKey(id) { selected = id; },
        $el: {
            querySelector: () => ({ scrollIntoView: () => calls.push(["scroll", selected]) })
        }
    };
    const developVm = {
        curTabPageName: tabs[0].id,
        dataSourceId: tabs[0].dataSourceId,
        openTabs: tabs,
        $refs: { tree },
        $gUtil: { error: message => errors.push(message) },
        $nextTick: async () => {},
        getScriptTreeNode(procedureId, funId) {
            calls.push(["lookup", this.dataSourceId, procedureId, funId]);
            return tabs.find(tab => tab.id === `${procedureId}@${funId}` && tab.dataSourceId === this.dataSourceId);
        },
        loadProcTree(callback) {
            calls.push(["load", this.dataSourceId]);
            treeLoaded = callback;
        }
    };
    if (native) developVm.toLocation = () => {};
    const heads = tabs.map(tab => {
        const head = { prepend(button) { this.button = button; } };
        head.parentElement = {
            closest: () => ({ id: `pane-${tab.id}` }),
            querySelector: () => nativeButton || head.button,
            getBoundingClientRect: () => ({ width: 100, height: developVm.curTabPageName === tab.id ? 100 : 0 })
        };
        return head;
    });
    const root = { __vue__: developVm, querySelectorAll: () => heads };
    const window = { addEventListener() {}, removeEventListener() {} };
    vm.runInNewContext(source, {
        window,
        location: { href: "https://platform.example/guthon/" },
        GuthonBridgeHost: { isAllowed: () => true },
        CSS: { highlights: new Map() },
        getComputedStyle: () => ({}),
        setTimeout,
        clearTimeout,
        document: {
            querySelector: () => root,
            querySelectorAll: selector => selector === ".guthon-bridge-procedure-locate" ? heads.map(head => head.button).filter(Boolean) : [],
            createElement: () => ({
                setAttribute() {}, appendChild() {}, isConnected: true,
                addEventListener(_type, click) { this.click = click; },
                remove() { this.isConnected = false; }
            }),
            addEventListener: (type, listener) => listeners.set(type, listener),
            removeEventListener: type => listeners.delete(type)
        }
    });
    return { window, calls, errors, heads, tabs, developVm, tree, listeners, finishLoad: () => treeLoaded() };
}

test("legacy header locator selects the exact active function and expands its ancestors without reopening it", async () => {
    const f = fixture();
    const button = f.heads[0].button;
    f.listeners.get("pointerdown")();
    assert.equal(f.heads[0].button, button);
    assert.equal(button.title, "定位当前过程函数");
    await f.heads[1].button.click();
    assert.deepEqual(f.calls, []);
    await button.click();
    assert.deepEqual(f.calls, [
        ["lookup", "DS-1", "legacy_package_a", "save"],
        ["expand", "legacy_package_a@save", true],
        ["scroll", "legacy_package_a@save"]
    ]);
    f.window.__guthonPageBridgeCleanup();
    assert.equal(button.isConnected, false);
});

test("legacy locator switches to the tab's data source and ignores stale results after a tab change", async () => {
    const f = fixture();
    f.developVm.curTabPageName = f.tabs[1].id;
    const button = f.heads[1].button;
    const pending = button.click();
    assert.equal(button.disabled, true);
    await button.click();
    assert.deepEqual(f.calls, [["load", "DS-2"]]);
    f.finishLoad();
    await pending;
    assert.deepEqual(f.calls.slice(1), [
        ["lookup", "DS-2", "legacy_package_b", "save"],
        ["expand", "legacy_package_b@save", true],
        ["scroll", "legacy_package_b@save"]
    ]);

    f.developVm.curTabPageName = f.tabs[0].id;
    const stale = f.heads[0].button.click();
    f.developVm.curTabPageName = f.tabs[1].id;
    f.finishLoad();
    await stale;
    assert.deepEqual(f.calls.slice(4), [["load", "DS-1"]]);
    assert.equal(f.heads[0].button.disabled, false);
});

test("legacy locator reports a missing exact node without selecting a same-name function", async () => {
    const f = fixture();
    f.tree.getNode = () => ({ data: f.tabs[1] });
    await f.heads[0].button.click();
    assert.deepEqual(f.calls, [["lookup", "DS-1", "legacy_package_a", "save"]]);
    assert.match(f.errors[0], /过程树中未找到当前函数/);
});

test("a native locator needs no injected copy", () => {
    for (const options of [{ native: true }, { nativeButton: true }]) {
        const f = fixture(options);
        assert.ok(f.heads.every(head => !head.button));
    }
});
