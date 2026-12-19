# 文本快照契约 `efdp-reading/v1`

本文是数据管线（efdp）与消费端（Endfield-MCP 及其他社区工具）之间关于文本快照的唯一事实源。双方以同一份合成夹具和各自的契约测试固定结果；修改任一约定时，须同步修改双方测试与安装说明。

## 1. 四个编号

文本快照涉及四个彼此独立的编号，不能互相替代。

| 编号 | 取值 | 含义 |
| --- | --- | --- |
| 代码版本 | `package.json` 的 `version` | 生成本库的程序版本，仅作记录 |
| 游戏资源版本 | `versions.res` | 上游资源版本，例如 `initial_12641590-7_main_12641590-7` |
| 数据发布修订 | 标签中的 `r<N>` | 同一资源版本下的第 N 次发布，从 `r1` 起 |
| 库格式 | `schema`、`rules`、`user_version` | 快照的结构与提取规则 |

消费端只按支持的 `schema`、`rules` 和自身能力判断能否读库，不比较两端软件版本是否相等。

## 2. 发布物

发布渠道是仓库 `3aKHP/endfield-data-pipeline` 的 GitHub Release，标签形如 `reading-<资源版本>-r<N>`。

- 资源版本中的非 `[A-Za-z0-9._-]` 字符替换为 `_`。
- 标签、`versions.res` 与 `revision` 必须满足 `tag === "reading-" + sanitize(versions.res) + "-r" + revision`。
- 每个 Release 固定包含三件资产，名称不变：

| 资产 | 内容 |
| --- | --- |
| `endfield.sqlite.manifest.json` | 清单 |
| `endfield.sqlite.coverage.json` | 覆盖统计 |
| `endfield.sqlite.gz` | gzip 压缩的只读 SQLite 库 |

快照 Release 不标记为 Latest，避免影响 `data-*` 系列。

## 3. 清单

```json
{
  "schema": "efdp-reading/v1",
  "rules": 2,
  "region": "CN",
  "versions": {
    "launcher": "1.7.2",
    "game": "1.7",
    "res": "initial_12641590-7_main_12641590-7",
    "main": "12641590-7",
    "initial": "12641590-7"
  },
  "inputs": {
    "selected": "<64 位小写十六进制>",
    "indexes": { "<VFS 组>": "<该组目录文件的 SHA-256>" }
  },
  "revision": 1,
  "snapshot": "<64 位小写十六进制>",
  "producer": { "name": "endfield-data-pipeline", "version": "0.5.0", "commit": null },
  "database": { "bytes": 0, "sha256": "<64 位小写十六进制>" },
  "gzip": { "bytes": 0, "sha256": "<64 位小写十六进制>" },
  "coverage": { "bytes": 0, "sha256": "<64 位小写十六进制>" }
}
```

| 字段 | 约定 |
| --- | --- |
| `schema` | 固定为 `efdp-reading/v1` |
| `rules` | 正整数。任何改变库内容或结构的提取规则变化都必须递增 |
| `region` | 固定为 `CN` |
| `versions.launcher` / `game` | 启动器接口返回的 `version` 与 `gameVersion` |
| `versions.res` | 启动器接口返回的 `res_version` |
| `versions.main` / `initial` | `main` 与 `initial` 资源条目各自的 `version` |
| `inputs.selected` | 选中输入指纹，见第 4 节 |
| `inputs.indexes` | 六个 VFS 组目录文件的完整摘要，仅用于诊断 |
| `revision` | 正整数，与标签一致 |
| `snapshot` | 代际标识，见第 4 节 |
| `producer` | 生成程序的名称、版本与提交。提交未知时为 `null` |
| `database` / `gzip` / `coverage` | 解压后库、压缩包与覆盖统计各自的字节数和 SHA-256 |

构建时间、流水线运行标识等不可复现的信息不进入库，也不进入 `snapshot` 的计算。

## 4. 身份

### 选中输入指纹

构建只读取选中的逻辑资源。每读取一个逻辑资源，记录其所在 VFS 组、逻辑路径、目录中登记的数据 MD5（大写）和长度。把每条记录写成一行：

```text
<VFS 组> <逻辑路径> <数据MD5> <长度>
```

所有行按字符串码元顺序排序，以换行连接并保留末尾换行，取 UTF-8 的 SHA-256，即 `inputs.selected`。重复读取同一资源只计一次。资源重新分块但内容不变时，指纹不变。

### 代际标识

```text
snapshot = SHA256( UTF-8( JSON.stringify(["efdp-reading/v1", rules, region, inputs.selected]) ) )
```

`snapshot` 只由规则与选中输入决定。同一份输入和规则必然得到同一代际；时间、运行标识和发布修订都不参与。

### 游标

阅读游标由消费端生成，至少绑定 `snapshot`、消费端阅读规则版本、阅读目标、语言、已选路径和分页位置。代际不同时消费端必须拒绝续读，并给出重新开始的参数。

## 5. 库结构

库是只读 SQLite 文件，`PRAGMA user_version` 为 `1`，包含下列表和索引。

```sql
CREATE TABLE snapshot(id TEXT);
CREATE TABLE words(lang TEXT,k TEXT,body TEXT,PRIMARY KEY(lang,k)) WITHOUT ROWID;
CREATE TABLE origin(k TEXT,kind TEXT,src TEXT,scene TEXT,actor TEXT,seq INTEGER);
CREATE TABLE missions(id TEXT PRIMARY KEY,data TEXT);
CREATE TABLE links(m TEXT,q TEXT,scene TEXT,role TEXT,path TEXT);
CREATE TABLE sns(id TEXT PRIMARY KEY,data TEXT);
CREATE TABLE graph(id TEXT PRIMARY KEY,path TEXT,file TEXT,data TEXT);
CREATE TABLE script(id TEXT,file TEXT,pos INTEGER,poolIndex INTEGER);
CREATE TABLE tracks(id TEXT PRIMARY KEY,data TEXT);
CREATE TABLE resources(path TEXT PRIMARY KEY,data TEXT);
CREATE TABLE provenance(selected TEXT,rules INTEGER,region TEXT,indexes TEXT);
CREATE INDEX bykey ON origin(k);
CREATE INDEX byscene ON origin(scene);
CREATE INDEX bymission ON links(m,q);
CREATE INDEX reverseLinks ON links(scene);
CREATE INDEX scene ON script(id);
```

| 表 | 内容 |
| --- | --- |
| `snapshot` | 恰好一行，`id` 等于清单的 `snapshot` |
| `words` | 各语言的本地化正文。`(lang, k)` 为主键 |
| `origin` | 来源记录。`k` 是本地化键，`src` 是表名与记录位置，`scene` 是可打开的资料标识 |
| `missions` / `links` | 任务定义，以及任务步骤和动作对场景的引用 |
| `sns` | 通讯对话图 |
| `graph` / `script` / `tracks` | 普通对话图、脚本位置和演出时码轨 |
| `resources` | 干员表、世界观资料和关卡证据等 JSON 资源。`path` 为主键 |
| `provenance` | 恰好一行，记录 `selected`、`rules`、`region`，以及与清单 `inputs.indexes` 相同的 JSON |

`resources` 中的 JSON 由管线在构建时生成，超出安全整数范围的整数已保存为十进制字符串。

库只反映构建当次读取的输入。历史版本对照不写入现行库。

## 6. 覆盖统计

下例仅展示字段形状；其中为 0 的数值是占位，不是可发布的实例（第 9 节要求任何计数不得为 0）。

```json
{
  "schema": "efdp-reading/v1",
  "snapshot": "<与清单相同>",
  "rules": 2,
  "region": "CN",
  "selected": "<与清单相同>",
  "counts": {
    "missions": 0, "graph": 0, "tracks": 0, "sns": 0,
    "origin": 0, "resources": 0, "words": 0
  },
  "locales": [{ "lang": "CN", "n": 0 }],
  "levels": {}
}
```

`counts` 中每一项等于库内对应表的行数，`locales` 等于 `words` 按语言的计数。清单、覆盖统计和库内记录三者必须一致。

## 7. 发现与选择

消费端在指定的发布仓中发现 `reading-` 系列的 Release，规则如下。

1. 只考虑非草稿、非预发布的 Release。
2. 逐页列出全部 Release，不依赖接口返回顺序，也不使用 Latest 标记。
3. 标签必须能解析，且与清单的 `versions.res`、`revision` 一致。
4. 资源版本按其中全部数字组成的元组逐段比较，例如 `a_9-1` 小于 `a_10-0`；共享前缀相同时，较短元组排在较长元组之前（例如 `a_1` 小于 `a_1-0`）；修订按数值比较，`r10` 大于 `r9`。无法解析的版本不参与自动选择，并如实报告。
5. 先取最高的可比资源版本，再取其中最高的修订。发布时间较新的旧版本补发不优先于更高的资源版本。
6. 自动更新只向前：候选严格新于当前代际时才替换。显式锁定代际时不自动更新。

## 8. 信任边界

- 首发由消费端在程序内固定已验收的仓、标签和清单 SHA-256。
- 后续更新只接受同一发布仓中符合第 7 节的 Release，资产名固定，重定向次数和下载大小有上限。清单来自发布仓接口，库的摘要由清单约束，因此大文件可以经任意线路下载。
- 摘要只能证明内容一致，不能证明来源。来源由固定的仓、标签和清单摘要证明。
- 支持显式锁定到某一代，以及导入操作者信任的本地三件套。

## 9. 安装校验

消费端安装一代之前依次确认，任一步失败即放弃，并保持原有可用代际不变。

| 步骤 | 确认内容 |
| --- | --- |
| 清单 | 结构合法；`schema` 与 `rules` 受支持；各摘要为 64 位小写十六进制；大小在上限内 |
| 覆盖统计 | 字节数与摘要同清单一致；`snapshot` 同清单一致 |
| 压缩包 | 流式读取，字节数不超过清单值，SHA-256 与清单一致 |
| 解压 | 流式解压，字节数不超过清单值，SHA-256 与清单一致 |
| 库结构 | 能以只读方式打开；`user_version` 为 `1`；`quick_check` 为 `ok` |
| 身份 | `snapshot.id` 等于清单；按第 4 节重算的 `snapshot` 相同；`provenance` 的 `selected`、`rules`、`region`、`indexes` 与清单一致 |
| 完整性 | 第 5 节的表与 5 个查询索引（`bykey`、`byscene`、`bymission`、`reverseLinks`、`scene`）全部存在；各表行数与覆盖统计一致；覆盖统计声明的每种语言都有记录（生产端校验全部 14 种内置语种，消费端按覆盖统计逐语种核对）；消费端能力所需的资源存在 |
| 抽样 | 代表性查询可以读出正文、来源、任务、对话和文献 |

上限（含）：清单 1 MiB（1,048,576 字节），覆盖统计 1 MiB（1,048,576 字节），压缩包 1 GiB（1,073,741,824 字节），解压后库 4 GiB（4,294,967,296 字节）。

计数表不允许为空：第 6 节的任何一项 `counts` 为 0 都视为该类内容整体缺失——发布端在打包与校验时直接拒绝，消费端照此放弃安装，等待规则或资源版本的变化。

## 10. 发布规则

- 同一资源版本下，选中输入与规则均与最近一次发布相同时短路，不重复发布。
- 同一资源版本下选中输入或规则发生变化时，自动发布停止并输出差异（exit 2）；强制选项不能绕过。人工核验后以显式更高的修订发布，不覆盖已有标签。
- 首次发布没有基线，必须显式登记（`--register-baseline`）并同样通过消费端验收报告（`--acceptance`）校验。
- 发布先创建草稿并上传三件套，随后转为预发布状态匿名重新下载校验（消费端发现忽略预发布），通过后再取消预发布标记转为正式 Release（且永不标记为 Latest）。

## 11. 合成夹具

两仓各保存一份逐字节相同的合成夹具 `endfield.sqlite.*`，不含任何游戏原文。它包含十四种语言的最小正文（共 26 条 `words`：CN 13 条、其余 13 语种各 1 条）、12 条 `origin` 来源、1 个任务、1 段通讯、1 个对话图和消费端所需的最小资源。双方测试都以它为准：

- 管线侧用正式代码从同一批合成行重建，逻辑内容必须与夹具一致。
- 消费侧从只含三件套的目录安装，并读出同一条正文和来源。
- 未知 `schema`、不支持的 `rules`、交叉配包、缺表、摘要不符和截断都必须被拒绝，且原库保持可读。

夹具的清单、覆盖统计与库身份由下表推出。按表中顺序给每行编号 `i`，其数据 MD5 定义为 `MD5("fixture-" + i)` 的大写十六进制。

| VFS 组 | 逻辑路径 | 长度 |
| --- | --- | --- |
| `775A31D1` | `Data/Json/MissionRuntimeAsset/m_fixture.json` | 64 |
| `42A8FCA6` | `Data/TableCfg/I18nTextTable_CN.bytes` | 128 |
| `42A8FCA6` | `Data/TableCfg/CharacterTable.bytes` | 96 |
| `D6E622F7` | `Data/ExtendData/Main/StringPathHash.bin` | 32 |
| `1CDDBF1F` | `Data/Bundles/Windows/manifest.hgmmap` | 16 |
| `7064D8E2` | `Data/Bundles/Windows/main/000000000000000000000000.ab` | 256 |
| `0CE8FA57` | `Data/Bundles/Windows/initial/000000000000000000000001.ab` | 128 |

由此得到 `inputs.selected` 为 `10b985b1138c31b9261b86f8e26ecb194e1493c9311b8a0a5d59e3e177eeff84`，在 `rules=2` 下推导出的 `snapshot` 为 `e04436afdf0453fab535b92d953f2d6cbf46969389f504e308bf2bf3778d1c5c`。可从 `words` 读出中文键 `t_fixture_body` 的正文，其 `origin` 来源为 `DialogTextTable/dlg_fixture_1_1`。
