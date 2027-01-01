const {createHash} = require('node:crypto');
const {createDatabasePublishJournal, normalizePublicationReceipt, sourceHash, procedureProductHash, MAX_PAGE_BYTES} = require('./database-source-publish');

function createDatabasePublication(directory, { resolveContext, assertDatabaseWorkspace, authorizeTarget, confirmCandidate, browserRequest, refreshMirror, onProgress }) {
  const journalFor = (context, recheckCandidate) => createDatabasePublishJournal(directory, {
    async readPlatform(target, evidence) {
      const actual = await browserRequest(context, 'read', target, evidence);
      if (!evidence?.operationId) await recheckCandidate();
      return actual;
    },
    savePlatform: (target, evidence) => browserRequest(context, 'save', target, evidence),
    refreshMirror,
    onProgress,
  });

  async function reviewedTarget(input, readOnly = false) {
    const {workspaceKey, contextId, recordId, sourceId, sourcePath, reviewId, sourceHash:expectedHash, native} = input;
    const approval = {recordId, sourceId, sourcePath, reviewId, sourceHash:expectedHash,
      ...(input.compareMirror === true ? {compareMirror:true} : {})};
    const candidate = await confirmCandidate(workspaceKey, approval);
    const {procedureInheritance} = candidate;
    if (procedureInheritance && (!['preserve', 'materialize'].includes(procedureInheritance.mode)
        || !/^[a-f0-9]{64}$/.test(procedureInheritance.productHash))) {
        throw new Error('继承过程函数缺少已审阅的产品来源');
    }
    const identity = {...candidate.databaseIdentity, workspaceBinding:candidate.workspaceBinding};
    const context = await resolveContext(workspaceKey, contextId, identity.workspaceBinding, readOnly);
    const {system_id:systemId, data_source_id:dataSourceId, source_alias_id:alias, fun_id:funId} = identity;
    const isPage = identity.source_table === 'page';
    if (candidate.workspaceKey !== workspaceKey || identity.workspaceKey !== workspaceKey
        || candidate.reviewId !== reviewId || candidate.sourceHash !== expectedHash || identity.source_id !== sourceId
        || ((!readOnly || candidate.pageOrigins.length) && !candidate.pageOrigins.includes(context.pageOrigin))
        || (!readOnly && context.pageOrigin !== native?.origin)) {
      throw new Error('平台、系统或源码与本地审阅不一致');
    }
    let target;
    if (isPage) {
      if (!systemId || !/^PG-[A-Za-z0-9-]{1,96}$/.test(sourceId) || !candidate.pageType
          || (!readOnly && (native.systemId !== systemId || native.pageId !== sourceId
            || native.pageAlias !== alias || native.pageType !== candidate.pageType))) {
        throw new Error('平台 PAGE 与本地审阅不一致');
      }
      target = {origin:context.pageOrigin, systemId, pageId:sourceId, pageAlias:alias, pageType:candidate.pageType, sourceId};
    } else {
      if (identity.source_table !== 'procedure' || !dataSourceId
          || (!readOnly && (native.dataSourceId !== dataSourceId || native.procedureAlias !== alias || native.funId !== funId
          || !/^PR-[A-Za-z0-9-]{1,96}$/.test(native.procedureId || '')))) {
        throw new Error('平台过程、函数或数据源与本地审阅不一致');
      }
      target = {origin:context.pageOrigin, dataSourceId, procedureAlias:alias, funId,
        ...(readOnly ? {} : {procedureId:native.procedureId}), sourceId};
    }
    const route = await authorizeTarget(workspaceKey, target, identity.workspaceBinding);
    const databaseCheckout = route?.workspace?.databaseCheckout === true || candidate.requiresOverwriteCheck === true;
    const allowEmptyPageVersion = isPage && databaseCheckout && candidate.compareMirror
      && (candidate.databaseBaseVersion === '' || candidate.databaseBaseVersion === null);
    return {approval, candidate, identity, context, target, databaseCheckout, allowEmptyPageVersion, procedureInheritance};
  }

  function checkReadback(target, actual, allowEmptyPageVersion) {
    if (typeof actual?.version !== 'string' || actual.version.length > 128
        || Object.keys(target).some(key => key !== 'sourceId' && target[key] !== actual[key])) {
      throw new Error('谷神返回的对象身份或版本与上传目标不符。请核对当前项目和源码对象。');
    }
    if (actual.version === '' && !allowEmptyPageVersion) {
      throw new Error(target.pageId ? '谷神当前 PAGE 版本为空，与同步基线不一致。请保留本地改动，同步该节点后重新审阅。'
        : '谷神未返回可核对的过程函数版本。');
    }
    if (target.pageId && actual.canSave !== true) {
      throw new Error('谷神页面设计器里还有未保存的编辑。请先处理设计器中的草稿，再同步并审阅。');
    }
    if (!target.pageId && !/^PR-[A-Za-z0-9-]{1,96}$/.test(actual.procedureId || '')) {
      throw new Error('谷神未返回可核对的父过程 ID');
    }
    if (typeof actual.content !== 'string'
        || Buffer.byteLength(actual.content) > (target.pageId ? MAX_PAGE_BYTES : 196608)) {
      throw new Error('谷神回读源码为空或超过审阅大小限制');
    }
  }

  async function mergeReview(approval, candidate, target, actual, checkout, manual = false) {
    const {merge, overwriteChecked} = await confirmCandidate(candidate.workspaceKey, {
      ...approval, mergeSource:actual.content, ...(manual ? {manualReview:true} : {}),
    });
    if (checkout && (!overwriteChecked || !['READY','CONFLICT'].includes(merge?.state))) {
      throw new Error('无法核对防覆盖信息，请检查后端和 Nexus 版本及同步基线');
    }
    const actualHash = sourceHash(target, actual.content);
    const mirrorMatches = actualHash === sourceHash(target, candidate.baseContent);
    if (merge?.state !== 'READY') {
      return merge?.state === 'NO_BASELINE' && mirrorMatches ? undefined : merge;
    }
    const mergedHash = sourceHash(target, merge.content);
    if (mergedHash === actualHash) return {state:'ALREADY_CURRENT', baseVersion:merge.baseVersion};
    if (manual && (!mirrorMatches || !merge.overwrite?.manual)) throw new Error('手动合并前请同步并核对当前平台源码');
    if (!merge.overwrite && mirrorMatches && mergedHash === sourceHash(target, candidate.content)) return undefined;
    const reviewId = createHash('sha256').update(JSON.stringify([
      approval.reviewId, merge.baseHash, actualHash, mergedHash,
      ...(merge.overwrite ? [actual.version, merge.overwrite] : []),
    ])).digest('hex');
    return {...merge, reviewId};
  }

  return {
    async inspectSource(input) {
      const {approval, candidate, context, target, databaseCheckout, allowEmptyPageVersion, procedureInheritance} = await reviewedTarget(input, true);
      const evidence = procedureInheritance ? {procedureInheritance}
          : candidate.emptyBaseVersion ? {emptyBaseVersion:candidate.emptyBaseVersion} : undefined;
      const actual = await browserRequest(context, 'read', target, evidence);
      checkReadback(target, actual, allowEmptyPageVersion);
      if (actual.blockedReason === 'PROCEDURE_INHERITED') throw new Error('谷神当前的继承关系与本地基线不一致，请同步该过程包后重新审阅');
      const native = {...target, ...(target.pageId ? {} : {procedureId:actual.procedureId}), version:actual.version};
      if (procedureInheritance) {
          if (procedureProductHash(actual.productContent) !== procedureInheritance.productHash) {
              throw new Error('谷神产品层源码与本地基线不一致，请同步该过程包后重新审阅');
          }
          if (sourceHash(target, actual.content) !== sourceHash(target, candidate.baseContent)) {
              throw new Error('谷神项目层源码已变化，请同步该过程包后重新审阅');
          }
          native.procedureInheritance = procedureInheritance.mode;
      }
      const mirrorMatches = sourceHash(target, actual.content) === sourceHash(target, candidate.baseContent);
      const manual = databaseCheckout && input.threeWay === false && mirrorMatches;
      const merge = (databaseCheckout || input.threeWay === true) && candidate.compareMirror
        ? await mergeReview(approval, candidate, native, actual, databaseCheckout, manual) : undefined;
      if (databaseCheckout && candidate.compareMirror) native.overwriteChecked = true;
      if (merge || mirrorMatches) {
        return {...native, ...(merge ? {merge} : {}), ...(!mirrorMatches ? {latestContent:actual.content} : {})};
      }
      if (input.includeLatest === true) return {...native, latestContent:actual.content};
      throw new Error(`谷神上的${target.pageId ? '页面' : '函数'}与本地只读源码不同。请在 Nexus 右键「同步此节点源码」，合并修改后再上传。`);
    },
    async submit(input) {
      const {workspaceKey, contextId, reviewId, native, confirmationId, mergeReviewId} = input;
      if (confirmationId !== undefined && (typeof confirmationId !== 'string'
          || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(confirmationId))) {
          throw new Error('DATABASE 上传需要有效的确认标识');
      }
      const {approval, candidate, identity, context, target, databaseCheckout, allowEmptyPageVersion, procedureInheritance} = await reviewedTarget(input);
      if (databaseCheckout && !candidate.compareMirror) throw new Error('上传必须核对同步基线和平台版本');
      if (procedureInheritance && native.procedureInheritance !== procedureInheritance.mode) {
          throw new Error('请重新审阅继承过程函数的项目保存方式');
      }
      if (native.version === '' && !allowEmptyPageVersion) {
        throw new Error('当前同步基线不支持空版本 PAGE 上传，请同步该节点后重新审阅');
      }
      const operationId = createHash('sha256').update(JSON.stringify(
        [workspaceKey, reviewId, target, native.version, ...(confirmationId ? [confirmationId] : []),
          ...(mergeReviewId === undefined ? [] : [mergeReviewId]),
          ...(input.overwriteChoice === undefined ? [] : [input.overwriteChoice])])).digest('hex');
      const journal = journalFor(context, async () => {
        await confirmCandidate(workspaceKey, approval);
        await authorizeTarget(workspaceKey, target, identity.workspaceBinding);
        await resolveContext(workspaceKey, contextId, identity.workspaceBinding);
      });
      // Another window may have saved this object since the review was opened.
      const pending = journal.list(workspaceKey, true).find(item => item.operationId !== operationId
        && item.target.sourceId === target.sourceId && (target.pageId
          ? item.target.pageId === target.pageId
          : item.target.funId === target.funId && item.target.dataSourceId === target.dataSourceId));
      const recorded = journal.find(workspaceKey, operationId);
      if (recorded && (databaseCheckout || mergeReviewId !== undefined)) return recorded;
      if (pending && !recorded) {
        return normalizePublicationReceipt({workspaceKey, target, operationId, state:'NOT_WRITTEN', reason:'VERSION_RESERVED',
          originalOperationId:pending.operationId, originalState:pending.state}, { dispatched: false, accepted: false });
      }
      let {baseContent, content} = candidate;
      let overwriteReview;
      if (mergeReviewId === undefined && databaseCheckout) {
        // An omitted merge token must not bypass conflict or rollback review.
        // The journal independently compares this mirror with the live source before saving.
        const checked = await mergeReview(approval, candidate, target,
          {content:baseContent, version:native.version}, true);
        if (checked || input.overwriteChoice !== undefined || input.manualReview) {
          throw new Error('缺少合并或防覆盖确认，请重新审阅');
        }
      }
      if (mergeReviewId !== undefined) {
        if (!candidate.compareMirror || typeof mergeReviewId !== 'string' || !/^[a-f0-9]{64}$/.test(mergeReviewId)) {
          throw new Error('DATABASE 上传需要有效的三方合并审阅标识');
        }
        const evidence = procedureInheritance ? {procedureInheritance}
          : candidate.emptyBaseVersion ? {emptyBaseVersion:candidate.emptyBaseVersion} : undefined;
        const actual = await browserRequest(context, 'read', target, evidence);
        checkReadback(target, actual, allowEmptyPageVersion);
        if (procedureInheritance && procedureProductHash(actual.productContent) !== procedureInheritance.productHash) {
          throw new Error('谷神产品层源码已变化，请重新审阅');
        }
        const merge = await mergeReview(approval, candidate, target, actual, databaseCheckout, input.manualReview === true);
        if (merge?.state !== 'READY' || merge.reviewId !== mergeReviewId
            || (merge.overwrite && actual.version !== native.version)) {
          throw new Error('谷神源码或合并结果已变化，请重新审阅三方合并');
        }
        baseContent = actual.content;
        content = merge.content;
        if (merge.overwrite) {
          if (input.overwriteChoice === 'protect' && merge.overwrite.protectedContent !== undefined) {
            content = merge.overwrite.protectedContent;
          } else if (input.overwriteChoice !== 'replace') {
            throw new Error('检测到可能覆盖近期改动，请单独核对差异并确认');
          }
          overwriteReview = {choice:input.overwriteChoice, reviewId:mergeReviewId, manual:!!merge.overwrite.manual};
        } else if (input.overwriteChoice !== undefined) throw new Error('防覆盖审阅已变化，请重新核对');
      }
      return journal.publish({workspaceKey, operationId, target, databaseIdentity:identity,
        databaseBaseVersion:candidate.databaseBaseVersion, expectedVersion:native.version,
        expectedContent:baseContent, content, emptyBaseVersion:candidate.emptyBaseVersion, mergedWorkcopy:mergeReviewId !== undefined,
        procedureInheritance, overwriteReview,
        ...(databaseCheckout ? {reviewedContent:candidate.content,
          sourceIdentity:{recordId:input.recordId, sourceId:input.sourceId, sourcePath:input.sourcePath}} : {}),
        reviewedWorkcopyHash:candidate.compareMirror ? candidate.sourceHash : undefined});
    },
    list(workspaceKey, pendingOnly) {
      return journalFor().list(workspaceKey, pendingOnly);
    },
    async differences(workspaceKey, operationId, includeBefore) {
      const journal = journalFor();
      const record = journal.status(workspaceKey, operationId);
      if (!record.databaseIdentity?.workspaceBinding) throw new Error('原上传记录缺少项目来源绑定');
      await assertDatabaseWorkspace(workspaceKey, undefined, record.databaseIdentity.workspaceBinding,
        record.state === 'MIRROR_PENDING' ? operationId : undefined);
      return journal.differences(workspaceKey, operationId, includeBefore);
    },
    async verify(workspaceKey, contextId, operationId, closeUnchanged = false, archiveProof) {
      const journal = journalFor();
      const record = journal.status(workspaceKey, operationId);
      if (record.state !== 'PLATFORM_UNKNOWN') {
        await assertDatabaseWorkspace(workspaceKey, undefined, record.databaseIdentity.workspaceBinding,
          record.state === 'MIRROR_PENDING' ? operationId : undefined);
        return journal.verify(workspaceKey, operationId, closeUnchanged, archiveProof);
      }
      const context = await resolveContext(workspaceKey, contextId, record.databaseIdentity.workspaceBinding, true);
      if (context.pageOrigin !== record.target.origin) {
        throw new Error('核验页签与原发布操作不一致');
      }
      await authorizeTarget(workspaceKey, record.target, record.databaseIdentity.workspaceBinding);
      return journalFor(context).verify(workspaceKey, operationId, closeUnchanged, archiveProof);
    },
  };
}

function publicationStatus(record) {
  const normalized = record?.sourceMode === 'database' && Array.isArray(record?.recoveryActions)
    ? record
    : normalizePublicationReceipt(record);
  const {workspaceKey, operationId, state, reason, originalOperationId, platformVersion, platformCode, platformMessage,
    target, workcopyState, platformDiffers, pageDifferences,
    sourceMode, localWrite, receiptStatus, dispatchStatus, platformResult, readbackStatus, recoveryActions} = normalized;
  return {workspaceKey, operationId, state, reason, originalOperationId, platformVersion, platformCode, workcopyState, platformDiffers,
    ...(normalized.originalState ? {originalState:normalized.originalState} : {}),
    sourceMode, localWrite, receiptStatus, dispatchStatus, platformResult, readbackStatus, recoveryActions,
    ...(normalized.sourceIdentity?.sourcePath ? {sourcePath:normalized.sourceIdentity.sourcePath} : {}),
    ...(normalized.mirrorMessage ? {mirrorMessage:normalized.mirrorMessage} : {}),
    ...(normalized.observedVersion !== undefined ? {baseVersion:normalized.baseVersion, observedVersion:normalized.observedVersion,
      matchesCandidate:normalized.matchesCandidate} : {}),
    ...(normalized.archiveProof ? {archiveProof:normalized.archiveProof} : {}),
    ...(platformMessage ? {platformMessage} : {}),
    ...(normalized.reviewedVersion ? {saveBaseVersion:normalized.expectedVersion} : {}),
    ...(pageDifferences ? {pageDifferences} : {}),
    ...((state === 'MIRROR_PENDING' || state === 'SAVED_WITH_DIFFERENCES' || state === 'VERIFIED' && normalized.hasBeforeContent)
        && typeof normalized.submittedContent === 'string' ? {canCompareReadback:true} : {}),
    target: {sourceId:target.sourceId, origin:target.origin, systemId:target.systemId, dataSourceId:target.dataSourceId,
      procedureId:target.procedureId, procedureAlias:target.procedureAlias, funId:target.funId,
      pageId:target.pageId, pageAlias:target.pageAlias, pageType:target.pageType}};
}

module.exports = {createDatabasePublication, publicationStatus};
