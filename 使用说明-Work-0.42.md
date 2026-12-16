# Accio Switch 本地适配版

适用于 Windows 上的 Accio Work 0.42.0。基于 xyh9949/Accio-Switch 0.4.6，版本标识为 0.4.6-work.42.5。保留上游 MIT 许可证。本版未修改 Accio Work 安装文件。

## 日常使用

1. 使用 Magpie 时先启动它。直连 DeepSeek 可以直接启动适配版。先退出原版 Switch，避免单实例锁把窗口切回旧版。
2. 在本目录打开 `release\Work-0.42\Accio Switch.exe`，保留同目录的运行文件。标题应包含“Work 0.42 适配版”。
3. 保持 Custom 模式，确认默认模型和 Bridge ready。冷启动时从 Switch 点 Launch Accio。若 Accio 已经由适配版启动，可以直接对话。若之前直接打开了 Accio，请保存任务并正常退出 Accio，再从 Switch 启动。上游 Restart Accio 按钮会强制结束现有进程。
4. 在 Accio 选择模型，或用 Auto 走 Switch 的默认模型。最小化 Switch 可留在系统托盘，关闭会停止桥接。Logs 中可查实际请求模型和耗时。

## 切换供应商

选择供应商后，填写 Base URL、密钥和模型，点击 Save。切换回来会恢复最近保存的地址和模型，同一供应商下也可从 Base URL 下拉列表选择其他已保存地址。密钥按供应商和地址分别加密保存。显示“已加密保存”时留空即可沿用，输入新密钥再保存会替换当前地址的密钥。未保存的输入可在切换供应商时暂存，退出后丢弃。切换地址时会清空未保存的密钥。测试连接和拉取模型也会保存当前配置。

第一次启动会将旧版密钥关联到旧版最后保存的供应商和地址。已被覆盖的其他密钥需重新输入一次。旧版只识别单份密钥，且与新版共用配置目录，避免交替运行。若要回退，请先在新版切回升级前的地址并保存，回退后核对地址和密钥再使用。

DeepSeek Flash 和 Pro 在压缩长输入时保留 Accio 请求的回答预算，默认 16,384 tokens，摘要仍单独限长。没有正文或工具调用且因长度截断时，Switch 最多额外请求一次，可能产生额外用量。直连 DeepSeek 的恢复请求和摘要会关闭思考。第三方网关的恢复请求只提示精简回答。

## 上下文与摘要

在 Route 第 3 步修改设置，然后点击 Save。

直连 `https://api.deepseek.com` 或其 `/v1` 地址时，若接口没有返回容量，`deepseek-flash` 和 `deepseek-v4-pro` 使用 [DeepSeek 官方规格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing) 的 1,000,000 上下文。此规则不扩展到同名第三方模型。已有明确容量和手动下调的设置仍优先。

- 上下文按模型保存。留空时使用 Fetch models 读到的当前容量；没有有效数据时回退到 128,000。首次升级时，如果本机网关有旧模型列表且已启用自动桥接，Switch 会尝试补齐已缓存模型的容量，保留当前模型。如果当时 Magpie 未运行，请启动后点击 Fetch models。修改后需要 Accio 重新加载模型列表，必要时先保存工作并正常退出，再从 Switch 启动。
- 如果要控制发送给服务商的历史长度，可以在选定模型后输入较低的上下文窗口，例如 256000。此值是给 Accio 预估上下文的依据，实际输入仍由 Accio 和 Switch 共同裁剪。容量增加可能带来更多输入用量。
- 自动摘要输出上限默认 2,000 tokens，可在 512–8,192 之间修改。只处理可识别的历史压缩请求，并保留请求本身更低的限制。若供应商忽略上限，额外按字符保护，截短时附加提示。摘要会丢失细节，涉及商品修改前应核对原始记录。普通聊天和业务报告沿用原有策略。
- 在 bridge.log 查找 Compaction summary 查看预算、返回用量、字符数及是否截短。设置不会修复已失败的历史消息，也不会改变 Accio 内置的压缩比例。

## 验证与限制

“Bridge ready”表示 Switch 已在本机监听。“Accio Work”一行显示绿色，表示当前 Accio 进程的网关记录和 Switch 的监听端口一致。模型服务的可用性另由 Test endpoint 检查。0.4.6-work.42.2 会在同一进程内保留验证结果，避免启动记录滚出最近 2 MB 日志后误报灰灯。换进程、换端口或监听停止后，旧状态不能单独作为验证依据。

- 通过本机 Magpie 和 deepseek/deepseek-flash 验证了两轮文字问答及范围、领域分类。分类和自动标题等后台请求也可能产生模型用量。
- Accio 会附带系统上下文与工具定义，长请求可能触发上游 Switch 原有的截断策略。涉及客户或店铺数据前，请确认模型服务可以处理这些信息。
- 未验证实际业务工具执行、图片、向量服务及后续版本兼容性。其他类型的空消息请求会在本地拒绝。
- 恢复原版时，先正常退出 Accio 和适配版，再打开原来的桌面程序。若要完全恢复官方路由，退出两者后直接打开 Accio Work。

## 开发

源码来自 GitHub main 的 ZIP 快照，未附 Git 历史。运行 `npm.cmd test` 可执行离线测试。关闭适配版后，在本目录执行以下 PowerShell 命令。已有运行环境时可直接运行 `node scripts/build-local.mjs`。首次构建需要下列命令中的原版便携程序和 7-Zip。

```powershell
npm.cmd ci --ignore-scripts --legacy-peer-deps --omit=dev --no-audit --no-fund --cache .\.npm-cache --replace-registry-host=always --registry=https://registry.npmjs.org
node scripts/build-local.mjs "$HOME\Desktop\Accio-Switch-0.4.6.exe" "D:\7-Zip\7z.exe"
```

构建脚本会编译 React 界面和复制 Electron 端代码。启动桥接后，可以使用 `node scripts/check-context.mjs --live 8787` 发送两条真实测试请求。测试使用虚构记录及短问答，会消耗当前模型的额度。
