const {performance} = require('node:perf_hooks');

// Only display known protocol fields. An older host can send paths, account
// names or request parameters on other progress lines.
const summaryHeader = /^(?:[a-f0-9]{32}|[a-z-]+) 总\d+μs /;
const metric = /^(?:(?:准备|其他|预检|保存|回读|本地源码更新|索引核对与更新|远端源码下载|菜单|候选)\d+|(?:写入|提交)\d+B|复用\/无变化|增量\/\d+项|重建\/(?:项目目录或索引版本变化|授权范围或单据路由变化|核对期间目录或授权变化|改动量或复制成本较高|索引读取失败|首次或范围变更|显式请求|索引缺失|索引结构变更|API_INDEX_[A-Z_]+)|请求\(次\/累计\/最长\)|(?:GET|POST)\/[A-Za-z]+=\d+\/\d+\/\d+)$/;
const milestones = /^(?:本地源码更新 · 已处理 \d+\/\d+ 个文件|API 基线 · (?:检查本地存储格式|回收已释放的磁盘空间|无损压缩完成)|API 源码 · 已核对上次未完成的本地发布|平台登录已失效 · 恢复会话后重新下载源码分组|批量更新未取得编辑中的 PAGE 原生源码 · [A-Z_]+)$/;
const requestFailure = /^平台请求未完成 · \/develop\/[a-zA-Z/]+\.htm · [A-Z0-9_]+(?: · (?:HTTP \d+|[A-Za-z]+Error|(?:errno|winerror|verify_code)=-?\d+))* · 耗时 \d+ ms$/;

// Session callers already receive the detailed request statistics in the
// response. Only repeat the actionable stages in the shared output channel.
function uploadStages(summary) {
  return summary.split(' 请求(')[0].split(' ')
    .filter(part=>!/^(?:准备|其他)\d+$/.test(part))
    .map(part=>part.replace('本地源码更新','本地').replace('索引核对与更新','索引')).join(' ');
}

// One controller owns the wall clock. Backend request sums may overlap it.
let sequence = 0;
class ApiTiming {
  constructor(action, output, now = () => performance.now()) {
    this.output = output;
    this.now = now;
    this.started = this.since = now();
    this.tag = `API#${++sequence}`;
    this.label = `${this.tag} ${action}`;
    this.sessionUpload = action==='upload-reviewed';
    this.current = '准备';
    this.stages = new Map();
    this.outcome = '取消';
    output.show?.(true);
    output.appendLine(`${this.label} 开始`);
    this.feedback = now() - this.started;
  }

  mark(next) {
    const time = this.now();
    this.stages.set(this.current, (this.stages.get(this.current) || 0) + time - this.since);
    this.current = next;
    this.since = time;
  }

  bind(id) {
    if (typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id)) this.id = id;
  }

  summary(value) {
    if(typeof value!=='string' || !value.startsWith('计时 ') || /[\r\n]/.test(value))return;
    const summary=value.slice('计时 '.length);
    const header=summaryHeader.exec(summary)?.[0];
    if(!header || !summary.slice(header.length).split(' ').every(field=>metric.test(field)))return;
    const id=/^([a-f0-9]{32}) /.exec(header)?.[1];
    if(id && this.id && id!==this.id)return;
    if(id)this.bind(id);
    this.backend=summary.slice(summary.indexOf(' ')+1);
  }

  recordSave() {
    if(this.backend) this.output.appendLine(`${this.label} 保存请求 ${this.id || ''} ${this.backend}`);
    this.backend=undefined;
  }

  progress(text) {
    for (const line of text.trimEnd().split(/\r?\n/)) {
      if (line.startsWith('[谷神 API] 计时 ')) {
        this.summary(line.slice('[谷神 API] '.length));
      } else if (line.startsWith('[ToolHost] 请求排队')) {
        this.mark('后端排队');
      } else if (line.startsWith('[ToolHost] 排队结束')) {
        this.mark('后端');
      } else if (line.startsWith('[谷神 API] 已记录阶段 · ')) {
        // Older ToolHosts may append a private path after the stage.
        const stage = line.split(' · ')[2];
        if (/^[A-Z_]{1,64}$/.test(stage)) this.lastStage = stage;
      } else if (line.startsWith('[谷神 API] ')) {
        const message = line.slice('[谷神 API] '.length);
        if (milestones.test(message) || requestFailure.test(message)) {
          this.output.appendLine(`${this.label} ${message}`);
        } else if (message.startsWith('原生 PAGE 校验失败 · ')) {
          this.output.appendLine(`${this.label} 原生 PAGE 校验失败`);
        }
      } else {
        const cancel = /^(已请求协作式取消|当前阶段未接受取消|当前命令不支持执行中取消|取消控制消息未发送成功|当前 ToolHost 版本不支持协作式取消)[，；]/.exec(line);
        if (cancel) this.output.appendLine(`${this.label} ${cancel[1]}，请以最终结果为准。`);
      }
    }
  }

  finish() {
    this.mark('结束');
    const compact = this.sessionUpload && this.backend;
    const parts = [...this.stages]
      .filter(([label])=>!compact || !['准备','呈现'].includes(label))
      .map(([label,ms])=>(compact && label==='发送前复核' ? '复核' : label)+ms.toFixed(1));
    const backend = compact ? uploadStages(this.backend) : this.backend || this.lastStage;
    this.output.appendLine([compact ? this.tag : this.label, this.outcome,
      this.id && (compact ? this.id : '操作编号 '+this.id),
      '首反馈'+this.feedback.toFixed(1), ...parts, '耗时 '+(this.since-this.started).toFixed(1)+' ms',
      compact ? this.runtime?.replace(/^后端 /,'').replaceAll(' · ','/') : this.runtime,
      backend && (compact ? backend : '后端分段 '+backend)].filter(Boolean).join(' '));
  }
}

module.exports = {ApiTiming};
