# Endfield Data Pipeline (`efdp`)

《明日方舟：终末地》CN 服游戏数据的全自动解包、校验与打包流水线，对标 [arknights-data-pipeline](https://github.com/3aKHP/arknights-data-pipeline)（`akdp`）。本仓库**自身即分发点**，产出的 `data-*` Release（逐表数据）与 `reading-*` Release（文本快照）直接面向 [Endfield-MCP](https://github.com/3aKHP/Endfield-MCP) 及社区工具消费。

## 设计原则

1. **按需直连官方 CDN**：通过官方 Launcher API 获取 `index_main.json` 与 Table VFS 索引（`.blc`），利用 HTTP `206 Partial Content` Range 请求仅拉取目标 `.bytes` 逻辑文件区间（单次更新仅数十 MiB，无需下载完整客户端）。
2. **累积数据树**：每次发布 = 上一版基线 Release ⊕ 本次新解包结果的字典级合并，历史干员/物品/本地化条目只增不减。
3. **Fail-Closed 校验门**：每个解包文件均校验 MD5；打包前执行契约文件、UTF-8/JSON、记录数下限、基线非回归与跨表 i18n 探针检查，任一步失败即中止发布。
4. **内容漂移检测**：同 `res_version` 下若上游 Table 组 VFS 索引指纹（`efdp-vfs-index-fingerprint/v1`）发生变化，自动流水线停止并报告 `content_drift`（`--force` 不可绕过）。
5. **零密钥入库**：VFS 解密密钥绝不写入公开源码，运行期通过环境变量 `EFDP_VFS_KEY`（GitHub Repository Secret）注入。

## 流水线阶段

```text
check     官方 HG CN Launcher API 版本与 Table 组索引指纹检测，未变则短路
fetch     下载并解密 Table .blc → HTTP Range 按需拉取目标文件 → ChaCha20 解密 + MD5 校验 → SparkBuffer 转 JSON
merge     基线 Release ⊕ 新解包树 → 候选树（历史键保留，新键覆盖/新增）
story     按需构建 CN 剧情对话场景树（`endfield-story-CN`）
validate  契约文件、记录数下限、累积非回归、代表性干员与跨表 i18n 探针
package   产出 `endfield-tables.zip`、`endfield-worldview.zip`、`endfield-story-CN.zip` 与 `manifest.json`（含 SHA-256、指标与指纹）
publish   创建 draft Release → 上传资产 → 取消 draft 并标记 Latest（默认 dry-run）
```

## 文本快照（`reading-*` Release）

除逐表的 `data-*` 数据包，本仓库还发布供检索与连续阅读使用的文本快照。两者相互独立：各自的标签、并发锁和资产选择，任何一条渠道都可以单独暂停或调整。

快照是一份只读 SQLite，把十四种语言的本地化正文、每条正文的来源、任务与通讯的对话图、关卡证据和干员与世界观资料封装在一起。MCP 服务校验后整体切换，运行时不需要游戏客户端或提取凭据。格式、身份推导、发现规则、信任边界和安装校验以 [`docs/reading-contract.md`](docs/reading-contract.md) 为准。

- **库格式**：清单 `schema` 为 `efdp-reading/v1`，另记提取规则修订 `rules` 和库内 `user_version`。消费端只按受支持的格式和规则判断能否读库，不比较两端的软件版本。
- **身份**：`snapshot` 只由选中的逻辑资源和提取规则决定。资源重新分块、无关图片更新都不会改变它，也不会触发重新发布。
- **发现**：标签为 `reading-<资源版本>-r<N>`，每版从 `r1` 起。消费端按资源版本序和数值修订选取，不依赖 Latest，也不依赖发布时间；快照 Release 不标记为 Latest。
- **修订**：同一资源版本下，选中输入与规则均未变化时短路；输入或规则发生变化时自动发布停止并输出差异（exit 2），须确认后以显式更高的修订发布。已有标签不会被覆盖，首次发布须显式登记并通过消费端验收。
- **范围**：快照只反映构建当次读取的输入，不与历史发布累积合并。

```bash
# 只比对上游目录与已发布的最新快照：0 无变化，10 有更新，2 同版本漂移，1 出错
bun run efdp reading check

# 核对后从 CDN 构建候选包；不会发布
bun run efdp reading run --out work/reading

# 从本机安装版构建，用于诊断；这种包不能发布
bun run efdp reading build --mode installed --out work/installed

# 比较两个快照包的内容
bun run efdp reading diff --candidate work/reading --baseline reading-<资源版本>-r1

# 预览发布（只读校验；需传入消费端验收报告，已有基线时还需传 --diff；可按需附 --approval）
bun run efdp reading publish --dir work/reading --acceptance work/acceptance.json --diff work/reading.diff.json

# 正式执行发布（显式加 --execute）
bun run efdp reading publish --dir work/reading --acceptance work/acceptance.json --diff work/reading.diff.json --execute
```

发布分三步：先建立草稿并上传三件资产，再以预发布状态匿名下载并复验，最后转为正式 Release。发现只考虑已发布且非预发布的 Release，因此遵循发现规则的消费端不会选中校验失败的包。

构建只接受精确的 `206` 响应，对超时、`429` 和 `5xx` 做有界退避，并限制并发、请求数、下载量和暂存空间。除 VFS 密钥外，读取对话资产容器还需要一组容器参数，通过环境变量 `EF_BUNDLE_FILE` 指向的文件提供。

## 本地使用

需要 [Bun](https://bun.sh/) `1.3.14+`：

```bash
bun install
bun test
bun run typecheck

# 仅检查上游版本（无需密钥）
bun run efdp --workdir work --no-baseline check

# 跑完整链路（dry-run，不发远端 Release）
EFDP_VFS_KEY="<64-char-hex>" bun run efdp --workdir work --no-baseline run
```

## 自动化（GitHub Actions）

- `.github/workflows/ci.yml`：每次 push / PR 自动执行 `typecheck` 与 `bun test`。
- `.github/workflows/reading-pipeline.yml`：文本快照主通道（对标 `akdp` 无人值守模式）。每 6 小时定时巡检（`47 */6 * * *`）：上游未变时短路；检测到新 `res_version` 且消费端验收（`accept:reading --strict-baseline`）与生产端差异门禁均零回归通过时，**自动发布**新的 `reading-<res>-r1` Release。若触发同版本漂移（`build` 退出码 2）、内容减少/回归（`gate` 失败）或首次冷启动无基线，则自动停止并保留报告，待维护者核查后通过 `workflow_dispatch`（`dry_run=false`，按需传入 `revision`、`approval_file` 或 `register_baseline`）手动放行。消费端门禁提交默认取工作流内 `READING_MCP_REF`，亦可在 GitHub Repository Variables 中设置 `READING_MCP_REF`（完整 40 位提交 SHA；信任边界同 `akdp` 的 `PRTS_DATA_COMPILER_REF`，仓库变量修改权等同于维护者批准）直接切换而无需修改工作流文件；`mcp_ref` 输入参数仅限 `dry_run=true` 试验。使用 `approval_file` 放行前，须确保生效的 `READING_MCP_REF` 已指向输出 `strictBaseline`、`baselineDatabaseSha256`、`approvalSha256` 的新版 `EndField-MCP` 提交（`v0.5.2` 之后的合入提交）。已有已发布基线时，`gate` 动态下载上一代 Release 生成当轮基线（支持 `r1 → r2 → r3` 连续演进）。需配置 Repository Secret：`EFDP_VFS_KEY` 和 `EFDP_BUNDLE`（容器参数文件的内容）。
- `.github/workflows/artwork-pipeline.yml`：图片资产主通道（`artwork-*` Release，契约见 [`docs/artwork-contract.md`](docs/artwork-contract.md)）。由 `Reading Pipeline` 成功完成后经 `workflow_run` 自动联动触发，并配每 6 小时错峰定时兜底（`17 */6 * * *`）与 `workflow_dispatch` 手动入口。基于 CDN HTTP `206` Range 按需拉取与未变 `.ab` 增量跳过解码复用，无图变更的新资源版本可自动产出 0 新分片元数据 Release 以保持消费端 `pairingStatus=verified`；遇到新未白名单角色（`unknownEligibility > 0`）、同版本漂移或未批准删图回归时以退出码 2 中止并保留报告待维护者审查。消费端门禁提交默认取 `ARTWORK_MCP_REF`（支持通过 Repository Variable `ARTWORK_MCP_REF` 覆盖，与 `READING_MCP_REF` 同等信任边界）。
- `.github/workflows/artwork-publish.yml`：保留用于离线手工构建产物的受控三阶段发布（`workflow_dispatch`）。
- `.github/workflows/data-pipeline.yml`：历史逐表 JSON 通道（`data-*` Release）。`EndField-MCP 0.5+` 已切换至 `reading-*` 文本快照，因此本工作流已停用定时巡检，仅保留手动 `workflow_dispatch` 按需触发。本仓库的 GitHub Releases 专用于数据分发，不再另行发布代码版本 `v*` Release。

## 致谢

- [mary-ext/endfield-kitchensink](https://github.com/mary-ext/endfield-kitchensink)（0BSD）— VFS 目录与 SparkBuffer 格式解析参考
- [daydreamer-json/ak-endfield-api-archive](https://github.com/daydreamer-json/ak-endfield-api-archive) — 官方 Launcher API 与资源清单接口参考
- [An1X3R/Endfield-map-extractor](https://github.com/An1X3R/Endfield-map-extractor)（MIT）— 关卡字符串池格式参考
- [Escartem/AnimeStudio](https://github.com/Escartem/AnimeStudio)（MIT）— 资源容器布局参考

## 许可与版权声明

- **代码**：MIT License（见 [LICENSE](LICENSE)）。
- **数据**：本仓库 Release 分发的游戏数据（含文本快照）版权归上海鹰角网络科技有限公司（Hypergryph）及/或其关联方所有，未获得开源授权，仅供非商业同人创作与学习交流。详见 [NOTICE](NOTICE)。
