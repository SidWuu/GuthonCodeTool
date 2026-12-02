const MAX_VISIBLE_CHANGES = 24;
const pageIdentity = new Set(['pageId','pageType','pageAliasId','systemId','mkId','superPageId','isProduct']);
const nativeIdentity = new Set(['id','guid','fieldId','fdId','tbId']);
const labels = {
    ownerSystemId:'选择框归属系统', selectBox:'选择框配置', title:'标题', name:'名称', label:'显示名称',
    fields:'字段集合', buttons:'按钮集合', pks:'主键集合', type:'控件类型', dataType:'控件数据类型', ctName:'数据源字段类型',
    isHide:'隐藏', isMust:'必填', isNeedSum:'启用汇总', width:'宽度', isDisabled:'禁用', params:'参数',
};
const fieldDefaults = {
    'search-box': {colGroupType:1,isDisabled:0,isEndDate:0,isHide:0,isImageUpload:0,isLike:0,isMust:0,validId:''},
    'input-box': {colGroupType:1,isDisabled:0,isEndDate:0,isHide:0,isImageUpload:0,isLike:0,isMust:0},
    'table-main': {colGroupType:1,isHide:0,isMust:0,autoHeight:0,editable:0,isSum:0,sumSql:'',useTableFieldName:0,validId:''},
};

function memberKey(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    for (const key of ['id','fieldId','guid']) {
        const id = value[key];
        if ((typeof id === 'string' && id.trim()) || Number.isSafeInteger(id)) return key + ':' + id;
    }
    return memberKey(value.component);
}

function pointerFor(parts) {
    return parts.length ? '/' + parts.map(part => part.replaceAll('~','~0').replaceAll('/','~1')).join('/') : '';
}

function formatChange(left, right, parts, {componentType, fieldType}) {
    if (left !== undefined && right !== undefined || parts[0] !== 'views') return false;
    const key = parts.at(-1), value = left ?? right;
    if (componentType === 'table-main' && parts.at(-3) === 'component' && parts.at(-2) === 'params'
        && key === 'isNeedSum' && value === 0) return true;
    if (parts.at(-4) !== 'component') return false;
    const data = JSON.stringify(value);
    if (componentType === 'table-main' && parts.at(-3) === 'buttons') {
        return (key === 'authHide' && data === '{"hideType":0,"isUse":0}')
            || (key === 'isInGlobalTran' && value === 0)
            || (['params','serviceEvents'].includes(key) && data === '{}');
    }
    if (parts.at(-3) !== 'fields' || !['text','date','select'].includes(fieldType)) return false;
    const defaults = fieldDefaults[componentType];
    if (!defaults) return false;
    if (Object.hasOwn(defaults,key) && value === defaults[key]) return true;
    if (['pageEvents','fileInput','params'].includes(key) && data === '{}') return true;
    return key === 'selectBox' && fieldType !== 'select' && data === '{"forceSelection":1}';
}

function preview(value) {
    if (value === undefined) return '（缺省）';
    const text = JSON.stringify(value);
    return text.length <= 160 ? text : text.slice(0,157) + '…';
}

function comparePageModels(before, after, readback) {
    const changes = [], formatChanges = [], priorityChanges = [];
    let total = 0, formatCount = 0;
    function add(parts, left, right, scope, collection = false) {
        const key = parts.at(-1) || '';
        const pointer = pointerFor(parts);
        const format = readback && !collection && formatChange(left,right,parts,scope);
        if (format) formatCount++;
        else total++;
        const list = format ? formatChanges : key === 'ownerSystemId' ? priorityChanges : changes;
        if (list.length >= MAX_VISIBLE_CHANGES || pointer.length > 384) return;
        const structured = value => value !== null && typeof value === 'object';
        list.push({
            pointer,
            kind:collection ? 'collection' : left === undefined ? 'added' : right === undefined ? 'removed' : 'modified',
            label:[scope.label, labels[key] || key || '页面结构'].filter(Boolean).join(' · '),
            before:preview(left), after:preview(right),
            canReapply:Boolean(readback && pointer && !format && !collection
                && !pageIdentity.has(parts[0]) && !nativeIdentity.has(key) && !structured(left) && !structured(right)),
        });
    }
    function compare(left, right, parts = [], scope = {}) {
        if (left === right) return;
        if (Array.isArray(left) && Array.isArray(right)) {
            const candidates = left.map(memberKey), actual = right.map(memberKey);
            const indexed = new Map(candidates.map((key,index) => [key,left[index]]));
            if (!candidates.every(Boolean) || indexed.size !== left.length
                || !actual.every(Boolean) || new Set(actual).size !== right.length) {
                if (JSON.stringify(left) !== JSON.stringify(right)) add(parts,left,right,scope,true);
                return;
            }
            if (left.length !== right.length || actual.some((key,index) => candidates[index] !== key)) add(parts,left,right,scope,true);
            for (const [index,key] of actual.entries()) {
                if (indexed.has(key)) compare(indexed.get(key),right[index],[...parts,String(index)],scope);
            }
            return;
        }
        if (left && right && typeof left === 'object' && typeof right === 'object'
            && !Array.isArray(left) && !Array.isArray(right)) {
            if (parts.at(-1) === 'component') scope = {...scope, componentType:left.type === right.type ? right.type : undefined};
            if (parts.at(-2) === 'fields' || parts.at(-2) === 'buttons') {
                scope = {...scope, fieldType:left.type === right.type ? right.type : undefined,
                    label:right.label || right.disName || right.name || right.fieldId || left.label || scope.label};
            }
            for (const key of new Set([...Object.keys(left),...Object.keys(right)])) {
                compare(Object.hasOwn(left,key) ? left[key] : undefined,Object.hasOwn(right,key) ? right[key] : undefined,[...parts,key],scope);
            }
            return;
        }
        add(parts,left,right,scope);
    }
    compare(before,after);
    return {total,formatCount,changes:[...priorityChanges,...changes].slice(0,MAX_VISIBLE_CHANGES),formatChanges};
}

module.exports = {comparePageModels};
