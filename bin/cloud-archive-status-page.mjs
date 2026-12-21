// While the CLI helper owns the tavern port during upload/restore, browser navigations receive
// this self-contained waiting page instead of the JSON maintenance response. The page polls the
// helper's job endpoint, waits through the restart gap, and reloads once the real tavern answers.

export function acceptsHtmlNavigation(req) {
  if (!req || (req.method !== 'GET' && req.method !== 'HEAD')) return false
  const accept = String(req.headers?.accept || '').toLowerCase()
  return accept.includes('text/html') || accept.includes('application/xhtml+xml')
}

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
  margin: 1.5rem;
  padding: 1.75rem 2rem;
  border: 1px solid #d8d5cf;
  border-radius: 14px;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}
h1 { margin: 0 0 0.75rem; font-size: 1.25rem; }
p { margin: 0.4rem 0 0; line-height: 1.7; }
#detail { color: #8a4b08; white-space: pre-wrap; }
@media (prefers-color-scheme: dark) {
  body { color: #e6e4e1; background: #181715; }
  main { border-color: #3a3835; background: #252320; box-shadow: none; }
  #detail { color: #f0b36b; }
}
</style>
</head>
<body>
<main>
<h1>云端存档</h1>
<p id="message">正在处理云端存档，请稍候，完成后会自动回到酒馆。</p>
<p id="detail" hidden></p>
</main>
<script>
(function () {
  var message = document.getElementById('message');
  var detail = document.getElementById('detail');
  var stopped = false;
  function stop(title, text) {
    stopped = true;
    message.textContent = title;
    if (text) {
      detail.textContent = text;
      detail.hidden = false;
    }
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
        if (body && body.ok && body.job && body.job.phase === 'restart-failed') {
          stop('酒馆未能自动重新启动。', String(body.job.restartError || '请回到命令行检查日志并手动启动酒馆。'));
          return;
        }
        var generation = body && typeof body.runtimeGeneration === 'string' ? body.runtimeGeneration : '';
        if (body && body.ok && generation && generation.indexOf('cloud-archive-') !== 0) {
          window.location.reload();
          return;
        }
      } catch (error) {
        // 酒馆重启的间隙里端口可能暂时没人监听，继续等待即可。
      }
      await wait(1500);
    }
  }
  window.setTimeout(poll, 1200);
})();
</script>
</body>
</html>
`
