# OpenAI 登录 Worker（2FA 批量导入用）

为 Sub2API 后端的「OpenAI 2FA 登录导入」功能提供独立的登录服务。后端通过
`OPENAI_TWO_FA_LOGIN_ENDPOINT` 指向本服务；本服务使用账号邮箱 + 密码 + TOTP 密钥，
在服务端完成 OpenAI（Excel PKCE profile）OAuth 登录，并把获得的
`access_token` / `refresh_token` / `id_token` 以 NDJSON 流式协议返回给后端，
由后端复用既有 OAuth 导入管道创建账号。凭据只在内存中流转，不落盘、不写日志。

## 协议

```
POST /login
Content-Type: application/json

{"action":"start","email":"user@example.com","auth_mode":"password_2fa",
 "password":"...","mfa_secret":"JBSWY3DPEHPK3PXP"}
```

响应为逐行 JSON（NDJSON）：

```
{"type":"progress","payload":{"stage":"starting"}}
{"type":"result","payload":{"credential":{"access_token":"...","refresh_token":"...","id_token":"..."}}}
```

失败时最后一行为：

```
{"type":"result","payload":{"error":{"code":"login_failed","message":"Excel password/TOTP login failed (stage=web_login, reason=password_rejected)"}}}
```

错误信息只包含阶段/原因短标签，不会回显密码或令牌。

## 构建

镜像基于公开依赖构建（无需任何私有构建上下文）：

- Python 3.12 slim（bookworm）
- Node.js 22（官方二进制）
- `poxiao33/toSub2` 固定 commit（默认 `8548397e89bf80e508eda64a87e0d556d43abc84`）
- npm 依赖 `jsdom`（来自 `package.json` / `package-lock.json`）
- pip 依赖 `curl_cffi`

```bash
docker build -t openai-login-worker:0.2.29 tools/openai-login-worker/
```

如需更换 toSub2 版本：

```bash
docker build --build-arg TOSUB2_COMMIT=<commit> -t openai-login-worker:0.2.29 tools/openai-login-worker/
```

## 运行

```bash
docker run -d --name openai-login-worker \
  -p 127.0.0.1:18084:8080 \
  -e OPENAI_TWO_FA_LOGIN_WORKER_TOKEN=<随机长字符串> \
  openai-login-worker:0.2.29
```

环境变量：

| 变量 | 说明 |
| --- | --- |
| `PORT` | 监听端口，默认 `8080` |
| `TOSUB2_ROOT` | toSub2 检出目录，镜像内固定为 `/build/tosub2` |
| `NODE_EXECUTABLE` | Node 可执行文件，默认 `node` |
| `OPENAI_TWO_FA_LOGIN_WORKER_TOKEN` | 可选 Bearer Token；设置后请求必须带 `Authorization: Bearer <token>` |

健康检查使用 `GET /health`，正常时返回 `200` 和 `{"status":"ok"}`。

## 与 Sub2API 对接

在 Sub2API 的 compose / 环境变量中加入：

```
OPENAI_TWO_FA_LOGIN_ENDPOINT=http://openai-login-worker:8080/login
OPENAI_TWO_FA_LOGIN_TOKEN=<与 worker 的 OPENAI_TWO_FA_LOGIN_WORKER_TOKEN 相同，可选>
```

若 worker 与 Sub2API 不在同一网络，把 endpoint 写成
`http://127.0.0.1:18084/login`（按实际映射端口）并确保仅监听回环或内网。

之后在管理后台「添加账号 → OpenAI」会出现第三张卡片「2FA 登录导入」，按行输入
`邮箱----密码----TOTP密钥` 即可批量导入。

表单中选择的账号代理也会传给 worker 用于实际登录，而不是只在账号导入后生效。
所选代理不存在、未启用或已过期时，批次会在启动前直接报错，不会静默改为直连。

## 目录内容

| 文件 | 来源/作用 |
| --- | --- |
| `server.py` | 本仓库新增：NDJSON 协议 HTTP 服务 |
| `openai_oauth_reauth_worker.py` | 移植自 ranxi/sub2api：`process_password_claim` 登录引擎 |
| `openai_excel_oauth_adapter.py` | 移植：把 toSub2 运行时改造为 Excel PKCE profile |
| `openai_excel_password_flow.mjs` | 移植：密码 + TOTP + 工作区选择的网页登录流程 |
| `openai_excel_2fa_login.py` | 移植：隔离 CLI（调试用，可选） |
| `openai_totp_rotation.py` / `openai_totp_journal.mjs` | 移植：TOTP 轮换相关（导入路径所需） |
| `package.json` / `package-lock.json` | toSub2 目录内所需的 `jsdom` 依赖锁定 |

## 注意事项

- 登录协议对网页结构敏感；OpenAI 改版后可能需要更新 toSub2 commit 与适配器补丁
  （`openai_excel_oauth_adapter.py` 中 `replace_exact` 均为精确匹配，失败即报
  `unsupported_toSub2_runtime_layout`，不会静默降级）。
- 单次登录上限约 10 分钟（worker 内部），Sub2API 后端单请求超时为 5 分钟；
  正常登录远快于该值，如遇超时可检查代理或风控阶段标签。
- 镜像内 Node 为按架构下载的官方二进制；默认构建 amd64。arm64 需带
  `--platform linux/arm64` 并确认构建参数 `TARGETARCH=arm64`。
