// While the CLI helper owns the tavern port during upload/restore, browser navigations receive
// this self-contained waiting page instead of the JSON maintenance response. The page polls the
// helper's job endpoint, shows the engine's progress, waits through the restart gap, and reloads
// once the real tavern answers.

export function acceptsHtmlNavigation(req) {
  if (!req || (req.method !== 'GET' && req.method !== 'HEAD')) return false
  const accept = String(req.headers?.accept || '').toLowerCase()
  return accept.includes('text/html') || accept.includes('application/xhtml+xml')
}

export function formatWaitingBytes(value) {
  let bytes = Number(value) || 0
  if (bytes < 0) bytes = 0
  if (bytes < 1024) return Math.round(bytes) + ' B'
  let size = bytes
  const units = ['KB', 'MB', 'GB', 'TB']
  let unit = -1
  do {
    size /= 1024
    unit++
  } while (size >= 1024 && unit < units.length - 1)
  return size.toFixed(1) + ' ' + units[unit]
}

export function waitingPagePhaseLabel(op, phaseName, state) {
  if (state === 'waiting.confirm') return '等待确认'
  if (phaseName === 'scan') return op === 'restore' ? '备份当前数据' : '读取酒馆数据'
  if (phaseName === 'local-backup') return '备份当前数据'
  if (phaseName === 'encrypt') return '备份当前数据'
  if (phaseName === 'upload') return '上传存档'
  if (phaseName === 'staging') return '下载并准备恢复数据'
  if (phaseName === 'staged') return '准备恢复数据'
  if (phaseName === 'manifest') return '保存存档'
  if (phaseName === 'apply') return '恢复酒馆数据'
  if (op === 'restore') return '正在恢复所选存档…'
  return '正在准备上传…'
}

// Progress display for one helper job, mirroring the Android cloud-archive page: label and
// detail per engine phase, a determinate bar whenever done/total is known, and "apply" at 100%.
export function waitingProgress(job) {
  const data = job && typeof job === 'object' ? job : {}
  const op = data.op === 'restore' ? 'restore' : 'upload'
  const pending = data.pendingConfirm && typeof data.pendingConfirm === 'object' ? data.pendingConfirm : null
  if (pending) {
    return { label: '等待确认', detail: String(pending.message || ''), percent: 100, indeterminate: false }
  }
  if (data.phase === 'stopping') return { label: '正在停止酒馆…', detail: '', percent: 0, indeterminate: true }
  if (data.phase === 'starting') return { label: '正在重新启动酒馆…', detail: '', percent: 0, indeterminate: true }
  if (data.phase === 'cancelling') return { label: '正在取消…', detail: '', percent: 0, indeterminate: true }
  const progress = data.progress && typeof data.progress === 'object' ? data.progress : null
  if (!progress) {
    return { label: op === 'restore' ? '正在恢复所选存档…' : '正在准备上传…', detail: '', percent: 0, indeterminate: true }
  }
  const phaseName = typeof progress.phase === 'string' ? progress.phase : ''
  const label = waitingPagePhaseLabel(op, phaseName, data.state)
  let detail = ''
  let indeterminate = true
  let percent = 0
  if (phaseName === 'apply') {
    indeterminate = false
    percent = 100
    detail = '正在替换酒馆数据，请稍候…'
  } else {
    const total = Number(progress.total) || 0
    const done = Number(progress.done) || 0
    const bytes = Number(progress.bytes ?? progress.uploadedBytes) || 0
    if (total > 0) {
      indeterminate = false
      percent = Math.max(0, Math.min(100, Math.round(done * 100 / total)))
      detail = done + ' / ' + total + (phaseName === 'staging' ? ' 块' : '')
      if (bytes > 0) detail += ' · ' + formatWaitingBytes(bytes)
    } else if (phaseName === 'staged') {
      detail = '已处理 ' + (Number(progress.files) || 0) + ' 个文件'
    }
  }
  return { label, detail, percent, indeterminate }
}

const PAGE_SCRIPT_FUNCTIONS = [formatWaitingBytes, waitingPagePhaseLabel, waitingProgress]
  .map(fn => fn.toString()).join('\n')

export const WAITING_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>云端存档</title>
<noscript><meta http-equiv="refresh" content="2"></noscript>
<style>
html, body { height: 100%; }
body {
  margin: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif;
  color: #1f2328;
  background: #f6f5f3;
}
main {
  max-width: 28rem;
  width: calc(100% - 3rem);
  margin: 1.5rem;
  padding: 1.75rem 2rem;
  border: 1px solid #d8d5cf;
  border-radius: 14px;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
  box-sizing: border-box;
}
h1 { margin: 0 0 0.75rem; font-size: 1.25rem; }
p { margin: 0.4rem 0 0; line-height: 1.7; }
#progress { margin-top: 1.1rem; }
.bar {
  position: relative;
  height: 8px;
  overflow: hidden;
  border-radius: 999px;
  background: #e9e4dc;
}
.bar > span {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 0;
  border-radius: 999px;
  background: #c15f3c;
  transition: width 0.25s ease;
}
.bar.is-indeterminate > span {
  width: 35%;
  transition: none;
  animation: cloud-archive-slide 1.2s ease-in-out infinite;
}
@keyframes cloud-archive-slide {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(300%); }
}
#label { margin-top: 0.75rem; font-weight: 600; }
#meter-detail { margin-top: 0.25rem; font-size: 0.9rem; color: #6b665e; white-space: pre-wrap; }
#detail { margin-top: 0.75rem; color: #8a4b08; white-space: pre-wrap; }
@media (prefers-color-scheme: dark) {
  body { color: #e6e4e1; background: #181715; }
  main { border-color: #3a3835; background: #252320; box-shadow: none; }
  .bar { background: #3a3835; }
  .bar > span { background: #e08a62; }
  #meter-detail { color: #a8a29a; }
  #detail { color: #f0b36b; }
}
</style>
</head>
<body>
<main>
<h1>云端存档</h1>
<p id="message">正在处理云端存档，请稍候，完成后会自动回到酒馆。</p>
<div id="progress" hidden>
  <div id="bar" class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-label="云端存档进度"><span id="fill"></span></div>
  <p id="label"></p>
  <p id="meter-detail"></p>
</div>
<p id="detail" hidden></p>
</main>
<script>
${PAGE_SCRIPT_FUNCTIONS}
(function () {
  var message = document.getElementById('message');
  var detail = document.getElementById('detail');
  var progressBox = document.getElementById('progress');
  var bar = document.getElementById('bar');
  var fill = document.getElementById('fill');
  var label = document.getElementById('label');
  var meterDetail = document.getElementById('meter-detail');
  var stopped = false;
  function stop(title, text) {
    stopped = true;
    message.textContent = title;
    if (text) {
      detail.textContent = text;
      detail.hidden = false;
    }
    if (progressBox) progressBox.hidden = true;
  }
  function render(job) {
    var view = waitingProgress(job);
    if (!view) return;
    label.textContent = view.label;
    meterDetail.textContent = view.detail || '';
    progressBox.hidden = false;
    if (view.indeterminate) {
      bar.classList.add('is-indeterminate');
      bar.removeAttribute('aria-valuenow');
      fill.style.width = '';
    } else {
      bar.classList.remove('is-indeterminate');
      var percent = Math.max(0, Math.min(100, Math.round(view.percent || 0)));
      bar.setAttribute('aria-valuenow', String(percent));
      fill.style.width = percent + '%';
    }
    bar.setAttribute('aria-valuetext', view.label + (view.detail ? '，' + view.detail : ''));
  }
  function wait(ms) {
    return new Promise(function (resolve) { window.setTimeout(resolve, ms); });
  }
  async function poll() {
    while (!stopped) {
      try {
        var response = await fetch('/api/dsh-tavern/cloudArchiveJob', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          cache: 'no-store'
        });
        if (response.status === 401) {
          stop('酒馆已重新启动，但当前页面已失效。', '请从启动酒馆的窗口复制最新访问地址重新打开。');
          return;
        }
        var body = null;
        try { body = await response.json(); } catch (error) {}
        var job = body && body.ok ? body.job : null;
        if (job) {
          if (job.phase === 'restart-failed') {
            stop('酒馆未能自动重新启动。', String(job.restartError || '请回到命令行检查日志并手动启动酒馆。'));
            return;
          }
          if (job.phase === 'failed') {
            var reason = job.error && typeof job.error === 'object' ? job.error.message : '';
            stop('云端存档未完成。', String(reason || '请回到酒馆页面或命令行查看结果。'));
            return;
          }
        }
        var generation = body && typeof body.runtimeGeneration === 'string' ? body.runtimeGeneration : '';
        if (body && body.ok && generation && generation.indexOf('cloud-archive-') !== 0) {
          window.location.reload();
          return;
        }
        if (job) render(job);
      } catch (error) {
        // 酒馆重启的间隙里端口可能暂时没人监听，继续等待即可。
      }
      await wait(500);
    }
  }
  window.setTimeout(poll, 500);
})();
</script>
</body>
</html>
`
