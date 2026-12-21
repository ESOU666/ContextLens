# Context Lens

在 Mac 上使用 ChatGPT 桌面版的 Codex 时，把鼠标停在上下文圆环上，即可查看最近请求、本轮和整个会话的 Token 用量、缓存命中率和美元费用估算。特别适合检查分支聊天的首次请求是否命中了缓存。

**[下载 Mac 版 · Apple Silicon](https://github.com/ESOU666/ContextLens/releases/latest)** · [从源码构建](#源码与验证) · [计费说明](#怎么看)

<p align="center">
  <img src="./preview.png" width="460" alt="Context Lens 的中文用量面板，包含缓存命中、未缓存输入、输出和消费三列对比">
</p>

预览图使用模拟数据。Context Lens 是非官方本地启动器，适配 ChatGPT Desktop 26.1215.41732，界面为简体中文。

## 安装与使用

1. 使用 Apple Silicon Mac 和 macOS 14.4 或更高版本。确认官方应用位于 `/Applications/ChatGPT.app`，且含内置 Node 运行时。
2. 从 [Releases](https://github.com/ESOU666/ContextLens/releases) 下载 `ContextLens-v1.5-macOS-arm64.zip` 并解压，将 **Context Lens.app** 拖入「应用程序」。发行包仅在本地签名，未经过 Apple 公证，macOS 可能阻止打开。也可以在审阅源码后自行构建。
3. 等进行中的任务结束，按 **⌘Q** 完全退出 ChatGPT，再双击 **Context Lens**。之后每次需要增强显示时，都从这个入口启动。
4. 打开本地 Codex 聊天，悬停在输入框下方的小圆环上。原生圆环缺失时，启动器会尝试在模型按钮旁补一个虚线圆环。

要恢复原生界面，按 ⌘Q 退出后直接打开 ChatGPT。要移除启动器，退出后删除 Context Lens.app 即可。

## 怎么看

- **上下文**优先使用客户端提供的占用数据。备用圆环首次悬停时读取日志，显示「最近记录」表示使用最后一次请求的 Token 总数和该记录对应的窗口上限，压缩或切换模型后可能与当前上下文不同。**最近请求**是最后一条已记录的模型请求。一次用户发言可能触发多次请求，合在一起是**本轮**。**会话累计**使用日志报告的累计值，分支可能含继承用量，不能把它当作新分支独自产生的消耗。
- **本轮首请求**统计的是当前轮的第一条记录。判断一次新分支是否复用缓存，请在新分支第一轮查看。后续提问会更新该指标。命中率表示缓存输入除以输入，不能识别命中了哪段内容，也不能证明是母会话的缓存。
- 未缓存输入为输入减去缓存输入。输入包含缓存，输出包含推理，二者均不重复相加。
- **消费**按每次模型请求的未缓存输入、缓存输入和输出分别计价，再汇总为本轮和会话的美元估算。会话消费只统计当前线程实际记录的请求，不重复计算父会话。计价所需的模型、速度或缓存数据无法识别时，对应金额显示「—」。未标明速度时按标准速度估算。
- 采用 [Codex 个人订阅用量费率](https://learn.chatgpt.com/docs/pricing) 和 [OpenAI 积分表](https://help.openai.com/en/articles/12642688-chatgpt-rate-card-for-plus-pro-and-business)（2026-12-21），按每积分 $0.04 的等值单价估算。GPT-6.2 Sol 标准档每百万未缓存输入、缓存输入、输出分别为 $2、$0.10、$10。**GPT-6.3 Astra 使用自定义估算**，按 Sol 的 1.8 倍计算，分别为 $3.60、$0.18、$18，和官方费率不同。可在 [usage.cjs](src/usage.cjs) 中调整后重新构建。按个人套餐内的速度倍率计费，不另加缓存写入费用。订阅不一定实际扣款，金额也不反映积分购买折扣或历史价格变化。
- 悬停期间每 850 毫秒检查一次本地文件，只有记录落盘后数字才会变。旧日志可能缺少本轮统计。不同文件之间只在会话 ID、累计输入、缓存和输出能对齐时合并。无法核对完整记录时，累计消费显示「—」。Context Lens 加载后会隐藏小圆环的原生提示，读取数据时也不会显示。已有原生圆环但未识别到会话，或缺少可用日志时，面板会提示原因，并尽可能显示客户端提供的上下文占用。备用入口需要能识别会话 ID 和可见的输入框控件。支持本地 Codex 聊天，云端任务与普通 ChatGPT 聊天可能没有这些记录。

## 历史模型估价

订阅表中未列出的老型号采用 OpenAI 模型页公开的标准美元价格。以下均按每百万 Token 计算，不另收缓存写入费用。这是统一单价下的历史用量估算，未还原当年的优惠、长上下文 API 费率或第三方实际扣款。

| 型号 | 未缓存输入 | 缓存输入 | 输出 |
| --- | ---: | ---: | ---: |
| [GPT-5-Codex](https://developers.openai.com/api/docs/models/gpt-5-codex)、GPT-5、GPT-5.1 及其 Codex 和 Codex Max 版本 | $1.25 | $0.125 | $10 |
| [GPT-5.1-Codex-Mini](https://developers.openai.com/api/docs/models/gpt-5.1-codex-mini)、GPT-5 Mini | $0.25 | $0.025 | $2 |
| [GPT-5 Nano](https://developers.openai.com/api/docs/models/gpt-5-nano) | $0.05 | $0.005 | $0.40 |
| GPT-5.2、[GPT-5.2-Codex](https://developers.openai.com/api/docs/models/gpt-5.2-codex)、GPT-5.3-Codex | $1.75 | $0.175 | $14 |
| [GPT-5.4](https://developers.openai.com/api/docs/models/gpt-5.4) | $2.50 | $0.25 | $15 |
| [GPT-5.4 Mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) | $0.75 | $0.075 | $4.50 |
| [GPT-5.4 Nano](https://developers.openai.com/api/docs/models/gpt-5.4-nano) | $0.20 | $0.02 | $1.25 |
| [GPT-5.5](https://developers.openai.com/api/docs/models/gpt-5.5) | $5 | $0.50 | $30 |

优先取请求记录里的模型，其次取对应轮次的模型和会话设置。支持日期版本和推理强度后缀，例如 gpt-6.1-sol-high 按 GPT-6.1 Sol 估算。旧版只有累计快照的日志按相邻快照差值计价，重复快照不计费。无法确定单次请求时仍可显示可核对的轮次消费。价格表保存在本地，遇到全新的型号需要补充已核实的单价。

## 工作方式和限制

启动器通过 ChatGPT 自带的 Node 运行辅助进程，利用 Electron 的私有调试管道在本地界面临时加载悬浮窗代码。此管道具有操作页面的能力，请只运行可信代码。启动器不监听调试端口、不发起网络请求、不修改应用包、配置和登录信息，不设置开机自启。辅助进程随本次 ChatGPT 运行，退出后结束。请正常退出 ChatGPT，单独强制结束辅助进程可能导致主应用一同退出。只在悬停时通过本地状态数据库只读定位对应的日志，筛取用量及模型速度设置。支持 .jsonl、压缩的 .jsonl.zst 和带第二个 ID 的日志名。压缩日志在内存中流式解压，普通日志增量读取。只在内存中保留近期用量摘要，不写回原日志。不会另存对话。

桌面端更新可能改变界面结构或日志格式。出现兼容性问题时可先直接启动原版 ChatGPT。反馈问题时请注明系统、芯片及客户端版本，避免提交含聊天正文、账户信息或密钥的日志。

## 源码与验证

使用 macOS 命令行开发工具在仓库根目录构建，不需要安装 npm 依赖。

```sh
zsh build.sh
codesign --verify --strict "Context Lens.app"
```

启动逻辑见 [main.m](src/main.m)，调试管道见 [bridge.cjs](src/bridge.cjs)，界面见 [panel.js](src/panel.js)，日志解析和估价见 [usage.cjs](src/usage.cjs)。

使用客户端内置 Node 运行本地测试。多帧 Zstandard 测试在 Node 24.24.0 上通过，部分早期版本可能只读取第一帧。

```sh
NODE="/Applications/ChatGPT.app/Contents/Resources/node"
for test in logs history pricing legacy-pricing; do
  "$NODE" "test/$test.cjs" || exit 1
done
```

可选的界面测试需要安装 Microsoft Edge。运行 `"$NODE" test/hover.cjs` 会使用临时浏览器配置和模拟用量，验证悬停、切换会话、备用圆环及停止轮询，并更新 `preview.png`。
