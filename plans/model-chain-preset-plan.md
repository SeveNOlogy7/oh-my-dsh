# 开发计划：模型链预设（model chain presets）

状态：hyperplan 评审后修订稿 v2（未执行）
日期：2026-12-18
需求（用户澄清后）：preset = 一整套可复用的模型链配置包（可含 agents/categories 覆盖）；在 OMD 配置页（/omd-config）支持切换/保存/复制/删除；会话中途切换**下一步生效**（现有会话不重启）；并允许 AI 在会话中主动切换 preset。

## 设计核心（回应评审 blocker）

**激活指针 + 叠加，而非「整体替换三顶层键」。**
原草案「切换 = unset+patch agents/categories/models 三键」被 Oracle/Metis 判为语义缺陷：config 是 用户层→祖先层→工作区层 的 `mergeDeep` 深合并（src/core/config.js:62-108），而 config-store 的 unset 只删工作区层键（src/config-page/config-store.js:16-19,328-342）——继承层的旧 agents 键会在切换后"复活"，预设 ≠ 整套链。

改为：
- 顶层新键 `modelPresets`：`{ <name>: { description?, agents?, categories?, models? } }`。
- 顶层新键 `activeModelPreset`：`string|null`。
- **切换 = 只写指针**：`write(patch {"activeModelPreset":"name"})` 或 `unset [["activeModelPreset"]]`（切回默认）。单键写入，天然避开 config-store 大对象 splice 失败→rewrite 丢注释的降级路径（config-store.js:346-367）。
- **生效 = 加载时叠加**：`loadConfig` 在层级深合并完成后，若 `activeModelPreset` 命中，用 `mergeDeep(loaded, presetDoc)` 最后叠加——预设覆盖所有层，语义精确；继承层的 `models.catalog` 别名仍可用（config.js:306-322 依赖 catalog 存在）。
- 命名避开 DSH agent preset（src/state/active-preset.js 已占用 preset 语义，Metis N1）。

**运行时失效：原地刷新同一 state 对象，不做 states.delete。**
- hooks 闭包持有 `state` 引用（src/hooks/index.js:208/227），`states.delete` 重建 state 会让旧闭包读旧值——必须原地替换字段：`state.config = 新load结果`，`state.modelChain = null`（hooks/index.js:277/404 缓存，不清则 fallback 仍走旧链，Metis B1），重算 persona/settings（仿 refreshRole，src/runtime/runtime.js:178-195，但读新 config）。
- **时序写死：先写文件成功 → 再刷内存**（校验失败不落盘，config-store.js:355-357，天然一致，无需回滚；Oracle S4）。
- 审计：切换成功后 runtime.log 追加 `model_preset_switched` 事件（runtime.js:285-300 appendJsonl 先例）。

**会话内 AI 主动切换：新增工具 `omd_model_preset`（不用命令）。**
- 命令面 `/omd-config set` 只写文件不失效缓存（AI 切了也不生效）；工具 handler 可做「写指针 + 原地刷新 + 记事件」。
- 模板：`src/tools/misc.js:51-79` 的 `omd_mode`（action enum），action：`list | switch | status`。保存/复制/删除留给 UI（用户原话只在设置界面要求）。注册走 src/tools/index.js:12，文案走 src/i18n（locale/en.json、zh.json，tests/i18n.test.mjs 兜底）。

## 任务分解

### T1 数据面（Host，改动最小的根）
- `src/core/defaults.js`：`DEFAULT_CONFIG` 加 `modelPresets: {}`、`activeModelPreset: null`（TOP_LEVEL_KEYS 自动派生，config-store.js:77 与 core/config.js:127 的未知键拒绝随之放行——Momus blocker 1）。
- `src/core/config.js`：`normalizeConfig` 归一化两键（activeModelPreset 收敛 string|null，未知 preset 名 → 诊断 warning 而非抛错，加载侧叠加时容错）；`loadConfig` 末尾叠加 preset 文档（上文设计）。
- `schema/omd-config.schema.json`：先把 agents(19)/categories(59)/models(97) 三块内联子模式提取为 `$defs`（全文现无 $defs），`modelPresets` 的 patternProperties 用 `$ref` 复用，避免双写漂移（Momus S3）。
- 同步两处键锁测试：`tests/core.test.mjs:155`、`tests/contract.test.mjs:76`（漏一处即红，Simplicity）。

### T2 工具 omd_model_preset
- `src/tools/misc.js` 新增（仿 omd_mode）：list（列预设+当前指针）、switch（写指针 + 原地刷新 + 记日志事件）、status。
- 刷新实现放 `src/runtime/runtime.js` 新方法 `reloadModelPreset(agent)`（原地替换 state.config / 清 state.modelChain / 重算 persona；不碰 delegation 并发上限，preset 文档不含 delegation 键）。

### T3 配置页 UI（ui/client.js，无构建步骤）
- `OmdConfigSection`（注册 ui/client.js:3438-3450）链路看板（3158-3210）上方加「预设」区块：列表（名称+说明+当前生效标记）+ 按钮 切换 / 保存为预设 / 复制(另存为) / 删除。
- 复制与保存共用一条 write patch 路径（`presets.<dst>` ← 快照；Simplicity 2）；删除 = `unset [["modelPresets", name]]`，若删的是 activeModelPreset 指向项 → 同请求一并 unset 指针并提示（Metis S4）。
- 保存快照固定含三键：`agents/categories/models`，缺省键保存时补当前生效值，避免切换清空 catalog（Simplicity note 1）。
- 交互走既有 `requestFor/stagedSave` diff 协议（ui/client.js:1234,1240-1282），扩展 boardHandlers（3000-3010），卡片仿 chainModelCardNode（2410-2474，usedBy/来源禁用规则可仿）。切换成功后刷新 envelope（读回含 layers/diagnostics）。
- 文案：client.js 内 DICTIONARY(en/zh) + locale/en.json、locale/zh.json。

### T4 测试（先于实现补护栏，Testability blocker）
1. **保注释 roundtrip**（实现前先写）：写 modelPresets/指针 → 断言 JSONC 注释存活（仿 tests/config-page-roundtrip.test.mjs:67,98）。明确：单键指针写入不应触发 rewrite 降级；若触发则视为实现缺陷。
2. schema/normalize：合法/非法 preset 用例（仿 tests/config-page.test.mjs:19,51）+ normalizeConfig 往返断言（core.test.mjs）。
3. 叠加语义：用户层 agents + workspace 指针 preset → loadConfig 断言 preset 覆盖、未覆盖键继承（model-chain.test.mjs 模式，chainFor/routeFor 已导出可单测，config.js:415,499）。
4. 端到端「下一步生效」：写 configA → request → 工具 switch → 再 request → 断言 `state.modelSelections.at(-1)` 等于 preset 的 chainFor 结果且前一次 selection 未被改写（fake-context.mjs:225-231 已 mock agent.model.select；hooks/index.js:224 注释确认 per-step 语义）；同测断言 state.modelChain 被清。
5. UI harness：四按钮存在 + 发出的 `set {patch,unset}` 载荷正确（config-page-ui.test.mjs / client-harness.mjs:228-250 模式），含删 active preset 的双 unset 载荷。

## 验收标准
1. `node --test "tests/**/*.test.mjs"` 全绿（含 T4 新增五组）。
2. 手工 QA（3 步）：① /omd-config 保存预设 → config.jsonc 出现键且注释未丢；② 会话进行中工具切换 → omd-logs jsonl 出现 model_preset_switched，下一条消息走新链，会话不中断；③ 删除使用中的预设 → 明确提示/指针一并清除，不静默 500。
3. 真实 Host 的下一 step 采用新 selection 无法自动覆盖——以日志事件 + 手工 QA 替代（Testability note）。

## 明确不做
- 不碰 DSH agent preset 体系（dsh-agent-preset-registry 等，属宿主）。
- 不做通用 config 失效/热重载机制（只做 preset 指针刷新）。
- 不做智能部分替换/共享 catalog 合并（整快照语义，Simplicity 3）。
- 不引入浏览器级 UI 测试基建。

## 遗留决策（默认值已选，可被用户推翻）
- 并行其他会话：切换只影响当前会话 + 之后新建的会话/子代理（文件已变，#loadState 读新值，runtime.js:101）；已存在的并行会话保持旧链直到自身切换或重启（Metis S2 默认取「跟随文件、但已缓存会话不自动失效」——最小实现）。
- 无冲突祖先层要求：指针叠加设计使「继承层与预设冲突」不再需要特判（预设最后叠加恒胜）。
