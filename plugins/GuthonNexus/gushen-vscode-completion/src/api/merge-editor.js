'use strict';

const {createHash,randomUUID}=require('node:crypto');
const path=require('node:path');

const MERGE_SCHEME='guthon-api-merge';
const fields=['base','local','remote','candidate'];
const pageSize=50000;
const hash=content=>createHash('sha256').update(content).digest('hex');

async function readVersions(run,key,review) {
  const text={base:'',local:'',remote:'',candidate:''};
  let offset=0, lengths;
  for(;;) {
    const part=await run(key,'conflict',{path:review.path,view:'merge',offset,maxChars:pageSize});
    if (!part || !part.lengths || part.offset!==offset ||
        ['path','sourceHash','remoteHash','reviewHash','baseHash','ancestorHash','draftHash','baseKnown'].some(k=>part[k]!==review[k])) {
      throw new Error('合并审阅期间版本已变化，请重新比较');
    }
    lengths ||= part.lengths;
    for(const field of fields) {
      const length=lengths[field];
      if (!Number.isSafeInteger(length) || length<0 || part.lengths[field]!==length ||
          typeof part[field]!=='string' || [...part[field]].length!==Math.max(0,Math.min(pageSize,length-offset))) {
        throw new Error('合并审阅内容不完整');
      }
      text[field]+=part[field];
    }
    const end=offset+pageSize;
    if (part.nextOffset!==(fields.some(k=>lengths[k]>end) ? end : null)) throw new Error('合并审阅分页不完整');
    if(part.nextOffset===null)break;
    offset=end;
  }
  if(hash(text.local)!==review.sourceHash || hash(text.remote)!==review.remoteHash ||
      (review.baseKnown ? hash(text.base)!==(review.ancestorHash || review.baseHash) : text.base!=='') ||
      (review.draftHash && hash(text.candidate)!==review.draftHash)) throw new Error('合并审阅内容与版本不一致');
  return text;
}

// Both comparisons use the native diff editor. Only the right-hand candidate
// is editable. Saving it never resolves the conflict or updates the checkout.
class MergeEditor {
  constructor(vscode,run,diff,editorState) {
    this.vscode=vscode;
    this.run=run;
    this.diff=diff;
    this.editorState=editorState;
    this.sessions=new Map();
    this.changed=new vscode.EventEmitter();
    this.onDidChangeFile=this.changed.event;
    this.registrations=[
      vscode.workspace.registerFileSystemProvider(MERGE_SCHEME,this,{isCaseSensitive:true}),
      vscode.workspace.onDidCloseTextDocument(document=>{
        const entry=this.documentEntry(document);
        if(!entry)return;
        this.trackDraft(entry,document,false);
        this.sessions.delete(document.uri.path);
      }),
      vscode.workspace.onDidSaveTextDocument(document=>{
        const entry=this.documentEntry(document);
        if(!entry || !entry.binding.saved || entry.superseded || entry.resolved)return;
        entry.binding.saved=false;
        this.trackDraft(entry,document,document.isDirty);
        if(!document.isDirty)this.offer(entry);
      }),
    ];
    if(vscode.workspace.onDidChangeTextDocument) {
      this.registrations.push(vscode.workspace.onDidChangeTextDocument(({document})=>{
        const entry=this.documentEntry(document);
        if(entry && !entry.superseded && !entry.resolved)this.trackDraft(entry,document,document.isDirty);
      }));
    }
  }
  documentEntry(document) {
    if(document.uri.scheme!==MERGE_SCHEME)return;
    const entry=this.sessions.get(document.uri.path);
    if(entry && entry.document===document)return entry;
  }
  trackDraft(entry,document,dirty) {
    if(!!entry.dirty===!!dirty)return;
    entry.dirty=!!dirty;
    if(!this.editorState)return;
    // The checkout only needs the clean/dirty transition, never each keystroke.
    void this.editorState.setDraft(entry.uri.toString(),entry.key,entry.review.path,entry.dirty,document.version,'merge')
      .catch(error=>this.vscode.window.showErrorMessage('合并草稿状态登记失败：'+error.message));
  }
  find(key,sourcePath) {
    for(const entry of this.sessions.values()) {
      if(entry.key===key && entry.review.path===sourcePath && !entry.resolved && !entry.superseded)return entry;
    }
  }
  session(uri) {
    const entry=this.sessions.get(uri.path);
    if(!entry || entry.uri.toString()!==uri.toString())throw this.vscode.FileSystemError.FileNotFound(uri);
    return entry;
  }
  assertCurrent(entry,binding,ownDraft) {
    if(this.sessions.get(entry.uri.path)!==entry || entry.binding!==binding || entry.superseded || entry.resolved) {
      throw new Error('此审阅已过期，请核对最新候选');
    }
    binding.guard(ownDraft);
  }
  watch(){return {dispose(){}};}
  stat(uri) {
    if(uri.path==='/')return {type:this.vscode.FileType.Directory,ctime:0,mtime:0,size:0};
    const entry=this.session(uri);
    return {type:this.vscode.FileType.File,ctime:0,mtime:entry.version,size:entry.content.length};
  }
  readFile(uri){return this.session(uri).content;}
  readDirectory(){return [];}
  createDirectory(uri){throw this.vscode.FileSystemError.NoPermissions(uri);}
  delete(uri){throw this.vscode.FileSystemError.NoPermissions(uri);}
  rename(uri){throw this.vscode.FileSystemError.NoPermissions(uri);}
  versions(entry,choice,expectedCandidateHash) {
    const {sourceHash,remoteHash,reviewHash,path}=entry.review;
    return {path,choice,expectedHash:sourceHash,expectedRemoteHash:remoteHash,expectedReviewHash:reviewHash,
      expectedCandidateHash,expectedDraftHash:entry.draftHash};
  }
  async writeFile(uri,bytes) {
    const entry=this.session(uri);
    if(entry.superseded)throw new Error('此审阅已过期，请保留需要的编辑并核对最新候选');
    if(!entry.binding.ready || entry.resolved || entry.applying || entry.writing)throw new Error('此合并尚未就绪、已处理或正在保存，请核对当前状态');
    const {binding}=entry,id=entry.uri.toString();
    this.assertCurrent(entry,binding,id);
    const content=Buffer.from(bytes);
    const candidateHash=hash(content);
    entry.writing=true;
    try {
      const editorToken=await this.editorState?.flush(entry.key);
      this.assertCurrent(entry,binding,id);
      const result=await this.run(entry.key,'resolve-conflict',{
        ...this.versions(entry,'draft',candidateHash),content:content.toString('utf8'),editorToken,
      });
      if(result.path!==entry.review.path || result.stage!=='DRAFT_SAVED' || result.reviewHash!==entry.review.reviewHash ||
          result.draftHash!==candidateHash || result.uploadState!=='NOT_PERFORMED') {
        throw new Error('合并草稿保存结果无法确认，请核对后继续');
      }
      this.assertCurrent(entry,binding,id);
      entry.content=content;
      entry.draftHash=candidateHash;
      entry.version++;
      binding.saved=true;
      this.changed.fire([{type:this.vscode.FileChangeType.Changed,uri}]);
    } finally {entry.writing=false;}
  }
  comparison(context,rightUri) {
    for(const group of this.vscode.window.tabGroups?.all || []) {
      for(const {input} of group.tabs) {
        if(this.diff.contextFor(input?.original)!==context)continue;
        if(rightUri ? input.modified?.toString()===rightUri.toString() : this.diff.contextFor(input.modified)===context) {
          return {original:input.original,viewColumn:group.viewColumn};
        }
      }
    }
  }
  async open(key,review,guard,apply) {
    const current=this.find(key,review.path);
    const reuse=current && current.review.reviewHash===review.reviewHash && current.draftHash===review.draftHash;
    if(current?.writing || current?.applying)throw new Error('合并审阅正在保存或确认，请稍后重试');
    if(!reuse && current?.dirty)throw new Error('冲突版本已变化，请先另存未保存的合并候选并关闭原审阅');
    const ext=path.posix.extname(review.path) || '.txt';
    // A document can survive a workspace switch. Each visit owns its own
    // callbacks, so a pending confirmation can never borrow the next guard.
    const binding={guard,apply};
    let entry=current,text;
    if(reuse) {
      guard(current.uri.toString());
    } else {
      const previous=current?.binding;
      text=await readVersions(this.run,key,review);
      guard();
      if(current!==this.find(key,review.path) || current?.binding!==previous || current?.dirty || current?.writing || current?.applying) {
        throw new Error('正在处理的合并审阅已变化，请重新比较');
      }
      if(current)current.superseded=true;
      const uri=this.vscode.Uri.from({scheme:MERGE_SCHEME,path:'/'+randomUUID()+'-合并候选'+ext});
      entry={key,review,uri,content:Buffer.from(text.candidate),draftHash:review.draftHash,version:1,
        baseline:Symbol(),platform:Symbol()};
      this.sessions.set(uri.path,entry);
    }
    entry.binding=binding;
    const {uri}=entry;
    const check=()=>this.assertCurrent(entry,binding,uri.toString());
    try {
      const baseline=reuse && this.comparison(entry.baseline);
      const platform=reuse && this.comparison(entry.platform,uri);
      if(reuse && (!baseline || !platform))text=await readVersions(this.run,key,review);
      check();
      if(!baseline)await this.diff.show(text.base,text.local,{
        beforeName:(review.baseKnown?'共同基线':'无共同基线')+ext,afterName:'本地'+ext,
        title:review.path+' · 基线 ↔ 本地',context:entry.baseline,
        editorOptions:{preview:false,...(platform && {viewColumn:platform.viewColumn===1 ? 2 : platform.viewColumn-1})},
      });
      check();
      const title=review.path+' · 平台 ↔ 合并候选（保存仅存草稿）';
      const editorOptions={preview:false,viewColumn:platform?.viewColumn ?? this.vscode.ViewColumn.Beside};
      if(platform)await this.vscode.commands.executeCommand('vscode.diff',platform.original,uri,title,editorOptions);
      else await this.diff.show(text.remote,undefined,{beforeName:'平台'+ext,rightUri:uri,title,editorOptions,context:entry.platform});
      check();
      const document=this.vscode.workspace.textDocuments.find(doc=>doc.uri.toString()===uri.toString());
      if(!document || document.isClosed)throw new Error('合并候选已关闭，请重新比较');
      entry.document=document;
      this.trackDraft(entry,document,document.isDirty);
      binding.ready=true;
    } catch(error) {
      if(!reuse && entry.binding===binding)this.sessions.delete(uri.path);
      throw error;
    }
    if(!entry.dirty)this.offer(entry);
  }
  offer(entry) {
    if(!entry || entry.resolved || entry.superseded || entry.writing)return;
    void this.choose(entry).catch(error=>this.vscode.window.showErrorMessage('合并审阅失败：'+error.message));
  }
  async choose(entry) {
    if(entry.superseded)throw new Error('此审阅已过期，请核对最新候选');
    if(entry.resolved)throw new Error('此冲突已解决，后续编辑请打开本地源码');
    const {review,version,uri,binding,document}=entry;
    if(!binding.ready)throw new Error('合并审阅尚未就绪，请重新比较');
    const window=this.vscode.window;
    const documentVersion=document.version;
    const candidateHash=hash(entry.content);
    const choice=entry.draftHash || candidateHash!==review.sourceHash ? 'candidate' : 'local';
    const label=entry.draftHash ? '草稿已保存' : choice==='candidate' ? '已载入合并候选' : '右侧候选可编辑，保存只存草稿';
    const answer=await window.showWarningMessage(`${review.path} · ${label}。确认解决将采用当前候选，只更新本地，不上传。`,
      '确认解决','采用平台内容',...(choice==='candidate'?['保留本地内容']:[]),'查看两侧差异');
    if(!answer || this.sessions.get(uri.path)!==entry || entry.resolved || entry.superseded)return;
    const check=()=>{
      this.assertCurrent(entry,binding);
      if(entry.version!==version || entry.writing || document.isDirty || document.isClosed ||
          document.version!==documentVersion || !this.vscode.workspace.textDocuments.includes(document)) {
        throw new Error('候选已变化或尚未保存，请核对最新草稿');
      }
    };
    if(answer==='查看两侧差异'){
      this.assertCurrent(entry,binding);
      const options={expectedSourceHash:review.sourceHash,expectedRemoteHash:review.remoteHash};
      const result=await this.diff.open(entry.key,review.path,options);
      this.assertCurrent(entry,binding);
      if(result.view==='readable' && await window.showInformationMessage('PAGE 可读差异只显示有效变更。','查看原始源码对比')==='查看原始源码对比') {
        this.assertCurrent(entry,binding);
        return this.diff.open(entry.key,review.path,{...options,view:'raw'});
      }
      return;
    }
    check();
    let request;
    if(answer==='确认解决')request=this.versions(entry,choice,candidateHash);
    else if(answer==='采用平台内容' || answer==='保留本地内容') {
      if(await window.showWarningMessage(`确认对 ${review.path} 执行“${answer}”？只更新本地。`,{modal:true},'确认解决')!=='确认解决')return;
      const remote=answer==='采用平台内容';
      request=this.versions(entry,remote?'remote':'local',remote?review.remoteHash:review.sourceHash);
    } else return;
    check();
    if(entry.applying)return;
    entry.applying=true;
    try {
      await binding.apply(request,check);
      entry.resolved=true;
    } finally {entry.applying=false;}
  }
  dispose() {
    for(const registration of this.registrations)registration.dispose();
    this.changed.dispose();
    this.sessions.clear();
  }
}
module.exports={MERGE_SCHEME,MergeEditor};
