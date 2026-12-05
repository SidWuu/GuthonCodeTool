function matches(item, query) {
    const {object}=item;
    return [item.label,item.code,object?.name,object?.sourceName,object?.sourceId,object?.funId,
        object?.path,object?.sourcePath,item.sourcePrefix]
        .some(value=>typeof value==='string' && value.toLocaleLowerCase().includes(query));
}

function filterBranches(item) {
    const branches=[];
    for(let node=item;node;node=node.parent) {
        if(node.branchKey!==undefined)branches.unshift(node);
    }
    return branches;
}

function sourceFilterScope(item) {
    if(item?.branchKey===undefined)return;
    const branches=filterBranches(item);
    return {path:branches.map(node=>node.branchKey),label:branches.map(node=>node.label).join(' / ')};
}

function filterChildren(items, text='', parent, scope) {
    const query=text.trim().toLocaleLowerCase();
    if(!query)return items;
    let boundary;
    if(scope) {
        const branches=filterBranches(parent);
        const length=scope.path.length;
        if(branches.slice(0,length).some((node,index)=>node.branchKey!==scope.path[index]))return [];
        if(branches.length<length) {
            const next=scope.path[branches.length];
            return items.filter(item=>item.branchKey===next || item.kind==='message');
        }
        boundary=branches[length-1];
    }
    for(let ancestor=parent;ancestor && ancestor!==boundary;ancestor=ancestor.parent) {
        if(matches(ancestor,query))return items;
    }
    const contains=item=>matches(item,query) || (Array.isArray(item.children) && item.children.some(contains));
    return items.filter(item=>item.kind==='message' || contains(item));
}

module.exports={filterChildren,sourceFilterScope};
