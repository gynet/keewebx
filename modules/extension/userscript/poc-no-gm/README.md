# KeeWebX 无 GM 通信 PoC

这个独立实验用固定的假凭据测试 Safari 标签页交接。登录页脚本不调用 GM API，也不持久化任何数据。测试 App 只在自己的 IndexedDB 中保存一个填充开关。启用后，测试 App 按浏览器交给临时页的请求来源匹配条目 URL。每次点击建立新的 MessagePort，填完或超时就关闭。本实验没有接入正式 KeeWebX、KDBX 或加密凭据协议。

## Mac 上测试

在本目录执行 `node serve.mjs`。在同一个浏览器里打开：

- 测试 App：<http://127.0.0.1:8780/>
- 匹配站点 A：<http://127.0.0.1:8781/>
- 匹配站点 B：<http://127.0.0.1:8782/>
- 无匹配站点：<http://127.0.0.1:8783/>
- 脚本安装地址：<http://127.0.0.1:8781/no-gm-connect.user.js>

用脚本管理器安装这个独立脚本，允许它在测试登录页运行，然后刷新登录页。测试 App 保留一个标签页。

## iPhone 上测试

让 Mac 和 iPhone 使用同一个能互相访问的局域网。给 Mac 的局域网地址准备 iPhone 信任的 HTTPS 证书，再在本目录执行：

```sh
POC_HOST=192.168.0.145 POC_CERT=/path/to/server.pem POC_KEY=/path/to/server.key node serve.mjs
```

用命令打印的三个 HTTPS 地址。若使用本地 CA，先在手机安装该 CA 的公钥证书，再到「设置 → 通用 → 关于本机 → 证书信任设置」启用信任。测试完可从手机移除该证书。[Apple 证书信任说明](https://support.apple.com/zh-cn/102390)

## 测试流程

1. 先在测试 App 点 **Enable demo autofill**，等页面显示已启用，再保持此标签页打开。
2. 在登录页点 **Fill demo account**。如果 Safari 把你带到其他标签页，手动回到原来的登录页。两个字段应出现假凭据。
3. 刷新测试 App，在站点 B 填充。一次授权应同时适用于 A 和 B，各自只填自己的假账号。无匹配站点应显示 **No demo entry matches this origin**。在测试 App 点 **Forget approval** 后再试，应重新要求授权。
4. 退出 Safari 再打开后，在登录页点填充。PoC 会尝试自动唤醒已打开的测试 App，并等待它处理本次请求。Safari 若拒绝切页，可以点临时页的 **Open Test App**，或手动切到已有 App 再回登录页，无需重新点填充。授权开关保留，连接从头建立。
5. 如果超时，看临时页最后一条提示。它会区分 Worker 没有确认、找不到 App 标签页、App 标签页没有响应，以及已找到 App 但没有完成端口接收。两页的日志也会记录带时间戳的端口和查询事件。

本地跑法用不同端口区分来源。PoC 按条目 URL 的 scheme、hostname 和 port 精确匹配。接入正式 KeeWebX 时，可以复用保险库已有的 URL 匹配逻辑。

通过 HTTPS 反向代理跑临时在线测试时，可用 `POC_PUBLIC_ORIGINS` 配置四个用逗号分隔的 HTTPS 来源，顺序为测试 App、站点 A、站点 B、无匹配站点。它们分别代理本机 HTTP 的 8780 至 8783。
