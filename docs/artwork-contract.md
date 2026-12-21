# 图片资产契约 `efdp-artwork/v1`

本文是数据管线（`endfield-data-pipeline`）与消费端（`EndField-MCP` 及其他社区工具）之间关于图片资产交付的唯一事实源。两仓以同一套多代合成夹具与各自的契约测试固定行为；修改任一约定时，须同步更新双方测试、夹具与消费指南。

本契约与文本快照契约 `efdp-reading/v1` 解耦：图片资产独立发布、独立发现、独立校验、独立回滚。纯文本消费端无需接触本契约下的任何资产。

---

## 1. 编号体系与发布类型

### 1.1 四个独立编号

| 编号 | 取值 | 含义 |
| --- | --- | --- |
| 代码版本 | `package.json` 的 `version` | 生成产物的程序版本，仅作追溯记录 |
| 游戏资源版本 | `versions.res` | 上游资源版本，例如 `initial_12641590-7_main_12641590-7` |
| 数据发布修订 | 标签中的 `r<N>` | 同一资源版本下图片产物的第 N 次发布，从 `r1` 起，独立于文本快照修订号 |
| 契约与规则版本 | `schema`、`rules` | 清单/索引结构（`efdp-artwork/v1`）与筛选、归并、绑定规则版本（正整数） |

消费端仅根据支持的 `schema`、`rules` 和本地配置决定是否受纳，不比较生产与消费两端的软件版本，也不要求图片修订号与文本快照修订号相等。

### 1.2 四类发布与准入条件

| 发布类型 (`publishKind`) | 准入条件 | 逻辑代际 `generation` |
| --- | --- | --- |
| `new_version`（新资源版本） | `versions.res` 严格高于已有最新正式发布，通过完整门禁 | 新计算 |
| `content_revision`（同版本内容修订） | 同一 `versions.res` 下输入、资格规则、提取规则或受控编码环境任一变化；必须人工核验差异并以显式更高 `revision` 发布 | 新计算 |
| `compaction`（纯压实修订） | 显式压实命令触发；全部逻辑作品、绑定记录与对象 SHA-256 与基线完全一致，仅允许物理分片定位改变，以显式更高 `revision` 发布 | **必须与基线相同** |
| 无变化短路 | 同 `versions.res` 且 `buildFingerprint` 与逻辑内容均无变化且非显式压实 | 短路退出，不发布 |

---

## 2. 发布渠道、命名与资产集合

发布渠道为仓库 `3aKHP/endfield-data-pipeline` 的 GitHub Release，标签形如：

```text
artwork-<sanitized_res_version>-r<revision>
```

- `sanitized_res_version`：将 `versions.res` 中非 `[A-Za-z0-9._-]` 字符替换为 `_`。
- 标签、`versions.res` 与 `revision` 必须满足 `tag === "artwork-" + sanitize(versions.res) + "-r" + revision`。
- 图片 Release **永不标记为 Latest**；已发布正式标签与已发布不可变分片 **永不覆盖（禁止 clobber）**。
- **首版永久保留策略**：首版所有正式发布的 `artwork-*` Release 与其不可变分片永久保留，压实只新增分片而不物理删除历史资产，以保护旧版首发锚点、显式锁定与长期冷读。

### 2.1 每个 Release 实际上传的资产集合

| 资产名 | 必选 | 内容 |
| --- | --- | --- |
| `artwork.manifest.json` | 是 | 本次发布总清单（含三层身份、配对证明与完整分片定位表） |
| `artwork.index.json.gz` | 是 | gzip 压缩的完整目标索引 |
| `artwork.coverage.json` | 是 | 覆盖统计、分组与绑定汇总、跨版本差异与受限聚合计数 |
| `artwork-part-<group>-<variant>-<part_id>.zip` | 按需 | 本次发布新生成的不可变确定性 `STORE` ZIP 分片；其精确集合严格等于 `manifest.parts` 中 `releaseTag === 当前标签` 的条目（若全部成员均可复用历史分片，本次发布可不含新分片 ZIP） |

分片命名约定：

- `<group>` 匹配 `^[a-z][a-z0-9_]{0,31}$`（首批：`character`、`sns`、`reading`）。
- `<variant>` ∈ `{"preview", "large", "original"}`。
- `<part_id>` 为该分片完整文件 SHA-256 的前 16 位小写十六进制；**16 位前缀仅用于人类可读文件名，绝不作为唯一性证明**。若不同内容分片在同 Release 内发生前缀碰撞，生产端必须报错中止或按规范追加更长前缀并拒绝覆盖。

---

## 3. 三层无环身份与规范序列化

为避免清单与索引循环依赖，并解耦“跨环境编码可复现性”与“物理分片压实”，本契约定义三层无环身份：

```text
选中输入 + 实装资格规则 + 提取规则 + 受控编码环境
  ──▶ buildFingerprint
  ──▶ 解码与编码产出对象与逻辑绑定记录
  ──▶ 逻辑内容规范投影（排除分片地址、revision 与构建时间）──▶ generation
  ──▶ 分片构建/复用与偏移反读 ──▶ artwork.index.json + artwork.coverage.json
  ──▶ artwork.manifest.json ──▶ manifest.sha256（首发锚点在清单外部保存）
```

### 3.1 规范 JSON 规则（`canonicalJson`）

凡用于计算摘要的 JSON 序列化均须满足：

- UTF-8 无 BOM，不含多余空白字符；
- 对象键按 UTF-16 码元升序排列，递归应用于所有嵌套对象，禁止重复键，忽略未定义属性；
- 仅允许有限十进制 JSON 数字（禁止 `NaN`、`Infinity`、`-0` 归一化为 `0`），所有计数与字节数必须为非负安全整数（`0 <= n <= Number.MAX_SAFE_INTEGER`）；
- 数组保持契约指定的确定性排序规则。

### 3.2 `inputs.selected`（选中输入指纹）

每读取一个参与本次构建决策的逻辑资源（定位索引、资格所依赖表、文本引用源、图片 `.ab`），记录一行：

```text
<VFS 组> <逻辑路径> <数据MD5(大写)> <长度>
```

去重后按 UTF-16 码元升序排列，以 `\n` 连接并保留末尾换行，取 UTF-8 SHA-256。

### 3.3 `buildFingerprint`（构建指纹）

```text
buildFingerprint = SHA256(UTF-8(canonicalJson([
  "efdp-artwork/v1",
  rules,
  region,
  inputs.selected,
  eligibility,
  encoder
])))
```

其中：

- `eligibility` 记录实装资格规则版本与版本化允许集合文件的 SHA-256（例如 `{ "rulesVersion": 1, "allowlistSha256": "<64hex>" }`）；
- `encoder` 完整固定受控构建环境与参数（含适配器版本、底层库版本与平台标识、重采样、色彩空间、元数据剥离与三档编码参数）。

### 3.4 `generation`（逻辑内容代际）

`generation` 仅绑定本代际的逻辑内容与实际对象字节摘要，不包含 `revision`、构建时间或任何物理分片定位（`partSha256`、`releaseTag`、`asset`、`offset`）：

```text
generation = SHA256(UTF-8(canonicalJson({
  schema: "efdp-artwork/v1",
  rules,
  region,
  artworks: sortedById(artworks).map(a => ({
    id: a.id,
    group: a.group,
    kind: a.kind,
    title: a.title,
    subject: a.subject,
    variantHint: a.variantHint,
    sequence: a.sequence,
    references: sortedRefs(a.references),
    source: a.source,
    variants: {
      preview: { mime, width, height, bytes, sha256, hasAlpha },
      large:   { mime, width, height, bytes, sha256, hasAlpha },
      original:{ mime, width, height, bytes, sha256, hasAlpha }
    }
  }))
})))
```

由此保证：
- 任意图片内容、绑定位置、元数据或编码字节变化，必然产生新 `generation`；
- 纯压实发布（仅重新打包分片）必然保持 `generation` 不变；
- 不同构建环境若产生不同编码字节，不会伪装成同一个 `generation`。

---

## 4. 总清单 `artwork.manifest.json`

以下示例构成一份完整自洽的最小合法清单（所有索引引用的分片均在 `parts` 中登记）：

```json
{
  "schema": "efdp-artwork/v1",
  "rules": 1,
  "region": "CN",
  "publishKind": "new_version",
  "versions": {
    "launcher": "1.7.2",
    "game": "1.7",
    "res": "initial_12641590-7_main_12641590-7",
    "main": "12641590-7",
    "initial": "12641590-7"
  },
  "revision": 1,
  "generation": "<64 位小写十六进制>",
  "buildFingerprint": "<64 位小写十六进制>",
  "inputs": {
    "selected": "<64 位小写十六进制>",
    "indexes": {
      "42A8FCA6": "<SHA-256>",
      "775A31D1": "<SHA-256>",
      "D6E622F7": "<SHA-256>",
      "1CDDBF1F": "<SHA-256>",
      "7064D8E2": "<SHA-256>",
      "0CE8FA57": "<SHA-256>"
    }
  },
  "readingPairing": {
    "readingSchema": "efdp-reading/v1",
    "readingRules": 2,
    "readingSnapshot": "<对应文本快照的 snapshot 64hex，可选 null>",
    "matchedIndexGroups": ["42A8FCA6", "D6E622F7", "1CDDBF1F", "7064D8E2", "0CE8FA57"],
    "indexDigests": {
      "42A8FCA6": "<SHA-256>",
      "D6E622F7": "<SHA-256>",
      "1CDDBF1F": "<SHA-256>",
      "7064D8E2": "<SHA-256>",
      "0CE8FA57": "<SHA-256>"
    }
  },
  "eligibility": {
    "rulesVersion": 1,
    "allowlistSha256": "<64 位小写十六进制>"
  },
  "encoder": {
    "adapter": "efdp-tex-adapter/1",
    "runtime": "linux-x64",
    "unitypy": "1.25.3",
    "texture2ddecoder": "1.0.6",
    "pillow": "12.3.0",
    "libwebp": "1.6.0",
    "colorSpace": "sRGB",
    "stripMetadata": true,
    "resample": "lanczos",
    "rounding": "round-half-to-even",
    "variants": {
      "preview": { "maxEdge": 256, "format": "webp", "quality": 85, "method": 4, "alphaQuality": 100 },
      "large": { "maxEdge": 1024, "format": "webp", "quality": 85, "method": 4, "alphaQuality": 100 },
      "original": { "maxEdge": null, "format": "png", "compressLevel": 6, "optimize": false }
    }
  },
  "producer": { "name": "endfield-data-pipeline", "version": "0.6.0", "commit": null },
  "groups": ["character", "sns", "reading"],
  "index": {
    "bytes": 0,
    "sha256": "<解压后 artwork.index.json 的 SHA-256>",
    "gzipBytes": 0,
    "gzipSha256": "<artwork.index.json.gz 的 SHA-256>"
  },
  "coverage": {
    "bytes": 0,
    "sha256": "<artwork.coverage.json 的 SHA-256>"
  },
  "parts": [
    {
      "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "releaseTag": "artwork-initial_12641590-7_main_12641590-7-r1",
      "asset": "artwork-part-character-preview-aaaaaaaaaaaaaaaa.zip",
      "bytes": 30600,
      "group": "character",
      "variant": "preview",
      "members": 1,
      "liveMembers": 1
    },
    {
      "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "releaseTag": "artwork-initial_12641590-7_main_12641590-7-r1",
      "asset": "artwork-part-character-large-bbbbbbbbbbbbbbbb.zip",
      "bytes": 286400,
      "group": "character",
      "variant": "large",
      "members": 1,
      "liveMembers": 1
    },
    {
      "sha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      "releaseTag": "artwork-initial_12641590-7_main_12641590-7-r1",
      "asset": "artwork-part-character-original-cccccccccccccccc.zip",
      "bytes": 4942300,
      "group": "character",
      "variant": "original",
      "members": 1,
      "liveMembers": 1
    }
  ]
}
```

### 清单不变量

1. `manifest.parts` 按 `(group, variant, sha256)` 联合键唯一索引，**列出本代际索引引用的全部有效分片**（含本 Release 新建与历史复用的不可变分片），不允许存在未被索引引用的多余分片，不允许同一 `(group, variant)` 桶内重复登记同一 `sha256`，也不允许同一 Release 内出现重复的 `asset` 文件名（若独立小图 `<=256px` 使 `preview` 与 `large` 产出逐字节相同的 ZIP，允许分别以各自桶的 `asset` 文件名登记，仍严禁跨分组或跨档位引用分片）。
2. `releaseTag === 当前标签` 的分片即本次 Release 实际上传的 ZIP 集合；`releaseTag !== 当前标签` 的分片必须全部来自本发布仓中**已公开、非草稿、非预发布**的历史 `artwork-*` Release（在三阶段发布中的“预发布回读验证期”，仅允许本次候选的 `currentTag` 处于预发布状态，其引用的所有历史分片仍必须为正式 Release）。
3. `parts[].members` 为物理 ZIP 文件实际包含的成员总数；`parts[].liveMembers` 为当前索引中引用该分片的唯一成员数，且必须满足 `1 <= liveMembers <= members`。
4. `readingPairing.indexDigests` 必须等于 `inputs.indexes` 在 `matchedIndexGroups` 上的子集投影，供消费端与 `efdp-reading/v1` 的 `provenance.indexes` 独立比对。

---

## 5. 完整目标索引 `artwork.index.json`

```json
{
  "schema": "efdp-artwork/v1",
  "rules": 1,
  "region": "CN",
  "generation": "<与清单一致>",
  "artworks": [
    {
      "id": "art:character:portrait:chr_0034_typhoea",
      "group": "character",
      "kind": "portrait",
      "title": "提弗洛斯 · 全身立绘",
      "subject": {
        "charId": "chr_0034_typhoea",
        "names": { "CN": "提弗洛斯", "EN": "Typhoea" }
      },
      "variantHint": null,
      "sequence": null,
      "references": [
        {
          "scheme": "character_id",
          "charId": "chr_0034_typhoea",
          "kind": "portrait"
        }
      ],
      "source": {
        "assetPath": "Assets/Beyond/DynamicAssets/Gameplay/UI/Sprites/CharacterPortrait/chr_0034_typhoea.png",
        "sourceAssetMd5": "<逻辑 .ab 的 VFS 数据 MD5>",
        "width": 2048,
        "height": 2048,
        "hasAlpha": true,
        "textureFormat": "BC7"
      },
      "variants": {
        "preview": {
          "mime": "image/webp",
          "width": 256,
          "height": 256,
          "bytes": 30412,
          "sha256": "1111111111111111111111111111111111111111111111111111111111111111",
          "hasAlpha": true,
          "partSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "member": "objects/11/1111111111111111111111111111111111111111111111111111111111111111.webp",
          "offset": 110
        },
        "large": {
          "mime": "image/webp",
          "width": 1024,
          "height": 1024,
          "bytes": 286200,
          "sha256": "2222222222222222222222222222222222222222222222222222222222222222",
          "hasAlpha": true,
          "partSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          "member": "objects/22/2222222222222222222222222222222222222222222222222222222222222222.webp",
          "offset": 110
        },
        "original": {
          "mime": "image/png",
          "width": 2048,
          "height": 2048,
          "bytes": 4942100,
          "sha256": "3333333333333333333333333333333333333333333333333333333333333333",
          "hasAlpha": true,
          "partSha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
          "member": "objects/33/3333333333333333333333333333333333333333333333333333333333333333.png",
          "offset": 109
        }
      }
    }
  ]
}
```

### 5.1 作品 ID、去重与细粒度来源引用

1. **稳定作品 ID（`id`）**：
   - 全局唯一且按 `id` 升序排列；一旦分配给某个逻辑作品，**永不得重新分配给不同的逻辑作品**。
   - 规范格式：
     - `character/portrait`：`art:character:portrait:<charId>`
     - `character/potential`：`art:character:potential:<charId>:<stem>`（如 `pic_1`、`pic_3`、`pic_5`、`pic_1_ex01`）
     - `sns/message_image`：`art:sns:message_image:<normalized_stem>`
     - `reading/illustration`：`art:reading:illustration:<normalized_stem>`（`fm//` 男女主双版分别以 `<stem>_m`、`<stem>_f` 独立成件并标 `variantHint: "m" | "f"`；序列帧以 `<stem>` 归并为 1 件，填入 `sequence: { frameCount, frameRate, representativeFrame: 1, verifiedFrames }`）
2. **细粒度来源引用数组（`references[]`）**（多对多关系，同一幅作品可被多处文本引用）：
   - `character`：`{ "scheme": "character_id", "charId": "<charId>", "kind": "portrait" | "potential" }`
   - `sns`：`{ "scheme": "sns_node", "scene": "<snsId>", "at": "<nodeId>", "refIndex": 0, "rawRef": "<mediaRef>" }`
   - `reading`：`{ "scheme": "reading_tag", "richContentId": "<id>", "segIndex": 0, "textKey": "<k>", "rawTag": "<规范标签体，如 Reading/foo 或 fm//Reading/bar>" }`
   - 首批默认要求每件发布的 `sns` 与 `reading` 作品 `references.length >= 1`（无绑定孤立资源不默认纳入，避免未实装资源泄露）。
3. **三层计量区分**：
   - **引用数（`references`）**：文本侧出现位置总数；
   - **逻辑作品数（`artworks`）**：目录中独立可检索的作品条数；
   - **唯一对象数（`uniqueObjects`）**：按 `variants.<v>.sha256` 去重后的物理文件数。
4. **物理共片与对象去重边界**：
   - 同一 `(group, variant)` 内，若多件作品的变体 `sha256` 相同，共享同一分片中的同一 `(partSha256, member, offset)`；
   - 不同 `group` 之间**禁止物理共片**（保持各分组独立按需同步与独立带宽预算），但消费端本地 CAS 对象仓天然按 `sha256` 跨组去重。
5. **变体偏移不变量**：
   - `member` 固定为 `objects/<sha256[0..2]>/<sha256>.<ext>`（WebP 为 80 字节 ASCII，PNG 为 79 字节 ASCII）；
   - 单一 `bytes` 字段即原始字节长度与 ZIP 成员有效载荷长度（不再设冗余 `length` 字段）；
   - `offset` 为非负安全整数，且满足 `offset >= 30 + member.length`（首个成员在无 Extra Field 下最小为 `110` [WebP] / `109` [PNG]）且 `offset + bytes <= part.bytes`。

---

## 6. 严格确定性 `STORE` ZIP 子集规范

为保证跨实现解析一致并消除通用解压器安全漏洞，所有分片 ZIP 必须满足以下严格子集：

1. **压缩方法**：固定 `STORE`（method = `0`），`compressedSize === uncompressedSize === variant.bytes`。
2. **头部固定字段**：
   - `versionNeeded = 20`，`versionMadeBy = 20`（MS-DOS/FAT，兼容位固定 `0x0014`）；
   - `generalPurposeBitFlag = 0`（无加密、无 Data Descriptor、ASCII 文件名无需 UTF-8 标志）；
   - `modTime = 0x0000`、`modDate = 0x0021`（`1980-01-01 00:00:00`）；
   - `internalAttrs = 0`、`externalAttrs = 0`。
3. **禁用特性**：禁止任何 Extra Field（长度必须为 `0`）、文件注释、归档注释、加密、目录项、符号链接、Data Descriptor、多卷分片与 ZIP64 扩展。
4. **排序与规模边界**：
   - 成员按 `member` 路径 UTF-16 码元升序严格去重排列；
   - 单分片成员总数 `1 <= members <= 65534`（严格低于 ZIP64 EOCD 哨兵值 `0xffff` = 65535）；
   - 单分片默认目标体积：`preview` **32 MiB**、`large` **64 MiB**、`original` **256 MiB**；单分片硬上限 **512 MiB**（若单张极端原图超过目标值允许单独成片，但不得超过 512 MiB）。
5. **生产与消费校验规则**：
   - 生产端写盘后必须反读 Local File Header、Central Directory 与 EOCD，核验三者完全一致、成员区间严格无重叠、所有有效载荷字节 SHA-256 与 CRC-32 匹配，再写入 `offset`。
   - 消费端解析分片时**禁止调用带路径解压副作用的通用解包器**，而是校验整片 SHA-256、验证 LFH / CD / EOCD 一致性与成员名正则 `^objects/[0-9a-f]{2}/[0-9a-f]{64}\.(webp|png)$`，按 `offset` 与 `bytes` 直接切片读取**目标索引中仍处于活跃引用且本地缺失的成员**（跳过历史分片中已被新代际淘汰或删除的残留成员），逐个核验成员 `sha256` 与魔数后按索引计算的 CAS 路径写入本地对象仓（严禁使用归档内文件名直接拼接磁盘路径）。

---

## 7. 覆盖统计与生产门禁（`artwork.coverage.json`）

```json
{
  "schema": "efdp-artwork/v1",
  "rules": 1,
  "region": "CN",
  "generation": "<与清单一致>",
  "selected": "<与清单一致>",
  "totals": {
    "artworks": 0,
    "references": 0,
    "uniqueObjects": { "preview": 0, "large": 0, "original": 0 },
    "parts": 0,
    "reusedParts": 0,
    "newParts": 0
  },
  "groups": {
    "character": {
      "expectedEligible": 0,
      "located": 0,
      "decoded": 0,
      "artworks": 0,
      "byKind": { "portrait": 0, "potential": 0 }
    },
    "sns": {
      "expectedRefs": 0,
      "boundRefs": 0,
      "unboundTextRefs": 0,
      "orphanAssetsExcluded": 0,
      "artworks": 0
    },
    "reading": {
      "expectedTags": 0,
      "boundTags": 0,
      "expandedCandidates": 0,
      "artworks": 0,
      "sequences": 0,
      "sequencesFullyVerified": 0
    }
  },
  "diff": {
    "baselineTag": null,
    "baselineManifestSha256": null,
    "addedIds": 0,
    "removedIds": 0,
    "changedObjectIds": 0,
    "changedBindingIds": 0
  },
  "skippedSummary": {
    "preloadExcluded": 0,
    "unknownEligibility": 0,
    "lockedEncryptedReleased": 0,
    "decodeErrors": 0
  },
  "sizeStats": {
    "large": { "p50Bytes": 0, "p95Bytes": 0, "p99Bytes": 0, "maxBytes": 0, "over700KB": 0, "over3500KB": 0 },
    "original": { "p50Bytes": 0, "maxBytes": 0, "over3500KB": 0 }
  }
}
```

### 生产发布门禁规则

1. **三文件交叉不变量**：消费端与发布端均校验 `manifest`、`index`、`coverage` 三者的 `schema/rules/region/generation` 一致，`coverage.selected === manifest.inputs.selected`，以及由 `index` 重新聚合出的 `totals`、`groups.*.artworks`、`parts` 计数与 `coverage` 完全一致。
2. **零容忍硬门禁**：
   - 任一启用 `group` 的 `artworks === 0` → 拒绝发布；
   - `skippedSummary.decodeErrors > 0` → 拒绝发布；
   - `skippedSummary.lockedEncryptedReleased > 0` 或 `skippedSummary.unknownEligibility > 0` → 自动发布中止（exit 2），禁止静默跳过；
   - 公开 `coverage.json` **仅记录聚合计数**，任何预载/受限对象的路径与明细只写入内部构建报告，不随 Release 公开。
3. **跨版本回归保护**：
   - 凡 `diff.removedIds > 0`（曾成功发布的已实装作品消失、变为受限或失去绑定），自动发布中止并输出受审查差异，必须人工核验后显式批准；
   - 生产构建报告、基线清单摘要、候选清单摘要与消费端验收报告四者相互绑定；首次发布须显式登记基线（`--register-baseline`）。
4. **序列帧验证口径**：对带 `frameCount` 的阅读物序列帧，生产端核查全部 `_001`..`_<N>` 路径在定位清单中存在后才计入 `sequencesFullyVerified`；若仅验证代表帧 `_001`，`coverage` 须如实记录未全帧核验数。
5. **三阶段原子公开**：先创建草稿并上传本 Release 新增资产 → 转预发布状态由匿名验证器拉回校验（此阶段允许当前 `tag` 为预发布，历史依赖分片须为正式 Release）→ 全部通过后再转正式 Release（永不标 Latest）。

---

## 8. 发现、下载定位、离线导入与信任边界

### 8.1 发现与选择

- 逐页列出发布仓所有非草稿、非预发布的 `artwork-*` Release，按资源版本数字元组优先、同版本 `revision` 数值优先择优；自动更新只向前；显式 `--pin` 时不自动更新。
- 一次分页发现构建 `tag → Release → asset` 映射，按唯一分片计划下载，禁止按作品或每次 `get` 重复分页发现。
- 对已由受信 `manifest.parts` 绑定的历史分片，消费端可直接按固定仓库 + 严格校验的 `releaseTag` 与 `asset` 名构造下载 URL（不要求额外为每个历史分片再调一次 GitHub Releases API），且资产下载不携带 GitHub API 凭据；遇到 API 403/429 或分页不完整时保持现役代际并退避。

### 8.2 离线导入目录契约（`import`）

一个可自包含导入空对象仓的本地目录须包含：

- `artwork.manifest.json`、`artwork.index.json.gz`、`artwork.coverage.json`；
- 目标待导入 `(group, variant)` 所需的全部 `manifest.parts` 分片 ZIP（包含本代际新增分片与复用的历史分片），**或**对于本地对象仓中已存在且通过完整 SHA-256 + 魔数复核的成员，允许跳过其所属历史分片。

### 8.3 载荷硬上限与校验矩阵

硬上限（含）：`artwork.manifest.json` ≤ 2 MiB、`artwork.coverage.json` ≤ 2 MiB、`artwork.index.json.gz` ≤ 16 MiB（流式解压后 ≤ 64 MiB）、单分片 ZIP ≤ 512 MiB。

| 模式 | 必须校验项 | 失败处理 |
| --- | --- | --- |
| **索引安装** | 清单结构/版本/上限、`coverage` 字节与摘要、`index.gz` 压缩与解压双侧流式上限与摘要、重算 `generation` 一致、全部 `partSha256` 命中 `manifest.parts`、三文件交叉不变量 | 放弃候选代际，保留现役代际 |
| **阶段 A 离线同步** | 校验整片字节数与 `part.sha256`、严格 ZIP 子集结构（LFH/CD/EOCD/无重叠/成员名正则）、提取活跃且本地缺失成员验 `sha256` 与 PNG/WebP 魔数、原子落入 CAS | 失败不切换 `state.json`，清理本事务暂存目录 |
| **阶段 B 按需冷读（默认关闭）** | 请求前核验索引与输出上限；手动逐跳校验 HTTPS 重定向与允许域（重附 `Range` 与 `Accept-Encoding: identity`，不带 API 凭据）；严格要求 `status === 206`、`Content-Range` 起止等于 `offset..offset+bytes-1` 且总长度等于 `part.bytes`、拒绝非 identity `Content-Encoding` 与 `multipart/byteranges`、读取过程硬限流、实收字节精确等于 `bytes`、最终对象 `sha256` 与魔数匹配 | 遇 `200` 或任何异常立即中止流；绝不隐式下载整片；仅宣称单对象摘要已验，不宣称已验整片 |

---

## 9. 双仓多代合成夹具矩阵

两仓维护一套零游戏版权内容的程序化合成夹具（纯色/几何测试图），覆盖三代完整生命周期与对抗负例：

| 夹具编号 | 验证场景 |
| --- | --- |
| **G1（首发）** | `character`（`portrait`+`potential`）、`sns`、`reading`（普通图 + `fm//` 双版 + 序列代表图），含透明与不透明图、三档变体与合法最小 `offset`（110/109） |
| **G2（增量）** | 新增、改图、删除、同图字节复用、历史分片部分复用（`liveMembers < members`，验证旧删成员不落盘） |
| **G3（纯压实）** | `publishKind="compaction"`，全部对象合并为新分片，`generation` 与 G2 一致，存量消费端零字节重复下载 |
| **T1 / T2（绑定）** | 文本/图片同版 `verified`、文本领先或单库缺源 `unverified`、目录摘要矛盾 `conflict`、同名换图拦截 |
| **容器负例** | 偏移越界、区间重叠、重复成员、LFH/CD 不一致、带 Extra Field / ZIP64、路径穿越名、成员摘要篡改、HTML 伪装魔数 |
| **并发与恢复** | 双读取进程 + 连续切代 + `prune` 保护、写者中断、暂存目录隔离、Windows 锁重试 |
| **发现与按需负例** | 无新增 ZIP 的复用发布、历史分片 404、分页截断、按需收到 `200` / 错 `Content-Range` / 隐式 gzip |

逐字节重建一致性测试限定在受控固定发布环境执行；跨平台消费端共享冻结夹具产物，验证解析、摘要、绑定与故障隔离行为。
