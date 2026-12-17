# Endfield Data Pipeline (`efdp`)

《明日方舟：终末地》CN 服游戏数据的全自动解包、校验与打包流水线，对标 [arknights-data-pipeline](https://github.com/3aKHP/arknights-data-pipeline)（`akdp`）。本仓库**自身即分发点**，产出的 `data-*` Release 直接面向 [Endfield-MCP](https://github.com/3aKHP/Endfield-MCP) 及社区工具消费。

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
validate  契约文件、记录数下限、累积非回归、代表性干员与跨表 i18n 探针
package   产出 endfield-tables.zip + manifest.json（含 SHA-256、指标与指纹）
publish   创建 draft Release → 上传资产 → 取消 draft 并标记 Latest（默认 dry-run）
```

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
- `.github/workflows/data-pipeline.yml`：每 2 小时自动巡检，有新 `res_version` 时自动解包、校验并发布 Release。需配置 Repository Secret：`EFDP_VFS_KEY`。

## 致谢

- [mary-ext/endfield-kitchensink](https://github.com/mary-ext/endfield-kitchensink)（0BSD）— VFS 目录与 SparkBuffer 格式解析参考
- [daydreamer-json/ak-endfield-api-archive](https://github.com/daydreamer-json/ak-endfield-api-archive) — 官方 Launcher API 与资源清单接口参考

## 许可与版权声明

- **代码**：MIT License（见 [LICENSE](LICENSE)）。
- **数据**：本仓库 Release 分发的游戏数据版权归上海鹰角网络科技有限公司（Hypergryph）及/或其关联方所有，未获得开源授权，仅供非商业同人创作与学习交流。详见 [NOTICE](NOTICE)。
