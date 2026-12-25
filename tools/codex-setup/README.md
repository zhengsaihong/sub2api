# Codex 配置助手

适用于 Windows 10 和 Windows 11 x64。先完全退出 Codex，再核对接口地址和模型，粘贴 API Key，点击「保存配置」。保存成功后直接重新打开 Codex，新建对话测试。

- 与 terln-agent 的自定义模式使用同一文件 `%USERPROFILE%\.codex\config.toml`。不读取 `CODEX_HOME` 来选择配置文件。如果 Codex 另设了配置目录，请留意它与保存结果窗口所示路径是否相同。
- 接口地址默认留空，模型默认为 `gpt-6.1-sol`。两项都能修改。服务商名称取自你填写的域名。
- 自定义模式使用 `model_provider = "custom"` 和 `model_reasoning_effort = "high"`。助手在 `[model_providers.custom]` 下写入 `name`、`wire_api`、`base_url` 和 `experimental_bearer_token`。保存和恢复时会移除当前 Codex 不支持的顶层 `profile` 和 `disable_response_storage` 字段。
- 保存前先检查生成的配置，再将新内容完整写入同目录的临时文件，替换原文件后重新读取核对。助手不创建备份，不联网，不启动 Codex。
- API Key 在配置文件中以明文保存。重新打开助手时，密码框会以圆点显示当前密钥。粘贴会替换整个密码框的内容，无需先全选。请先修改地址，再粘贴密钥。更改地址会清空输入框中的密钥，防止把密钥发到其他接口。
- 在 Codex 中单独清除默认模型后，助手仍显示已保存的自定义地址和密钥。模型框会预填 `gpt-6.1-sol`，点击保存后才写入。单独清除密钥也会保留地址和模型。
- 从自定义模式恢复官方时会写入 `model_provider = "openai"`，清除自定义密钥、模型和相关认证设置。重新接入需重新粘贴密钥。已经是官方模式时会保留原有模型和推理设置。未配置时不会新建文件。助手不会改动 `auth.json`、MCP 或项目设置。
- 官方模式表示使用 OpenAI 官方接口。若 Codex 原先用 API Key 登录，恢复后仍会保留该登录方式。要使用 ChatGPT 账号，请在 Codex 中退出原登录再选择 ChatGPT 登录。
- 助手使用固定的 `[model_providers.custom]`，保存时会替换已有的同名配置。如果其他配置档案共用本次切换掉的服务商，助手会移除该服务商的 `experimental_bearer_token`。共用原密钥的档案需要重新填写密钥。
- 使用 terln-agent 启动 Codex 时，该程序会按自身所选模式和保存的设置重新写入配置。此工具不会修改 terln-agent 自己的设置。
- 右键以管理员身份运行时，使用启动账户的用户目录和权限。若文件只读，写入时临时解除只读并在完成后恢复。

## 构建

在装有 Rust MSVC 工具链和 Windows SDK 的 x64 Developer PowerShell 中进入本目录，确保 `rc.exe` 在 PATH 中。

```powershell
cargo test --locked
cargo build --release --locked
```

产物为 `target\release\codex-setup.exe`，可单独分发。 GitHub Release 附件名为 `CodexConfigTool.exe`。
