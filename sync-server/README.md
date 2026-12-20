# VPS 同步服务端

Python 标准库实现的云端存档服务，位于自维护 `dsh-tavern` 分支的 `sync-server/` 目录。
服务端采用明文存储：保存明文块、明文清单和索引，酒馆凭据也随存档一起明文保存；不再需要
恢复密钥或主密钥。访问令牌只以 SHA-256 形式保存在配置中，客户端通过 HTTPS + Bearer 访问。
协议 v1，HTTP API 根路径默认 `/cloud-save/v1`。

明文存档包含 API Key、账号、登录 token、密码等敏感数据。VPS 磁盘、数据目录备份和访问令牌
都需要按敏感数据保护；这是明文化后的既定取舍。

## 文件

- `dsht_sync/`: 服务代码（`store.py` 文件+SQLite 存储，`http_server.py` API，`__main__.py` 入口）。
- `tools/dsht-sync-init`: 生成/轮换访问令牌，写入配置（配置只含令牌 SHA-256，令牌只打印一次）。
- `deploy/dsht-sync.service.in`: systemd 单元模板，由 `deploy/install.sh` 按安装配置渲染。
- `deploy/nginx-cloud-save.conf`: 加入现有 HTTPS server block 的 location 片段。
- `deploy/install.sh`: 安装/更新代码、用户、配置、systemd 单元；不自动改 nginx；路径、用户、服务名、监听地址和端口可用环境变量覆盖。
- `tests/test_http.py`: 单元/HTTP 测试。

## 首次部署

默认安装位置为 `/opt/dsht-sync`、`/etc/dsht-sync`、`/var/lib/dsht-sync`，默认服务名
`dsht-sync`、用户 `dshtsync`、监听 `127.0.0.1:9451`、API 根路径 `/cloud-save`。这些值都
不是写死的个人配置，可在执行安装前用环境变量覆盖：

| 环境变量 | 默认值 | 作用 |
|---|---|---|
| `DSHT_SYNC_SERVICE_NAME` | `dsht-sync` | systemd 服务名（不含 `.service`） |
| `DSHT_SYNC_PREFIX` | `/opt/dsht-sync` | 安装根目录；下面默认放 `app/` |
| `DSHT_SYNC_APP_DIR` | `$DSHT_SYNC_PREFIX/app` | 应用代码目录 |
| `DSHT_SYNC_CONFIG_DIR` | `/etc/dsht-sync` | 配置目录 |
| `DSHT_SYNC_CONFIG_FILE` | `$DSHT_SYNC_CONFIG_DIR/config.json` | 配置文件路径 |
| `DSHT_SYNC_DATA_DIR` | `/var/lib/dsht-sync` | 数据目录（明文块与索引） |
| `DSHT_SYNC_INIT_PATH` | `/usr/local/sbin/dsht-sync-init` | 令牌初始化工具安装路径 |
| `DSHT_SYNC_USER` | `dshtsync` | 运行服务的专用系统用户和组 |
| `DSHT_SYNC_LISTEN_HOST` | `127.0.0.1` | 服务监听地址 |
| `DSHT_SYNC_LISTEN_PORT` | `9451` | 服务监听端口 |
| `DSHT_SYNC_BASE_PATH` | `/cloud-save` | API 根路径 |
| `DSHT_SYNC_PYTHON` | `command -v python3` | 运行服务的 Python 3 解释器 |

例如换端口和目录：

```sh
sudo DSHT_SYNC_PREFIX=/srv/dsht-sync \
  DSHT_SYNC_CONFIG_DIR=/etc/dsht-sync \
  DSHT_SYNC_DATA_DIR=/srv/dsht-sync/data \
  DSHT_SYNC_LISTEN_PORT=9500 \
  bash deploy/install.sh
```

1. 把本目录放到 VPS 任意目录，以 root 执行 `deploy/install.sh`：

   ```sh
   bash deploy/install.sh
   ```

   脚本会创建专用系统用户、安装代码和初始化工具、生成 `config.json`（默认 root:dshtsync
   0640，数据目录 0700 归服务用户）、渲染并安装 systemd 单元、启动服务。首次生成令牌时脚本
   会打印**一次**访问令牌，立即填到手机「云端存档」的访问令牌栏；不要把它留在 shell 历史、
   日志或文档里。
2. 在现有 HTTPS 站点的 `server { ... }` 中加入 `deploy/nginx-cloud-save.conf` 的内容
   （或 `include` 它），保证 `location ^~ /cloud-save/` 在 `auth_basic` 之外且保留
   `Authorization` 请求头。若改了监听端口或根路径，同时修改片段中的 `proxy_pass` 上游端口/路径。
   然后执行：

   ```sh
   nginx -t && systemctl reload nginx
   ```
3. 核对本机健康检查与鉴权：

   ```sh
   curl -fsS http://127.0.0.1:9451/healthz
   curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9451/cloud-save/v1/meta   # 401
   ```

   以上是默认端口和路径；如果安装时改过，按实际值替换。

4. 手机在「云端存档」页填写服务地址（例如 `https://<你的域名>/cloud-save`，端口按实际部署）和访问令牌；首次连接会自动创建或复用云端资料库，不需要恢复密钥。服务地址不是编译进 APK 的固定值，可在页面里填写或更改。

## 访问令牌与配置

- 配置文件 `config.json` 字段：`listen_host`（默认安装为 `127.0.0.1`）、`listen_port`（默认安装为 9451）、
  `base_path`（默认 `/cloud-save`）、`data_dir`、`token_sha256`、`max_snapshots`（10）、
  `gc_ttl_seconds`（86400）。块/清单上限由 `SyncStore` 默认值控制（4 MiB+64、8 MiB）。
- 访问令牌不会写进配置或日志；服务只比较 SHA-256。配置文件、数据目录和单元文件路径以
  `install.sh` 的变量为准；使用默认路径时轮换令牌：

  ```sh
  sudo dsht-sync-init --rotate-token --config /etc/dsht-sync/config.json
  sudo chgrp dshtsync /etc/dsht-sync/config.json && sudo chmod 0640 /etc/dsht-sync/config.json
  sudo systemctl restart dsht-sync
  ```

  旧令牌立即失效，手机需要重新输入新令牌（云端资料库和存档保留）。
- 重启时 `SyncStore` 会清掉 `data/tmp/` 中半写临时文件；GC 每小时清理未被任何快照引用且超过
  TTL 的块/清单和过期临时文件。磁盘不足（ENOSPC/EDQUOT）时 API 返回 507
  `insufficient_storage`，并写 journal 错误日志。

## API 摘要

所有 `/cloud-save/v1/*` 请求需要 `Authorization: Bearer <访问令牌>`。服务端返回原始明文字节
（块 `PUT/GET /v1/chunks/{id}`，清单 `PUT /v1/manifests/{sha256}`、`GET /v1/snapshots/{id}/manifest`）
或 JSON。主要接口：`GET /v1/meta`、`GET/PUT /v1/vault`（只可创建一次）、`POST /v1/chunks/present`、
`GET/POST /v1/snapshots`（POST 提交快照，满 10 份时必须带 `expectedEvict` 确认淘汰最旧一份）、
`GET /v1/snapshots`、`GET /v1/snapshots/{id}`。`/healthz` 免鉴权且只用于存活探针。

限制（生产默认）：单个块 4 MiB+64 字节、清单 8 MiB、JSON 2 MiB、vault 64 KiB、单次
`present` 最多 1000 个 ID；快照最多 50000 块。

## 备份、恢复与升级

- 数据目录（默认 `/var/lib/dsht-sync`）中保存明文块、明文清单和索引，内容包含酒馆凭据；每日备份
  该目录（含 `state.sqlite3`、`chunks/`、`manifests/`）时也要按敏感数据保护。丢失 VPS 磁盘
  会丢云端存档（手机若还有数据/本机备份可重新上传）。
- 升级前备份整个数据目录；*不要*用旧代码打开更新 schema 的数据目录（schema 只向上升级，
  启动时发现更高 `schema_version` 会拒绝启动）。回滚时恢复旧代码+旧数据备份。
- 系统服务故障排查：

  ```sh
  systemctl status dsht-sync
  journalctl -u dsht-sync --since '30 min ago'
  ls -la /var/lib/dsht-sync
  ```

  服务名和目录使用自定义值时，按 `install.sh` 的输出替换。

## 测试

在装有 Python 3 的机器上（本仓库在 VPS 上跑过）：

```sh
python3 -m unittest discover -s tests -v
```

覆盖鉴权、vault 只创建一次、块/清单/快照往返、缺失块与清单、10 份保留与
`expectedEvict` 确认淘汰、幂等/冲突、大小限制、磁盘不足 507 和重启清理半写临时文件。
跨语言端到端联调见 `android/native/sync-engine/test/interop-live.mjs`（Node 24 + 本服务端）。
