const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { isWorkspaceKey } = require('./page-context');
const { comparePageModels } = require('./database-page-comparison');

const sha256 = content => createHash('sha256').update(content).digest('hex');
const pageFields = ['origin', 'systemId', 'pageId', 'pageAlias', 'pageType'];
const procedureFields = ['origin', 'dataSourceId', 'procedureId', 'procedureAlias', 'funId'];
const legacyProcedureFields = ['origin', 'systemId', ...procedureFields.slice(1)];
function identityFields(target) {
    if (target?.pageId) return pageFields;
    // Retain the original field order and identity of already recorded uploads.
    return target?.systemId === undefined ? procedureFields : legacyProcedureFields;
}
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const procedureSaveBlockers = ['CHECKOUT_REQUIRED', 'CHECKED_OUT_BY_OTHER', 'PLATFORM_LOGIN_REQUIRED', 'PROCEDURE_INHERITED'];
const nativeRejections = [...procedureSaveBlockers, 'CHECKOUT_UNVERIFIED',
    'PLATFORM_VERSION_CHANGED', 'PLATFORM_CONTENT_CHANGED', 'PAGE_DRAFT_PENDING', 'PROCEDURE_PRODUCT_CHANGED'];

function procedureProductHash(content) {
    return typeof content === 'string' ? sha256(content.replace(/\r\n?/g, '\n')) : undefined;
}

const PAGE_HASH_VERSION = 2;
const PROCEDURE_HASH_VERSION = 2;
const bundledDefaults = path.join(__dirname, 'database-page-defaults.json');
const pageDefaultsFile = fs.existsSync(bundledDefaults) ? bundledDefaults
    : path.resolve(__dirname, '../../../scripts/common/database_page_defaults.json');
const pageDefaults = require(pageDefaultsFile);

function canonicalPage(value, pageAlias, includeDefaults, location = []) {
    if (Array.isArray(value)) {
        const items = [...location.slice(0, -1), `${location.at(-1)}[]`];
        return '[' + value.map(item => canonicalPage(item, pageAlias, includeDefaults, items)).join(',') + ']';
    }
    if (value && typeof value === 'object') {
        // The runtime hydrates model defaults that the DATABASE mirror omits.
        const defaults = !includeDefaults && (!location.length || location[0] === 'views')
            ? pageDefaults[location.slice(-2).join('/')] : undefined;
        return '{' + Object.keys(value).sort().filter(key =>
            !(value.tbId && value.fdId && ['scale', 'length'].includes(key) && value[key] === 0)
            && !(defaults && Object.hasOwn(defaults, key) && value[key] === defaults[key])
            && !(!includeDefaults && !location.length && key === 'pageAliasId' && pageAlias && value[key] === pageAlias)
        ).map(key => {
            const item = value[key];
            const normalized = value.pageId && key === 'pageType' && (typeof item === 'string' || Number.isInteger(item))
                ? String(item) : item;
            return JSON.stringify(key) + ':' + canonicalPage(normalized, pageAlias, includeDefaults, [...location, key]);
        }).join(',') + '}';
    }
    return JSON.stringify(typeof value === 'string' ? value.replaceAll('\r\n', '\n') : value);
}

function canonicalPageText(target, content, version) {
    return canonicalPage(JSON.parse(content), target.pageAlias, version === 1);
}

function sourceHash(target, content, version = target.pageId ? PAGE_HASH_VERSION : PROCEDURE_HASH_VERSION) {
    if (target.pageId) return sha256(canonicalPageText(target, content, version));
    if (version === 1) return sha256(content.replaceAll('\r\n', '\n'));
    // Match comparable_script in the DATABASE Workcopy and source database.
    const normalized = content.replace(/\r\n?/g, '\n');
    return sha256(normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized);
}

function pageComparison(target, before, after, version, readback) {
    const models = [before, after].map(content => JSON.parse(canonicalPageText(target, content, version)));
    return comparePageModels(...models, readback);
}

function summarizeComparison({total,formatCount,changes}) {
    return {total:total+formatCount, changes:changes.map(({pointer,kind})=>({pointer,kind})),
        ...(formatCount ? {reviewCount:total,formatCount} : {})};
}

function publicationFingerprint({target, databaseIdentity, databaseBaseVersion, expectedVersion, reviewedVersion,
    candidateHash, procedureInheritance}, expectedHash) {
    const parts = [target, databaseIdentity, databaseBaseVersion, reviewedVersion ?? expectedVersion, expectedHash, candidateHash];
    if (procedureInheritance) parts.push(procedureInheritance.mode, procedureInheritance.productHash);
    return sha256(JSON.stringify(parts));
}

function readbackHash(record, content) {
    return sourceHash(record.target, content, record.pageHashVersion ?? record.procedureHashVersion ?? 1);
}

const PRECONDITION_REJECTIONS = new Set([
    'CHECKOUT_REQUIRED', 'CHECKED_OUT_BY_OTHER', 'PLATFORM_LOGIN_REQUIRED',
    'CHECKOUT_UNVERIFIED', 'PAGE_DRAFT_PENDING',
]);
const DRIFT_REJECTIONS = new Set([
    'PLATFORM_VERSION_CHANGED', 'PLATFORM_CONTENT_CHANGED', 'PROCEDURE_PRODUCT_CHANGED',
]);

function normalizePublicationReceipt(record, { dispatched = undefined, accepted = undefined } = {}) {
    const state = record?.state || 'PLATFORM_UNKNOWN';
    const reason = record?.reason || '';
    const hasAccepted = accepted !== undefined ? Boolean(accepted) : Boolean(record?.platformVersion);
    const wasDispatched = dispatched !== undefined
        ? Boolean(dispatched)
        : (state !== 'NOT_WRITTEN'
            || reason === 'PLATFORM_SAVE_REJECTED'
            || reason === 'PAGE_FIRST_SAVE_REJECTED');

    let localWrite;
    let receiptStatus;
    let dispatchStatus;
    let platformResult;
    let readbackStatus;
    const recoveryActions = [];

    if (state === 'VERIFIED') {
        localWrite = 'verified';
        receiptStatus = 'verified';
        dispatchStatus = 'dispatched_accepted';
        platformResult = 'saved';
        readbackStatus = 'matched';
    } else if (state === 'SAVED_WITH_DIFFERENCES') {
        localWrite = 'verified';
        receiptStatus = 'verified_with_differences';
        dispatchStatus = 'dispatched_accepted';
        platformResult = 'saved_with_differences';
        readbackStatus = 'differs';
        recoveryActions.push({
            action: 'compare-readback',
            label: '对比提交内容与平台回读差异',
            safeToRetry: true,
        });
    } else if (state === 'MIRROR_PENDING') {
        localWrite = reason === 'MIRROR_FAILED' ? 'sync_failed' : 'pending_sync';
        receiptStatus = 'pending_mirror';
        dispatchStatus = 'dispatched_accepted';
        platformResult = record.platformDiffers ? 'saved_with_differences' : 'saved';
        readbackStatus = record.platformDiffers ? 'differs' : 'matched';
        recoveryActions.push({
            action: 'verify-mirror',
            label: '重新核验源库并更新本地基线（不重复写入平台）',
            safeToRetry: true,
        });
        if (typeof record.submittedContent === 'string') {
            recoveryActions.push({
                action: 'compare-readback',
                label: '对比上传候选与平台回读内容',
                safeToRetry: true,
            });
        }
    } else if (state === 'CLOSED_UNATTRIBUTED') {
        localWrite = 'unchanged';
        receiptStatus = 'closed_unattributed';
        dispatchStatus = hasAccepted ? 'dispatched_accepted' : 'dispatched_unknown';
        platformResult = 'unknown';
        readbackStatus = 'unattributed';
        recoveryActions.push({
            action: 'sync-and-re-review',
            label: '已归档未确认记录，先同步该节点并核对差异，勿直接重传',
            safeToRetry: false,
        });
    } else if (state === 'CLOSED_UNCHANGED') {
        localWrite = 'unchanged';
        receiptStatus = 'closed_unchanged';
        dispatchStatus = 'dispatched_unchanged';
        platformResult = 'not_written';
        readbackStatus = 'base_unchanged';
        recoveryActions.push({
            action: 'review-and-retry',
            label: '原记录已按未变更关闭，可重新审阅后提交',
            safeToRetry: true,
        });
    } else if (state === 'NOT_WRITTEN') {
        localWrite = 'unchanged';
        receiptStatus = 'rejected';
        dispatchStatus = wasDispatched ? 'dispatched_rejected' : 'not_dispatched';
        platformResult = 'not_written';
        readbackStatus = wasDispatched ? 'base_unchanged' : 'not_run';
        if (reason === 'VERSION_RESERVED' && record.originalState === 'UNAVAILABLE') {
            recoveryActions.push({
                action: 'check-original-operation',
                label: '原上传记录缺失，仍保留版本占用。请核对备份与平台历史，勿重复上传',
                safeToRetry: false,
            });
        } else if (reason === 'VERSION_RESERVED' && record.originalState === 'CLOSED_UNATTRIBUTED') {
            recoveryActions.push({
                action: 'sync-and-re-review',
                label: '同版本的原上传记录已归档，请先同步节点并核对差异，勿直接重传',
                safeToRetry: false,
            });
        } else if (reason === 'VERSION_RESERVED') {
            recoveryActions.push({
                action: 'check-original-operation',
                label: '先核对同版本的原上传记录与平台现状，勿重复上传',
                safeToRetry: false,
            });
        } else if (DRIFT_REJECTIONS.has(reason)) {
            recoveryActions.push({
                action: 'sync-and-re-review',
                label: '先同步最新源码并重新审阅后再上传',
                safeToRetry: false,
            });
        } else if (PRECONDITION_REJECTIONS.has(reason)) {
            recoveryActions.push({
                action: 'resolve-platform-blocker',
                label: '处理平台前置条件（登录/检出/草稿）后重新提交',
                safeToRetry: true,
            });
        } else {
            recoveryActions.push({
                action: 'review-and-retry',
                label: '核对拒绝原因后使用新确认重新提交',
                safeToRetry: true,
            });
        }
    } else {
        localWrite = 'unchanged';
        receiptStatus = 'unknown';
        dispatchStatus = hasAccepted ? 'dispatched_accepted' : 'dispatched_unknown';
        platformResult = hasAccepted ? 'accepted_unverified' : 'unknown';
        readbackStatus = reason === 'PLATFORM_BASE_UNCHANGED' ? 'base_unchanged'
            : reason === 'PROCEDURE_PRODUCT_CHANGED' ? 'product_changed' : 'pending';
        recoveryActions.push({
            action: 'verify-platform',
            label: '核对平台当前状态（仅回读，不重复写入）',
            safeToRetry: true,
        });
        if (reason === 'PLATFORM_BASE_UNCHANGED') {
            recoveryActions.push({
                action: 'close-unchanged',
                label: '确认平台未变更并关闭此未决记录',
                safeToRetry: true,
            });
        }
        recoveryActions.push({
            action: 'retry-publish',
            label: '结果未知期间禁止自动重放写入',
            safeToRetry: false,
        });
    }

    return {
        ...record,
        sourceMode: 'database',
        localWrite,
        receiptStatus,
        dispatchStatus,
        platformResult,
        readbackStatus,
        recoveryActions,
    };
}

function createDatabasePublishJournal(directory, { readPlatform, savePlatform, refreshMirror, onProgress }) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('发布记录目录不得为符号链接');

  function location(workspaceKey, id) {
    if (!isWorkspaceKey(workspaceKey) || !/^[a-f0-9]{64}$/.test(id)) {
      throw new Error('需要明确工作区和发布操作标识');
    }
    return path.join(directory, sha256(`${workspaceKey}\n${id}`) + '.json');
  }

  function read(file) {
    for (const name of [`${file}.verified`, `${file}.mirror`, `${file}.rejected`, file]) {
      try { return JSON.parse(fs.readFileSync(name, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT' || name === file) throw error; }
    }
  }

  function savedReceipt(file) {
    try { return JSON.parse(fs.readFileSync(`${file}.accepted`, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  function statusWithReceipt(file, record = read(file)) {
    const accepted = savedReceipt(file);
    let enriched = ['PLATFORM_UNKNOWN','CLOSED_UNATTRIBUTED'].includes(record.state) && accepted?.version
      ? { ...record, platformVersion: accepted.version }
      : record;
    // The owner can be archived after this refusal. Consult only the same workspace's journal.
    if (record.reason === 'VERSION_RESERVED' && record.originalOperationId) {
      const owner = location(record.workspaceKey, record.originalOperationId);
      try {
        const original = read(owner);
        if (original.workspaceKey !== record.workspaceKey || original.operationId !== record.originalOperationId
            || reservationPath(original.target, original.expectedVersion) !== reservationPath(record.target, record.expectedVersion)) {
          throw new Error('原上传记录与版本占用不一致，请核对上传历史');
        }
        enriched = {...record, originalState:original.state};
      } catch (error) {
        if (error.code !== 'ENOENT' || error.path !== owner) throw error;
        enriched = {...record, originalState:'UNAVAILABLE'};
      }
    }
    return normalizePublicationReceipt(enriched, {
      dispatched: fs.existsSync(`${file}.dispatch`),
      accepted: Boolean(accepted),
    });
  }

  function persist(file, record) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(record));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.linkSync(temporary, file);
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return false;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  function verifyIdentity(target, current) {
    if (!current || identityFields(target).some(key => current[key] !== target[key])) {
      throw new Error('平台回读对象与审阅目标不一致');
    }
  }

  function reservationPath(target, expectedVersion) {
      const versionKey = target.pageId ? [target.origin, target.pageId, expectedVersion]
          : [target.origin, target.dataSourceId, target.procedureId, target.funId, expectedVersion];
      return path.join(directory, `${target.pageId ? 'page' : 'procedure'}-${sha256(JSON.stringify(versionKey))}.reservation`);
  }

  function recordUnwritten(file, record, detail) {
      const rejectedRecord = normalizePublicationReceipt({ ...record, ...detail }, {
          dispatched: fs.existsSync(`${file}.dispatch`),
          accepted: Boolean(savedReceipt(file)),
      });
      persist(`${file}.rejected`, rejectedRecord);
      const slot = reservationPath(record.target, record.expectedVersion);
      if (fs.existsSync(slot)) {
          const owner = read(slot);
          if (owner.workspaceKey === record.workspaceKey && owner.operationId === record.operationId
              && owner.fingerprint === record.fingerprint) fs.unlinkSync(slot);
      }
      return statusWithReceipt(file);
  }

  async function publicationStep({workspaceKey, operationId, target}, phase, invoke) {
    if (!onProgress) return invoke();
    const scope = {workspaceKey, operationId, sourceId:target.sourceId, phase};
    const started = performance.now();
    onProgress({...scope, status:'STARTED'});
    try {
      const result = await invoke();
      onProgress({...scope, status:'RETURNED', elapsedMs:Math.round(performance.now() - started)});
      return result;
    } catch (error) {
      onProgress({...scope, status:'FAILED', elapsedMs:Math.round(performance.now() - started)});
      throw error;
    }
  }

  function mirrorFailure(error) {
    const message = String(error?.message || '').replace(/^\[COMMAND_FAILED\]\s*/, '');
    if (/connection refused|ECONNREFUSED/i.test(message)) return '源库连接被拒绝，请检查数据库服务或端口转发';
    if (/access denied|authentication failed/i.test(message)) return '源库登录失败，请核对源码连接的账号和权限';
    if (/timeout|timed out/i.test(message)) return '源库连接或回拉超时，请检查网络和数据库服务';
    // Expose controlled validation messages, never raw driver output, SQL or source text.
    if (/^(SOCKS5 |源库连接|源码回拉|发布以后|发布回读|已核验的源码|数据库回读|不能以继承|checkout 回读|DATABASE 同步目标|同步时本地源码)[^\r\n]{1,180}$/u.test(message)) return message;
    if (/EACCES|EPERM|permission denied/i.test(message)) return '无法读写本地源码或回执，请检查文件权限';
    if (/ENOSPC|no space left/i.test(message)) return '本地磁盘空间不足';
    return '无法完成源库核验与本地更新，请检查源码连接和本地索引';
  }

  function readFailure(error) {
    const message = String(error?.message || '');
    if (/登录|HTTP 401|HTTP 403|权限/.test(message)) return 'READ_ACCESS_DENIED';
    if (/未及时返回|超时|timed? ?out/i.test(message)) return 'READ_TIMEOUT';
    if (/页签|对象|身份|父过程/.test(message)) return 'READ_TARGET_MISMATCH';
    if (/正文|版本/.test(message) || error instanceof SyntaxError) return 'READ_INVALID_SOURCE';
    return 'READ_FAILED';
  }

  async function reconcile(file, record, {closeUnchanged, archiveProof, candidateContent = record.submittedContent} = {}) {
    let reading = false;
    try {
      if (record.state === 'PLATFORM_UNKNOWN') {
        if (!fs.existsSync(`${file}.evidence`)) {
          reading = true;
          const actual = await publicationStep(record, '保存后回读', () =>
            readPlatform(record.target, {operationId:record.operationId,
              ...(record.procedureInheritance ? {procedureInheritance:record.procedureInheritance} : {}),
              ...(record.emptyBaseVersion ? {emptyBaseVersion:record.emptyBaseVersion} : {})}));
          verifyIdentity(record.target, actual);
          if (archiveProof && (fs.existsSync(file + '.evidence') || read(file).state !== 'PLATFORM_UNKNOWN')) {
            throw new Error('原记录已变化');
          }
          if (record.procedureInheritance && procedureProductHash(actual.productContent) !== record.procedureInheritance.productHash) {
              if (closeUnchanged) throw new Error('谷神产品层源码已变化，无法按原审阅核验');
              return statusWithReceipt(file, { ...read(file), reason: 'PROCEDURE_PRODUCT_CHANGED' });
          }
          if (typeof actual.version !== 'string' || actual.version.length > 128 || /[\p{C}\p{Zl}\p{Zp}]/u.test(actual.version)
              || (!actual.version.trim() && !(record.target.pageId && record.expectedVersion === '' && actual.version === ''))
              || typeof actual.content !== 'string' || Buffer.byteLength(actual.content) > (record.target.pageId ? MAX_PAGE_BYTES : 196608)) {
            throw new Error('回读版本或正文无效');
          }
          const actualHash = readbackHash(record, actual.content);
          reading = false;
          const accepted = savedReceipt(file);
          if (!archiveProof && !accepted && actual.version === record.expectedVersion
              && publicationFingerprint(record, actualHash) === record.fingerprint) {
            if (fs.existsSync(`${file}.native-rejection`)) {
              const rejection = JSON.parse(fs.readFileSync(`${file}.native-rejection`, 'utf8'));
              return recordUnwritten(file, record, {state:'NOT_WRITTEN',
                reason:record.expectedVersion === '' ? 'PAGE_FIRST_SAVE_REJECTED' : 'PLATFORM_SAVE_REJECTED', ...rejection});
            }
            if (closeUnchanged) {
              return recordUnwritten(file, record, {state:'CLOSED_UNCHANGED', reason:'PLATFORM_BASE_UNCHANGED'});
            }
            return statusWithReceipt(file, { ...read(file), reason: 'PLATFORM_BASE_UNCHANGED' });
          }
          if (closeUnchanged) throw new Error('谷神已返回保存回执，或源码与上传前不一致。请重新检查上传结果。');
          const observed = {baseVersion:record.expectedVersion, observedVersion:actual.version,
            matchesCandidate:actualHash === record.candidateHash};
          const unknown = reason => statusWithReceipt(file, {...read(file), ...observed, reason});
          if (actual.version === record.expectedVersion) {
            return unknown(accepted ? 'RECEIPT_BASE_VERSION' : 'SAME_VERSION_DIFFERENT_CONTENT');
          }
          const provenByVersion = !!accepted?.version && actual.version === accepted.version;
          const attributed = accepted?.version ? provenByVersion
            : accepted?.acknowledged === true || actual.appliedOperationId === record.operationId;
          const differs = !observed.matchesCandidate;
          if (!attributed || (differs && !(record.target.pageId && provenByVersion))) {
            const reason = !attributed ? (accepted?.version ? 'RECEIPT_VERSION_CHANGED' : 'NO_MATCHING_RECEIPT')
              : 'READBACK_DIFFERS';
            // A newer snapshot cannot prove who saved it. Bind explicit archival to the
            // exact observation and receipt, never to just an operation ID or a version.
            const proof = sha256(JSON.stringify([record.workspaceKey, record.operationId, record.fingerprint,
              record.expectedVersion, actual.version, actualHash, accepted, actual.appliedOperationId]));
            if (!archiveProof) return {...unknown(reason), archiveProof:proof};
            if (archiveProof !== proof) throw new Error('回读证据已变化');
            // Existing readers recognize .rejected as terminal. Preserve the dispatch
            // and old-version reservation: this is neither a rejection nor a verified save.
            const archived = statusWithReceipt(file, {
              ...record, ...observed, reason, state:'CLOSED_UNATTRIBUTED', observedHash:actualHash,
            });
            persist(file + '.rejected', archived);
            return statusWithReceipt(file);
          }
          if (archiveProof) throw new Error('保存结果已有证据');
          persist(`${file}.evidence`, {version:actual.version, content:actual.content,
            ...(differs ? {contentHash:actualHash} : {}),
            ...(differs && candidateContent !== undefined ? {
              pageDifferences:summarizeComparison(pageComparison(record.target, candidateContent, actual.content, record.pageHashVersion, true)),
            } : {})});
        } else if (closeUnchanged || archiveProof) {
          throw new Error('这次保存已有回读证据，请继续核对本地更新。');
        }
        const proof = JSON.parse(fs.readFileSync(`${file}.evidence`, 'utf8'));
        persist(`${file}.mirror`, normalizePublicationReceipt({ ...record, state: 'MIRROR_PENDING', platformVersion: proof.version,
          ...(proof.contentHash ? { platformDiffers: true } : {}),
          ...(proof.pageDifferences ? { pageDifferences: proof.pageDifferences } : {}) }, {
          dispatched: true, accepted: true,
        }));
        record = read(file);
      }
      if (record.state === 'VERIFIED' || record.state === 'SAVED_WITH_DIFFERENCES') return statusWithReceipt(file, record);
      const proof = JSON.parse(fs.readFileSync(`${file}.evidence`, 'utf8'));
      const expectedHash = proof.contentHash ?? record.candidateHash;
      if (proof.version !== record.platformVersion || readbackHash(record, proof.content) !== expectedHash
          || (proof.contentHash && (!record.target.pageId || savedReceipt(file)?.version !== proof.version))) {
        throw new Error('发布回读证据不一致');
      }
      const mirror = await publicationStep(record, '源库核验与回拉', () => refreshMirror(record.target, {
        workspaceKey: record.workspaceKey, operationId: record.operationId,
        baseVersion: record.databaseBaseVersion, version: proof.version, content: proof.content,
        ...(record.procedureInheritance ? {expectedProductHash:record.procedureInheritance.productHash} : {}),
        ...(record.databaseIdentity ? {databaseIdentity:record.databaseIdentity} : {}),
        ...(record.reviewedWorkcopyHash ? {reviewedWorkcopyHash:record.reviewedWorkcopyHash} : {}),
        ...(record.mergedWorkcopy ? {mergedWorkcopy:true, platformDiffers:!!record.platformDiffers} : {}),
        ...(record.reviewedContent !== undefined ? {reviewedContent:record.reviewedContent, submittedContent:record.submittedContent} : {}),
      }));
      if (!mirror.verified) return statusWithReceipt(file, { ...read(file), ...(mirror.reason ? { reason: mirror.reason } : {}) });
      persist(`${file}.verified`, normalizePublicationReceipt({ ...record, state: record.platformDiffers ? 'SAVED_WITH_DIFFERENCES' : 'VERIFIED',
        ...(mirror.workcopyState ? { workcopyState: mirror.workcopyState } : {}) }, {
        dispatched: true, accepted: true,
      }));
    } catch (error) {
      if (archiveProof) throw new Error('未能复核相同的谷神版本、正文和回执，已停止归档。请核对原记录和平台最新源码。');
      if (closeUnchanged) throw error;
      const current = statusWithReceipt(file);
      if (current.state === 'MIRROR_PENDING') {
        return statusWithReceipt(file, { ...read(file), reason: 'MIRROR_FAILED', mirrorMessage: mirrorFailure(error) });
      }
      return {...current, reason:reading ? readFailure(error) : 'JOURNAL_FAILED'};
    }
    return statusWithReceipt(file);
  }

  return {
    async publish({ workspaceKey, operationId, target: requested, databaseIdentity, databaseBaseVersion,
                    expectedVersion, expectedContent, content, emptyBaseVersion, reviewedWorkcopyHash,
                    mergedWorkcopy, reviewedContent, sourceIdentity, procedureInheritance, overwriteReview }) {
      const file = location(workspaceKey, operationId);
      const target = Object.fromEntries([...identityFields(requested), 'sourceId'].map(key => [key, requested?.[key]]));
      const maxBytes = target.pageId ? MAX_PAGE_BYTES : 196608;
      const emptyPageBase = target.pageId && reviewedContent !== undefined && reviewedWorkcopyHash
          && (databaseBaseVersion === '' || databaseBaseVersion === null);
      if (Object.values(target).some(value => typeof value !== 'string' || !value || value.length > 256)
          || (!emptyPageBase && (typeof databaseBaseVersion !== 'string' || !databaseBaseVersion || databaseBaseVersion.length > 128))
          || typeof expectedVersion !== 'string' || expectedVersion.length > 128 || (!expectedVersion && !emptyPageBase)
          || [expectedContent, content, ...(reviewedContent === undefined ? [] : [reviewedContent])]
            .some(value => typeof value !== 'string' || Buffer.byteLength(value) > maxBytes)) {
        throw new Error('源码上传需要明确目标、版本及符合大小限制的正文');
      }
      const origin = new URL(target.origin);
      if (origin.origin !== target.origin || !['https:', 'http:'].includes(origin.protocol)) {
        throw new Error('发布来源必须是规范的平台 origin');
      }
      const candidateHash = sourceHash(target, content);
      const expectedHash = sourceHash(target, expectedContent);
      const fingerprint = publicationFingerprint({target, databaseIdentity, databaseBaseVersion, expectedVersion,
          candidateHash, procedureInheritance}, expectedHash);
      const existing = () => {
        const saved = statusWithReceipt(file);
        // Operations created before normalization still use their original hashes.
        const retryFingerprint = !saved.pageHashVersion && !saved.procedureHashVersion
            ? publicationFingerprint({target, databaseIdentity, databaseBaseVersion, expectedVersion,
                candidateHash:sourceHash(target, content, 1)}, sourceHash(target, expectedContent, 1))
            : fingerprint;
        if (saved.fingerprint !== retryFingerprint) throw new Error('该发布标识已绑定其他候选或目标');
        return saved;
      };
      if (fs.existsSync(file)) return existing();
      if (candidateHash === expectedHash) throw new Error('没有需要上传的源码改动');
      const emptyBase = !target.pageId && expectedContent === '' && emptyBaseVersion === databaseBaseVersion
        ? {emptyBaseVersion} : undefined;
      const before = await publicationStep({workspaceKey, operationId, target}, '保存前回读', () =>
          readPlatform(target, procedureInheritance ? {procedureInheritance} : emptyBase));
      verifyIdentity(target, before);
      if (typeof before.version !== 'string' || (!before.version && !target.pageId) || before.version.length > 128
          || typeof before.content !== 'string' || Buffer.byteLength(before.content) > maxBytes) {
        throw new Error('谷神回读缺少可核对的版本，或正文为空或超过大小限制');
      }
      let reason;
      if (before.version !== expectedVersion && (overwriteReview || !expectedVersion || !before.version)) {
          reason = 'PLATFORM_VERSION_CHANGED';
      } else if (sourceHash(target, before.content) !== expectedHash) {
          reason = before.version !== expectedVersion ? 'PLATFORM_VERSION_CHANGED' : 'PLATFORM_CONTENT_CHANGED';
      } else if (procedureInheritance && procedureProductHash(before.productContent) !== procedureInheritance.productHash) {
          reason = 'PROCEDURE_PRODUCT_CHANGED';
      } else if (before.canSave !== true) {
          reason = target.pageId ? 'PAGE_DRAFT_PENDING'
              : procedureSaveBlockers.includes(before.blockedReason) ? before.blockedReason : 'CHECKOUT_REQUIRED';
      }
      const dispatchVersion = reason ? expectedVersion : before.version;
      const record = normalizePublicationReceipt({ workspaceKey, operationId, target, databaseBaseVersion, expectedVersion:dispatchVersion, candidateHash, fingerprint,
        state: reason ? 'NOT_WRITTEN' : 'PLATFORM_UNKNOWN',
        ...(dispatchVersion !== expectedVersion ? {reviewedVersion:expectedVersion} : {}),
        ...(target.pageId ? {pageHashVersion:PAGE_HASH_VERSION} : {procedureHashVersion:PROCEDURE_HASH_VERSION}),
        ...(emptyBase?.emptyBaseVersion === dispatchVersion ? emptyBase : {}),
        ...(procedureInheritance ? {procedureInheritance} : {}),
        ...(databaseIdentity ? {databaseIdentity} : {}),
        ...(reviewedWorkcopyHash ? {reviewedWorkcopyHash} : {}),
        ...(mergedWorkcopy ? {mergedWorkcopy:true} : {}),
        ...(overwriteReview ? {overwriteReview} : {}),
        ...(reviewedContent !== undefined ? {reviewedContent,
          submittedContent:target.pageId ? content : content.replaceAll('\r\n', '\n'), sourceIdentity} : {}),
        ...(target.pageId && reviewedContent !== undefined && !reason ? {hasBeforeContent:true} : {}),
        ...(reason ? {reason} : {}) }, { dispatched: !reason, accepted: false });
      if (!persist(file, record)) return existing();
      if (reason) return statusWithReceipt(file);
      const slot = reservationPath(target, dispatchVersion);
      persist(slot, { workspaceKey, operationId, fingerprint });
      const owner = read(slot);
      if (owner.workspaceKey !== workspaceKey || owner.operationId !== operationId || owner.fingerprint !== fingerprint) {
        const blocked = normalizePublicationReceipt({ ...record, state: 'NOT_WRITTEN', reason: 'VERSION_RESERVED',
          ...(owner.workspaceKey === workspaceKey ? { originalOperationId: owner.operationId } : {}) }, {
          dispatched: false, accepted: false,
        });
        persist(`${file}.rejected`, blocked);
        return statusWithReceipt(file);
      }
      if (record.hasBeforeContent) persist(`${file}.before`, {version:before.version,content:before.content});
      if (!persist(`${file}.dispatch`, {operationId})) return existing();
      try {
        const receipt = await publicationStep(record, '平台保存', () => savePlatform(target, {
          operationId, expectedVersion:dispatchVersion, content: target.pageId ? content : content.replaceAll('\r\n', '\n'),
          ...(!target.pageId || dispatchVersion === '' ? {expectedContent:before.content} : {}),
          ...(procedureInheritance ? {procedureInheritance, expectedProductContent:before.productContent} : {}),
          ...(record.emptyBaseVersion ? {emptyBaseVersion:record.emptyBaseVersion} : {}),
        }));
        if (receipt?.operationId === operationId) {
          if (nativeRejections.includes(receipt.rejected)) {
            return recordUnwritten(file, record, {state:'NOT_WRITTEN', reason:receipt.rejected});
          }
          if (receipt.rejected === 'PLATFORM_SAVE_REJECTED') {
            const {platformCode, platformMessage} = receipt;
            persist(`${file}.native-rejection`, {
              ...(Number.isSafeInteger(platformCode) ? {platformCode} : {}),
              ...(target.pageId && typeof platformMessage === 'string' && platformMessage.length > 0
                && platformMessage.length <= 240 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(platformMessage) ? {platformMessage} : {}),
            });
          }
          if (typeof receipt.version === 'string' && receipt.version && receipt.version !== dispatchVersion) {
            persist(`${file}.accepted`, {version:receipt.version});
          } else if (receipt.acknowledged === true) {
            persist(`${file}.accepted`, {acknowledged:true});
          }
        }
      } catch {
        return statusWithReceipt(file);
      }
      return reconcile(file, record, {candidateContent:content});
    },
    status(workspaceKey, operationId) {
      return statusWithReceipt(location(workspaceKey, operationId));
    },
    find(workspaceKey, operationId) {
      const file = location(workspaceKey, operationId);
      return fs.existsSync(file) ? statusWithReceipt(file) : undefined;
    },
    differences(workspaceKey, operationId, includeBefore = false) {
      const file = location(workspaceKey, operationId);
      const record = read(file);
      if (record.workspaceKey !== workspaceKey || record.operationId !== operationId || (record.state !== 'MIRROR_PENDING' && (!record.target.pageId
              || !['VERIFIED','SAVED_WITH_DIFFERENCES'].includes(record.state)
              || (!record.platformDiffers && !record.hasBeforeContent))) || typeof record.submittedContent !== 'string') {
        throw new Error('此上传记录没有可比较的提交正文和回读证据');
      }
      const proof = JSON.parse(fs.readFileSync(`${file}.evidence`, 'utf8'));
      const acceptedVersion = savedReceipt(file)?.version;
      if (proof.version !== record.platformVersion
          || readbackHash(record, record.submittedContent) !== record.candidateHash
          || readbackHash(record, proof.content) !== (proof.contentHash ?? record.candidateHash)
          || ((proof.contentHash || acceptedVersion) && acceptedVersion !== proof.version)) {
        throw new Error('发布回读证据不一致');
      }
      if (record.state === 'MIRROR_PENDING') {
        if (includeBefore) throw new Error('待核验记录仅支持比较上传候选和平台回读');
        return {submittedContent:record.submittedContent, actualContent:proof.content, target:record.target};
      }
      let submitted = null;
      if (record.hasBeforeContent) {
        const base = JSON.parse(fs.readFileSync(`${file}.before`, 'utf8'));
        if (base.version !== record.expectedVersion || typeof base.content !== 'string'
            || publicationFingerprint(record,readbackHash(record,base.content)) !== record.fingerprint) {
          throw new Error('上传前平台正文与原审阅证据不一致');
        }
        if (includeBefore) return {baseContent:base.content};
        submitted = pageComparison(record.target, base.content, record.submittedContent, record.pageHashVersion, false);
      }
      if (includeBefore) throw new Error('此上传记录未保存上传前平台正文');
      const readback = pageComparison(record.target, record.submittedContent, proof.content, record.pageHashVersion, true);
      return {submittedContent:record.submittedContent, actualContent:proof.content, target:record.target,
        ...(record.sourceIdentity ? {sourceIdentity:record.sourceIdentity} : {}),
        pageDifferences:summarizeComparison(readback), pageComparison:{submitted,readback}};
    },
    list(workspaceKey, pendingOnly = false) {
      if (!isWorkspaceKey(workspaceKey)) throw new Error('必须指定有效 workspaceKey');
      const names = new Set(fs.readdirSync(directory));
      return [...names].filter(name => /^[a-f0-9]{64}\.json$/.test(name)
          && (!pendingOnly || (!names.has(name + '.verified') && !names.has(name + '.rejected'))))
        .flatMap(name => {
          const file = path.join(directory, name);
          const record = read(file);
          if (pendingOnly && !['PLATFORM_UNKNOWN','MIRROR_PENDING'].includes(record.state)) return [];
          return record.workspaceKey === workspaceKey ? [statusWithReceipt(file, record)] : [];
        });
    },
    async verify(workspaceKey, operationId, closeUnchanged = false, archiveProof) {
      if (archiveProof !== undefined && (closeUnchanged || typeof archiveProof !== 'string' || !/^[a-f0-9]{64}$/.test(archiveProof))) {
        throw new Error('归档需要原核查结果');
      }
      const file = location(workspaceKey, operationId);
      const record = read(file);
      if (record.workspaceKey !== workspaceKey || record.operationId !== operationId) throw new Error('原上传记录身份不一致');
      if (['NOT_WRITTEN', 'VERIFIED', 'SAVED_WITH_DIFFERENCES', 'CLOSED_UNCHANGED', 'CLOSED_UNATTRIBUTED'].includes(record.state)) return statusWithReceipt(file, record);
      if (archiveProof && (record.state !== 'PLATFORM_UNKNOWN' || !fs.existsSync(file + '.dispatch'))) throw new Error('原上传记录已变化');
      if (closeUnchanged && record.state !== 'PLATFORM_UNKNOWN') throw new Error('这次保存已有回执，请继续核对本地更新。');
      // There is no asynchronous step between persisting the record and its
      // dispatch marker. A missing marker here proves the adapter was never called.
      if (!fs.existsSync(`${file}.dispatch`)) {
        persist(`${file}.rejected`, normalizePublicationReceipt({ ...record, state: 'NOT_WRITTEN', reason: 'DISPATCH_NOT_RECORDED' }, {
          dispatched: false, accepted: false,
        }));
        return statusWithReceipt(file);
      }
      const result = await reconcile(file, record, {closeUnchanged, archiveProof});
      if (archiveProof && result.state !== 'CLOSED_UNATTRIBUTED') throw new Error('核查结果已变化，未归档。请核对谷神当前版本和正文。');
      return result;
    },
  };
}

module.exports = { createDatabasePublishJournal, normalizePublicationReceipt, sourceHash, procedureProductHash, MAX_PAGE_BYTES, pageDefaultsFile };
