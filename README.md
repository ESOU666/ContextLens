# Context Lens

在 Mac 上使用 ChatGPT 桌面版的 Codex 时，把鼠标停在上下文圆环上，即可查看最近请求、本轮和整个会话的 Token 用量、缓存命中率和美元费用估算。特别适合检查分支聊天的首次请求是否命中了缓存。

**[下载 Mac 版 · Apple Silicon](https://github.com/ESOU666/ContextLens/releases/latest)** · [从源码构建](#源码与验证) · [计费说明](#怎么看)

<p align="center">
  <img src="./preview.png" width="460" alt="Context Lens 的中文用量面板，包含缓存命中、未缓存输入、输出和消费三列对比">
</p>

预览图使用模拟数据。Context Lens 是非官方本地启动器，界面为简体中文。v1.7.1 按 ChatGPT Desktop 26.1218.51550 的本地日志格式和界面结构适配。

## 安装与使用

1. 使用 Apple Silicon Mac 和 macOS 14.4 或更高版本。确认官方应用位于 `/Applications/ChatGPT.app`，且含内置 Node 运行时。
2. 下载 [ContextLens-v1.7.1-macOS-arm64.zip](https://github.com/ESOU666/ContextLens/releases/download/v1.7.1/ContextLens-v1.7.1-macOS-arm64.zip) 并解压，将 **Context Lens.app** 拖入「应用程序」。发行包仅在本地签名，未经过 Apple 公证，macOS 可能阻止打开。也可以在审阅源码后自行构建。
3. 等进行中的任务结束，按 **⌘Q** 完全退出 ChatGPT，再双击 **Context Lens**。默认从这个入口启动，需要自动接管时可按下节说明开启。
4. 打开本地 Codex 聊天，悬停在输入框下方的小圆环上。原生圆环缺失时，启动器会尝试在模型按钮旁补一个虚线圆环。

## 自动接管启动（可选）

先将 Context Lens 安装到「应用程序」。在终端进入解压后包含 `auto-start.sh` 的文件夹或源码目录，按需运行下面的命令。建议保留脚本，方便日后关闭自动接管。

```sh
./auto-start.sh on       # 开启并在此后登录时启动助手
./auto-start.sh status   # 查看状态
./auto-start.sh off      # 停止并移除登录助手
```

助手使用当前用户的 LaunchAgent，文件位于 `~/Library/LaunchAgents/app.contextlens.launcher.watch.plist`。登录只启动助手，不会自行打开 ChatGPT。助手通过 macOS 工作区监听应用启动，仅读取目标进程的标识、启动时间和父进程路径。它不会改写 ChatGPT、安装更新器或覆盖系统快捷方式。

调试管道必须在应用创建时建立。启动原版或更新器重启原版时，助手会请求新开的 ChatGPT 正常退出一次，再从 Context Lens 启动。可能短暂出现两次窗口，原始启动链接、打开的文件或参数不会自动转发。直接从 Context Lens 启动可省去这次重开。正常退出不会触发重新启动。

助手跳过启用前已运行的应用和由 Node 启动的进程。检测到新启动时，它会在进程启动后的 15 秒内等待组件就绪、新旧实例交接和应用完成启动。重试间隔从 0.2 秒逐步延长到 1 秒，空闲时不轮询。每个进程只请求一次正常退出，30 秒内最多接管两次。发出退出请求后最多再等 15 秒完成交接，若系统报启动失败，最多尝试打开 Context Lens 三次。退出被拒绝或超时会停止本次接管，不会强制结束进程。

助手在 macOS 统一日志中记录接管状态、进程编号和启动错误码，方便排查跳过原因。可运行 `/usr/bin/log show --last 1h --style compact --predicate 'process == "ContextLensWatcher" AND eventMessage BEGINSWITH "Context Lens:"'` 查看。遇到提示请先检查是否有未保存工作。使用登录恢复、链接或其他启动器时，如有冲突可关闭接管。更新助手本身后重新执行 `./auto-start.sh on` 可立即重新加载。

恢复原生界面或卸载前，若曾开启自动接管，请先执行 `./auto-start.sh off`。按 ⌘Q 退出后直接打开 ChatGPT 即可恢复原版，卸载时再删除 Context Lens.app。

## 怎么看

- **上下文**优先使用客户端提供的占用数据。备用圆环首次悬停时读取日志，显示「最近记录」表示使用最后一次请求的 Token 总数和该记录对应的窗口上限，压缩或切换模型后可能与当前上下文不同。**最近请求**是当前主会话最后一条已记录的模型请求。一次用户发言可能触发多次请求，合在一起是**本轮**。**会话累计**使用日志报告的累计值，分支可能含继承用量，不能把它当作新分支独自产生的消耗。
- **子代理（1.7 起）** 本轮和会话累计包含各层子代理的 Token 与费用，按实际请求计价，响应 ID 去重。子代理自己的累计快照可能包含继承数据，因此只合并每次请求的新增用量。本轮请求数包含能关联到当前轮次的子代理请求。缺少轮次归属的子代理请求只计入会话累计。分支只继承能与原会话历史轮次和分支时间核对的子代理用量。子代理的上下文、首请求和最近请求不替换主会话的信息。
- **本轮首请求**统计的是当前轮的第一条记录。判断一次新分支是否复用缓存，请在新分支第一轮查看。后续提问会更新该指标。命中率表示缓存输入除以输入，不能识别命中了哪段内容，也不能证明是母会话的缓存。
- **近三小时总消费**按当前时间往前滚动 180 分钟，只通过本机 Codex 的 SQLite 索引查找近期更新的会话，再从索引指向的日志计算美元估价，包括归档会话、子代理和有用量记录的上下文压缩。按请求时间计入，按响应 ID 去重，沿用下方价格表。数据库不可用或缺少计价数据时显示「—」。未索引的旧分段、没有生成本地 Codex 会话的反代请求均不计入。该项不代表实际扣款。
- **剩余额度**取本机最近一次记录的 Codex 主额度，用 100% 减去已用百分比。它跟随账号的额度周期，和上面的三小时统计相互独立。缺少有效记录或已到重置时间时显示「—」，等 Codex 返回新数据后再更新。右侧时间是本会话已计入的最近一次请求的记录时间，包含子代理。
- 未缓存输入为输入减去缓存输入。输入包含缓存，输出包含推理，二者均不重复相加。
- **消费**按每次模型请求的未缓存输入、缓存输入和输出分别计价，再汇总为本轮和会话的美元估算。分支的「会话累计消费」包含累计 Token 中继承的原会话费用和分支自身费用。多级分支逐级核对分支点，不计入原会话分支后的新请求。不同分支共享部分历史，不能将这些累计金额相加。近三小时统计只按实际发生的请求计算一次。计价所需的模型、速度或缓存数据无法识别时，对应金额显示「—」。未标明速度时按标准速度估算。
- 采用 [Codex 个人订阅用量费率](https://learn.chatgpt.com/docs/pricing) 和 [OpenAI 积分表](https://help.openai.com/en/articles/12642688-chatgpt-rate-card-for-plus-pro-and-business)（2026-12-21），按每积分 $0.04 的等值单价估算。GPT-6.2 Sol 标准档每百万未缓存输入、缓存输入、输出分别为 $2、$0.10、$10。**GPT-6.3 Astra 使用自定义估算**，按 GPT-6.2 Sol 的 1.75 倍计算，分别为 $3.50、$0.175、$17.50。该倍率为自定义估值。升级后首次查看历史会话时，面板按新费率重算 Astra 请求，其他模型的单价不变。可在 [usage.cjs](src/usage.cjs) 中调整后重新构建。按个人套餐内的速度倍率计费，不另加缓存写入费用。订阅不一定实际扣款，金额也不反映积分购买折扣或历史价格变化。
- 鼠标悬停时立即读取，之后每 1 秒刷新一次，移开后停止轮询，只有记录落盘后数字才会变。旧日志可能缺少本轮统计。首次查看分支会按来源会话 ID、分支位置及累计输入、缓存和输出核对历史。已核实的继承金额缓存在内存中，后续刷新复用，重启或缓存淘汰后会重新核算。无法核对完整记录时，累计消费显示「—」。Context Lens 加载后会隐藏小圆环的原生提示，读取数据时也不会显示。已有原生圆环但未识别到会话，或缺少可用日志时，面板会提示原因，并尽可能显示客户端提供的上下文占用。备用入口需要能识别会话 ID 和可见的输入框控件。支持本地 Codex 聊天，云端任务与普通 ChatGPT 聊天可能没有这些记录。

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

启动器通过 ChatGPT 自带的 Node 运行辅助进程，利用 Electron 的私有调试管道在本地界面临时加载悬浮窗代码。此管道具有操作页面的能力，请只运行可信代码。启动器不监听调试端口、不发起网络请求、不修改官方应用包、配置和登录信息。默认不自启，登录助手需单独开启。辅助进程随本次 ChatGPT 运行，退出后结束。请正常退出 ChatGPT，单独强制结束辅助进程可能导致主应用一同退出。仅在悬停时只读查询本地状态数据库和会话日志，筛取用量、额度和计价需要的设置。近三小时统计按 threads.updated_at 查询活跃会话，不扫描历史目录。子代理通过 thread_spawn_edges 递归定位，与近三小时统计共用日志缓存。首次查看大型分支可能需几秒钟。若日志缺失、关联记录缺失或被清理，统计可能不完整。必要时通过同一索引回查最多 8 个较早会话中的额度记录。查看单个历史会话的累计消费时，仍可查找同一会话的旧日志分段。支持 .jsonl、压缩的 .jsonl.zst 和带第二个 ID 的日志名。压缩日志在内存中流式解压，普通日志增量读取。只在内存中保留近期用量摘要，不写回原日志。不会另存对话。

桌面端更新可能改变界面结构或日志格式。出现兼容性问题时可先直接启动原版 ChatGPT。反馈问题时请注明系统、芯片及客户端版本，避免提交含聊天正文、账户信息或密钥的日志。

## 源码与验证

使用 macOS 命令行开发工具和 ChatGPT 自带的 Node 在仓库根目录构建，不需要安装 npm 依赖。

```sh
zsh build.sh
codesign --verify --strict "Context Lens.app"
```

如果 `/Applications/Context Lens.app` 已安装，运行 `./build.sh` 会在构建和签名校验通过后自动同步。首次安装可用 `./build.sh --install`，只想在项目目录生成应用可用 `./build.sh --build-only`。

脚本先在临时目录中构建和检查应用，再整体替换旧版本。遇到同名的其他应用、签名无效的旧版本或符号链接时会停止。同步不会重启正在运行的 ChatGPT。完成当前任务后按 ⌘Q 退出，再从启动台打开 Context Lens 即可使用新版。

启动逻辑见 [main.m](src/main.m)，调试管道见 [bridge.cjs](src/bridge.cjs)，界面见 [panel.js](src/panel.js)，日志解析和估价见 [usage.cjs](src/usage.cjs)。

使用客户端内置 Node 运行本地测试。多帧 Zstandard 测试在 Node 24.24.0 上通过，部分早期版本可能只读取第一帧。

```sh
NODE="/Applications/ChatGPT.app/Contents/Resources/node"
for test in logs history pricing legacy-pricing recent forks agents; do
  "$NODE" "test/$test.cjs" || exit 1
done
```

运行 `python3 test/watch.py` 可用临时无窗口应用测试自动接管和正常退出。此测试不会启动或关闭正式 ChatGPT。

可选的界面测试需要安装 Microsoft Edge。运行 `"$NODE" test/hover.cjs` 会使用临时浏览器配置和模拟用量，验证悬停、切换会话、备用圆环及停止轮询，并更新 `preview.png`。
