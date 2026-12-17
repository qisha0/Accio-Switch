# Accio Switch · Accio Work 0.42 适配版

Accio Switch 是 Windows 上的本地模型桥接工具。它在 Accio Work 和 OpenAI 兼容接口之间转换聊天、模型列表和流式响应，让 Accio Work 可以使用自己配置的模型。账号登录、授权和非模型业务请求仍由 Accio 官方服务处理。

这个 fork 基于 [xyh9949/Accio-Switch v0.4.6](https://github.com/xyh9949/Accio-Switch/releases/tag/v0.4.6)，适配代码在 [work-0.42](https://github.com/qisha0/Accio-Switch/tree/work-0.42) 分支。感谢上游作者和贡献者提供原始实现。

| 项目 | 版本与范围 |
| --- | --- |
| Accio Work | **0.42.0**，已在 Windows 实测 |
| Accio Switch | **0.4.6-work.42.5** |
| 运行方式 | Windows x64，Electron，本地 Bridge 默认监听 127.0.0.1:8787 |
| 已实测的模型接入 | 直连 DeepSeek Flash，以及通过本机 Magpie 接入 DeepSeek Flash |

## Fork 后的改动

| 改动 | 使用时的变化 |
| --- | --- |
| **Accio Work 0.42 协议适配** | 支持 gzip 压缩的模型请求、自动模型路由，以及部分没有聊天正文的范围和领域分类请求。Accio 中明确选择的模型优先，Auto 使用 Switch 中的 Default model。 |
| **按模型配置上下文** | 拉取模型时尝试读取接口提供的上下文容量，也可为每个模型手动设置上限。接口未提供容量时使用默认值，部分 DeepSeek 直连模型有专门的容量配置。 |
| **自动摘要限长** | 为 Accio 的历史压缩单独设置输出预算，默认 2,000 tokens，可在 512–8,192 之间调整。供应商忽略预算时，Bridge 还会限制返回的摘要文本长度。 |
| **DeepSeek 空回复恢复** | 压缩长输入时保留 DeepSeek 的回答预算。模型耗尽输出预算且没有正文或工具调用时，最多重试一次。直连 DeepSeek 的恢复请求会关闭思考，第三方网关的恢复请求会提示模型简短回答。 |
| **按供应商和地址保存密钥** | 切换后可恢复该供应商和 Base URL 的模型配置。API Key 通过 Windows 安全存储分别加密，已保存的密钥留空即可沿用。首次启动会把旧版密钥关联到旧版最后保存的地址。 |
| **更稳定的代理状态** | 按当前 Accio 进程和 Bridge 端口核对网关。仍在代理中的同一进程可以保留已验证状态，避免启动记录从近期日志中滚出后显示灰灯。 |

## 构建 Windows 便携版

适配分支提供源码。首次构建需要 Node.js 22 或更高版本、7-Zip，以及上游 v0.4.6 发布的 **Accio-Switch-0.4.6.exe**。构建脚本会校验上游 EXE 的 SHA-256，再使用其中的 Electron 运行时打包适配代码。[下载上游 v0.4.6 便携版](https://github.com/xyh9949/Accio-Switch/releases/tag/v0.4.6)

在 PowerShell 运行以下命令。示例假定上游 EXE 已下载到 Windows 的 Downloads 目录，7-Zip 安装在 Program Files。

```powershell
git clone --branch work-0.42 https://github.com/qisha0/Accio-Switch.git
Set-Location Accio-Switch
npm.cmd ci --ignore-scripts --legacy-peer-deps --omit=dev --cache .\.npm-cache --replace-registry-host=always --registry=https://registry.npmjs.org
npm.cmd test
$portable = Join-Path $env:USERPROFILE 'Downloads\Accio-Switch-0.4.6.exe'
$sevenZip = Join-Path $env:ProgramFiles '7-Zip\7z.exe'
node scripts/build-local.mjs $portable $sevenZip
```

构建后打开 **release\Work-0.42\Accio Switch.exe**，与同目录的运行文件一起使用。已有该目录时，运行 **node scripts/build-local.mjs** 即可重新编译和复制适配代码。

## 连接自定义模型

1. 在 Accio Work 中完成 Alibaba.com 登录和授权，然后保存当前任务并退出 Accio Work 和旧版 Switch。
2. 打开适配版 Switch，选择 **Custom**。在 **Choose provider** 选择接口类型，填写 **Base URL** 和 **API key**。使用 Magpie 时，先启动本机网关。
3. 点击 **Fetch models** 并选择 **Default model**。也可以手动填写接口支持的模型 ID。点击 **Test endpoint** 检查实际对话，再点 **Save**。
4. 在 Switch 中点击 **Launch Accio**。看到 **Bridge ready** 和 **Running through proxy** 后，在 Accio Work 里选择模型并开始对话。要使用官方模型链路，可在 Switch 选择 **Official**。
5. 切换供应商或 Base URL 后点击 **Save**，即可应用对应的配置。模型列表和上下文设置更新后，可在 Accio 中重新加载模型列表。

Base URL 填服务商提供的 OpenAI 兼容根地址。直连 DeepSeek 可使用 **https://api.deepseek.com/v1**。长对话的上下文与摘要设置、密钥迁移和日志说明见 [Work 0.42 使用说明](./使用说明-Work-0.42.md)。

## 验证范围

- **实际连接**覆盖文字多轮对话、范围与领域分类，以及 DeepSeek 直连在低输出预算下的空回复恢复。
- **自动化测试**共 54 项，覆盖压缩请求路由、模型容量、摘要预算、密钥迁移与隔离，以及回复转换等。
- 实际业务工具执行、生图、Embedding 和其他 Accio Work 版本尚未完成实测。第三方模型对工具调用、上下文容量和流式响应的支持以接口实际表现为准。

## 维护与许可

适配问题可在 [本 fork 的 Issues](https://github.com/qisha0/Accio-Switch/issues) 反馈。请附上 Accio Work 与 Switch 的版本、服务商类型、模型、复现步骤和脱敏后的错误信息。

本项目沿用上游 [MIT License](./LICENSE)，由社区独立维护。Accio Work 和 Alibaba.com 服务由各自权利人提供。Custom 模式会将匹配的模型请求发送到所配置的模型服务，请按该服务的数据处理条款选择可以发送的内容。
