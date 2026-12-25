'use strict';

const DATABASE_PUBLICATION_LABELS = {
  NOT_WRITTEN: '未保存到谷神',
  REJECTED_BEFORE_DISPATCH: '上传未开始',
  DISPATCH_FAILED: '上传未发送',
  PLATFORM_REJECTED: '谷神拒绝保存，已确认未改动',
  PLATFORM_UNKNOWN: '尚未确认谷神是否保存成功',
  MIRROR_PENDING: '谷神已保存，本地只读源码待更新',
  VERIFIED: '谷神与本地只读源码均已更新',
  SAVED_WITH_DIFFERENCES: '谷神已保存，本地镜像已更新，保存结果与上传候选不同',
  CLOSED_UNCHANGED: '上传记录已关闭，谷神源码仍是上传前的版本',
};

function mirroredDatabasePublication(result) {
  return ['VERIFIED', 'SAVED_WITH_DIFFERENCES'].includes(result?.state);
}

function databasePublicationLabel(result, workspace) {
  if (result.state === 'PLATFORM_UNKNOWN' && result.platformVersion) return '谷神已返回保存版本，等待回读核对';
  if (workspace?.databaseCheckout && result.state === 'MIRROR_PENDING') return '谷神已保存，本地源码待核验更新';
  if (workspace?.databaseCheckout && (result.state === 'VERIFIED'
      || result.state === 'SAVED_WITH_DIFFERENCES' && result.pageDifferences?.reviewCount === 0)) {
    return '谷神与本地源码均已更新';
  }
  if (result.state === 'MIRROR_PENDING' && result.platformDiffers) return '谷神已保存有差异的版本，本地只读源码待更新';
  return DATABASE_PUBLICATION_LABELS[result.state];
}

function databaseTargetLabel(target) {
  return target.pageId
    ? target.pageAlias === target.pageId ? target.pageId : `${target.pageAlias} (${target.pageId})`
    : `${target.procedureAlias}/${target.funId}`;
}

function databasePublicationMessage(result, workspace) {
  const reasons = {
    VERSION_RESERVED: '此版本已有上传记录。请在「本地修改 → 继续检查上传结果」查看原来的结果',
    DISPATCH_NOT_RECORDED: '上传在发送保存请求前中断。请重新查看差异，再确认上传',
    PLATFORM_BASE_CHANGED_OR_READONLY: '谷神源码或保存权限与确认上传时不同。请核对平台上的最新源码和签出状态',
    CHECKOUT_REQUIRED: '谷神要求当前账号签出该函数。请核对 Chrome 中登录的账号和签出状态',
    CHECKED_OUT_BY_OTHER: '这个函数已被其他账号签出。请与签出人核对，待其释放后再同步并上传',
    PROCEDURE_INHERITED: '谷神当前的继承关系与本地审阅不一致，请同步该过程包后重新审阅',
    PROCEDURE_PRODUCT_CHANGED: '谷神的产品层源码与审阅基线不同，请同步过程包并重新核对两层源码',
    CHECKOUT_UNVERIFIED: '工具未能确认签出成功。请在谷神「过程函数」检查签出人和当前账号权限',
    PLATFORM_LOGIN_REQUIRED: 'Chrome 已连接，但当前页签没有有效的谷神登录。请重新登录并刷新页签',
    PLATFORM_VERSION_CHANGED: '谷神上的源码版本与审阅时不同。请在源码树右键文件所在分组，选择「同步此节点源码」后再查看差异',
    PLATFORM_CONTENT_CHANGED: '谷神上的源码正文与审阅时不同。请同步此节点并重新比较',
    PLATFORM_SAVE_REJECTED: `谷神拒绝保存${result.platformCode === undefined ? '' : `（返回码 ${result.platformCode}）`}，且回读确认源码未变${result.target.pageId ? '' : '。请核对谷神中的签出和保存权限后再上传'}`,
    PAGE_FIRST_SAVE_REJECTED: `谷神拒绝空版本 PAGE 的首次保存${result.platformCode === undefined ? '' : `（返回码 ${result.platformCode}）`}，且回读确认源码未变。请保留本地修改，在谷神原生设计器核对保存权限。若该环境要求先生成版本，请用原生设计器保存当前平台正文，确认版本已生成后同步该节点，再审阅本地差异`,
    PLATFORM_BASE_UNCHANGED: result.state === 'CLOSED_UNCHANGED'
      ? '可从「上传源码」重新审阅' : '已回读谷神，当前版本和正文仍与上传前一致',
    PAGE_DRAFT_PENDING: '谷神页面设计器里还有未保存的编辑。请先处理设计器中的草稿，再同步并审阅',
    MIRROR_FAILED: result.mirrorMessage || '源库核验与本地更新失败',
    MIRROR_VERSION_MISSING: '源库未查到谷神保存的版本，请检查源码连接、同步延迟及是否已有后续版本',
    MIRROR_CONTENT_CHANGED: '源库正文与谷神回读不一致，请核对保存版本及源码差异',
    MIRROR_VERSION_CHANGED: workspace?.databaseCheckout ? '本地已同步到其他版本。请比较当前本地源码与同步基线'
      : '本地已同步到其他版本。请比较当前只读源码和本地工作副本',
    MIRROR_PATH_CHANGED: '该对象的本地源码路径已变化。请在当前项目重新查找该对象并核对同步范围',
  };
  const pending = result.state === 'MIRROR_PENDING'
    ? '无需重新上传。处理后可重新核验，或从「本地修改 → 继续检查上传结果」恢复'
    : result.state === 'PLATFORM_UNKNOWN'
    ? '请在「本地修改 → 继续检查上传结果」选择这次上传' : '';
  const differences = result.pageDifferences;
  const differenceSummary = Number.isSafeInteger(differences?.reviewCount) && Number.isSafeInteger(differences?.formatCount)
    ? `回读需核对 ${differences.reviewCount} 项，平台格式整理 ${differences.formatCount} 项`
    : differences?.total ? `回读正文有 ${differences.total} 项差异` : '';
  const pageRejection = result.target.pageId && ['PLATFORM_SAVE_REJECTED', 'PAGE_FIRST_SAVE_REJECTED'].includes(result.reason)
    ? result.platformMessage ? `谷神提示：${result.platformMessage}` : '请结合本次上传时间和 PAGE 编码查询谷神服务端日志'
    : '';
  const detail = [
    result.saveBaseVersion ? `保存前正文一致，采用谷神版本 ${result.saveBaseVersion}` : '',
    reasons[result.reason],
    pending,
    pageRejection,
    differenceSummary,
    result.state === 'SAVED_WITH_DIFFERENCES' && result.workcopyState !== 'ABSENT' && differences?.reviewCount !== 0
      ? workspace?.databaseCheckout ? '请查看上传回读差异，再处理需要保留的改动' : '请在「本地修改」比较实际保存源码和保留的 Workcopy，再处理剩余差异' : '',
    result.workcopyState === 'CONFLICT' && !result.platformDiffers
      ? workspace?.databaseCheckout ? '请处理本地源码与谷神保存版本的冲突' : '请比较本地工作副本和更新后的只读源码' : '',
    result.workcopyState === 'EDITED' && !result.platformDiffers ? '上传后新增的本地修改已保留' : '',
  ].filter(Boolean).join('。');
  return [databaseTargetLabel(result.target), databasePublicationLabel(result, workspace), detail].filter(Boolean).join(' · ');
}

function databasePublicationEvidence(result) {
  return [
    result.operationId && `操作编号：${result.operationId}`,
    result.reason && `原因 ${result.reason}`,
    result.platformVersion && `谷神版本 ${result.platformVersion}`,
    result.workcopyState && `本地状态 ${result.workcopyState}`,
  ].filter(Boolean).join(' · ');
}

module.exports = {
  DATABASE_PUBLICATION_LABELS,
  mirroredDatabasePublication,
  databasePublicationLabel,
  databaseTargetLabel,
  databasePublicationMessage,
  databasePublicationEvidence,
};
