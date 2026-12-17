# OpenAI 登录 Worker（2FA 批量导入用）

为 Sub2API 后端的「OpenAI 2FA 登录导入」功能提供独立的登录服务。后端通过
`OPENAI_TWO_FA_LOGIN_ENDPOINT` 指向本服务；本服务使用账号邮箱 + 密码 + TOTP 密钥，
调用原项目配置的首次登录服务完成标准 Codex OAuth 登录，并把获得的
`access_token` / `refresh_token` / `id_token` 以 NDJSON 流式协议返回给后端，
由后端复用既有 OAuth 导入管道创建账号。后端会核验 ID Token 的邮箱和 OAuth
客户端，不匹配时不会导入或显示成功。凭据只在内存中流转，不落盘、不写日志。

首次登录默认请求 `https://session.ameng2027.xyz/api/v1/relogin`，请求携带原项目
要求的 `X-Session-Studio-Relogin: 1` 和每次随机的 `X-Session-Studio-Client`。
登录邮箱、密码和 TOTP 会发送给该服务；它是第三方服务，只有在确认信任它或配置
自有兼容服务后才应启用此功能。原项目首次远程授权不使用账号代理，账号代理用于
导入后的上游访问。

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
{"type":"result","payload":{"error":{"code":"login_failed","message":"password/TOTP login failed"}}}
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
| `OPENAI_TWO_FA_INITIAL_LOGIN_ENDPOINT` | 首次登录服务，默认 `https://session.ameng2027.xyz/api/v1/relogin` |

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

表单中选择的账号代理用于导入后的账号访问；首次远程授权由首次登录服务执行。

## 目录内容

| 文件 | 来源/作用 |
| --- | --- |
| `server.py` | 本仓库新增：受保护的 NDJSON 适配服务，按原项目协议调用首次登录服务 |
| `openai_oauth_reauth_worker.py` | 移植自 ranxi/sub2api：`process_password_claim` 登录引擎 |
| `openai_excel_oauth_adapter.py` | 原项目保留的隔离 Excel PKCE 实验适配器；首次登录不使用 |
| `openai_excel_password_flow.mjs` | 原项目保留的隔离 Excel 登录流程；首次登录不使用 |
| `openai_excel_2fa_login.py` | 原项目保留的隔离调试 CLI；首次登录不使用 |
| `openai_totp_rotation.py` / `openai_totp_journal.mjs` | 移植：TOTP 轮换相关（导入路径所需） |
| `package.json` / `package-lock.json` | toSub2 目录内所需的 `jsdom` 依赖锁定 |

## 注意事项

- 首次登录由外部服务执行；本项目固定 toSub2 运行时只保留给原项目的本地重登能力。
- worker 与 Sub2API 后端的单次登录上限均为 25 分钟；超时可检查代理或风控阶段标签。
- 镜像内 Node 为按架构下载的官方二进制；默认构建 amd64。arm64 需带
  `--platform linux/arm64` 并确认构建参数 `TARGETARCH=arm64`。
