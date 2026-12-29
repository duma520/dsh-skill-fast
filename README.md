# dsh-skill-fast

**让 DSH 的技能发现不再一轮轮等串行磁盘 I/O。**

DSH（DeepSeek Harness）主机端插件：把本地 `filesystem` 技能提供方的技能扫描从**逐个串行读取**改为**有界并发读取 + 两层缓存（进程内存 / 跨重启磁盘）**，并在技能文件变化时借上游 watcher 的失效回调清空缓存。不改 DSH 程序文件，不改变技能语义。

- **适合谁**：技能目录很多（几十到上百个 `SKILL.md`）、每次新开会话/第一次进入时感觉明显卡顿的 DSH 用户；本机使用机械盘（HDD）或低配机器的人更应阅读「配置」与「排错」两节。
- **解决什么问题**：DSH 上游的本地 filesystem provider 会逐个 `stat` + 读取每个技能目录与 `SKILL.md` 并解析 frontmatter；技能一多，第一个 pre-step 可能等待几十秒（首版 README 记录的原版实测：99 个有效技能约 75.6 秒，见[性能实测](#perf)）。

仓库：<https://github.com/duma520/dsh-skill-fast> ｜ 许可：MIT（Copyright (c) 2026 duma520）｜ 版本：`0.1.0`

## 目录

- [一、这是什么 / 适合谁 / 解决什么问题](#intro)
- [二、安装（三步）](#install)
- [三、第一次使用：要点哪几下](#first-run)
- [四、配置项详解](#config)
- [五、完整操作示例（4 个场景）](#scenarios)
- [六、工作原理（技术参考）](#work)
- [七、排错手册](#troubleshoot)
- [八、FAQ（常见问题）](#faq)
- [九、已知限制与安全说明](#limits)
- [十、目录结构](#layout)
- [十一、开发、验证与回滚](#dev)
- [十二、版本更新简表](#changelog)
- [十三、许可](#license)

---

<a id="intro"></a>
## 一、这是什么 / 适合谁 / 解决什么问题

一句话：**只提速技能"发现"这一步**——把扫描技能目录与解析 `SKILL.md` 的串行 I/O 换成受并发上限控制的并发读取，并把结果缓存到内存与磁盘；技能的解析规则、目录发现规则、调用方式完全沿用 DSH 上游实现。

| 你遇到的情况 | 插件的回答 |
| --- | --- |
| 新开会话后等了很久才出第一条回复 | 首次扫描走并发读取 + 磁盘缓存校验，通常比串行快（见[性能实测](#perf)） |
| 同一个进程里第二次列技能 | 直接命中内存缓存，返回候选列表的浅拷贝 |
| 重启 DSH 后首次会话 | 先校验上次写下的磁盘指纹（根目录/文件 mtime + 文件大小），通过就复用 |
| 新增/修改/删除技能文件 | 上游 watcher 触发 `control.invalidate()` 时，插件清空内存+磁盘缓存并重扫 |
| 某个 provider 不适合快路径（远程 / 带 `host` 的隔离调用 / 快速路径异常） | 调用原 `list()` 回退，不影响可用性 |

**不做什么**：不安装技能、不生成技能、不改 `SKILL.md`、不改 DSH 本体文件、不在界面添加任何按钮或面板；不缓存不完整的结果；不做任何网络请求。

<a id="install"></a>
## 二、安装（三步）

> 本插件是 **host-only**（仅主机端）：仓库里只有 `index.js` 一个运行文件，无客户端半边、无构建步骤、无第三方依赖；不需要也不能在 Web 界面找到它的按钮。下文 `<DSH_HOME>` 默认为用户目录下的 `.dsh`（设置环境变量 `DSH_HOME` 时以它为准）；`<profile>` 是你正在运行的 DSH profile 名（例如 `desktop` 或 `web`）。

### 第 1 步：取得插件并放到长期目录

从 [Release 页](https://github.com/duma520/dsh-skill-fast/releases) 下载 `dsh-skill-fast-v0.1.0.zip` 解压，或 `git clone https://github.com/duma520/dsh-skill-fast.git` 到长期保留的目录（例如 `~/dsh-plugins/dsh-skill-fast`）。目录里应能直接看到 `index.js`、`package.json`、`cordis.patch.yml`。

### 第 2 步：登记到 profile

编辑 `<DSH_HOME>/profiles/<profile>/package.json`（先备份；JSON 必须合法，不要留多余逗号）：

```json
{
  "dependencies": {
    "@duma520/dsh-skill-fast": "link:<插件目录的绝对路径>"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "...",
        "@duma520/dsh-skill-fast"
      ]
    }
  }
}
```

> 这是示意片段：合并进你原有的 `dependencies` 与 `dsh.profile.bundles`，不要覆盖其他插件条目。JSON 路径用正斜杠最省事（例如 `/opt/dsh-plugins/dsh-skill-fast` 这样的 Unix 风格绝对路径；Windows 下把反斜杠写成正斜杠或写两个 `\\`）。

然后把插件目录链接到 profile 的 `node_modules/@duma520/dsh-skill-fast`：

Windows（PowerShell，目录 junction；未设置 `DSH_HOME` 时把 `$env:DSH_HOME` 换成 `$env:USERPROFILE\.dsh`）：

```powershell
New-Item -ItemType Directory -Force -Path "$env:DSH_HOME\profiles\<profile>\node_modules\@duma520" | Out-Null
New-Item -ItemType Junction `
  -Path   "$env:DSH_HOME\profiles\<profile>\node_modules\@duma520\dsh-skill-fast" `
  -Target "<插件目录的绝对路径>"
```

macOS / Linux：

```bash
mkdir -p ~/.dsh/profiles/<profile>/node_modules/@duma520
ln -s <插件目录的绝对路径> ~/.dsh/profiles/<profile>/node_modules/@duma520/dsh-skill-fast
```

若你的 profile 使用 pnpm 管理依赖，也可以在该 profile 目录执行其安装命令代替手工建链接。

### 第 3 步：完全重启 DSH 并验证

1. 重启后看 DSH 日志，应出现类似一行：

   ```text
   [skill-fast] v0.1.0 已启用（并发 16，缓存 12h）
   ```

2. 看缓存文件是否生成：`<DSH_HOME>/skill-fast/cache.json`（Windows 默认位于用户目录下的 `.dsh\skill-fast\cache.json`）。
3. 新开一个会话：技能清单应正常出现；在内存缓存有效时再次列出技能直接命中内存。想看到每次冷扫描的统计，把 `logStats` 设为 `true`（见[配置](#config)）。

> 为什么不是 `dsh plugin add`？本项目当前只按手工 profile 登记 + 目录链接这一条路径做过安装验证（原首版 README 记录的安装方式）；不同 DSH 版本的 `dsh plugin add` 对仅主机端 bundle 的行为未在本仓库验证，故此处不把它写成保证可用的步骤。若你的 DSH 支持，可自行尝试。

---

<a id="first-run"></a>
## 三、第一次使用：要点哪几下

**安装完成后无需任何鼠标操作。** 流程是：

1. 确认 `<DSH_HOME>/profiles/<profile>/package.json` 的 `dependencies` 与 `dsh.profile.bundles` 都有 `@duma520/dsh-skill-fast`，且 `node_modules/@duma520/dsh-skill-fast` 链接指向插件目录（三步安装第 2 步）。
2. 完全退出并重新启动 DSH（不是只刷新页面）。
3. 直接照常使用 DSH：新开会话时技能发现自动走快速路径；日志中出现「已启用」，`<DSH_HOME>/skill-fast/cache.json` 在第一次完整扫描后约 250ms 内出现。
4. 想确认第二次调用是否走内存：设 `logStats: true`，重启后新开会话触发一次冷扫描（日志出现 `[skill-fast] <provider>: N 个技能，Xms，complete=true`），之后同进程再列技能不再输出该行（走内存命中）。

---

<a id="config"></a>
## 四、配置项详解

配置位于插件清单的 `config:` 块。默认 `cordis.patch.yml`（本仓库运行文件）为：

```yaml
- insert:
    - id: skill-fast
      name: '@duma520/dsh-skill-fast'
      config:
        enabled: true
        concurrency: 16
        cacheTtlHours: 12
```

要在 profile 侧覆盖，可在 profile 的 `cordis.patch.yml` 中对应条目下改这些 `config` 字段（或在安装时把本插件条目复制进 profile 的补丁文件后修改）。**配置只在插件加载（`apply`）时读取一次，修改后必须完全重启 DSH。**

| 字段 | 类型 | 默认值 | 取值范围 / 归一化 | 作用 | 什么时候改 |
| --- | --- | --- | --- | --- | --- |
| `enabled` | 布尔 | `true` | 严格判定：只有 `false` 才关闭（字符串 `"false"` 不算）；缺省/其他值视为启用 | 总开关。设 `false` 后 `apply()` 直接返回，不包装任何 provider，行为回到 DSH 原生串行扫描 | 临时排障/回滚/不想用时 |
| `concurrency` | 数字 | `16` | 非有限数（NaN/空/字符串）回退 `16`；小数截断；截断到 `[1, 64]` | 并发池宽度：同时进行的技能项读取/`get` 数上限；实际宽度 `min(concurrency, 任务数)` | 机械盘或低配机可降到 `8`；想更快可试 `24`/`32`（上限 64），以本机实测为准 |
| `cacheTtlHours` | 数字 | `12` | 非有限数回退 `12`；截断到 `[0.1, 168]`（小时） | 内存缓存条目与磁盘缓存条目的最长有效期；`now - t <= cacheTtlHours * 3_600_000` 才算命中 | 想让磁盘校验频率更低可调大（如 24）；想更快感知外部改动可调小（如 1） |
| `cacheDir` | 字符串 | 未设置 → `<DSH_HOME>/skill-fast` | 非空字符串时 `path.resolve(cacheDir)`（相对路径按 DSH 进程 cwd 解析）；空串/缺省用默认目录 | 磁盘缓存目录；实际缓存文件 `<cacheDir>/cache.json` | 想把缓存放到其他盘/临时盘时；**默认 `cordis.patch.yml` 未列出该字段，需要自己加在 `config:` 下** |
| `logStats` | 布尔 | `false` | 严格判定：只有 `true` 才输出 | 每次**冷扫描**结束后通过 logger 输出一行 `[skill-fast] <provider.name>: <N> 个技能，<ms>ms，complete=<true/false>`；内存/磁盘命中不输出该行 | 排障、想看扫描耗时与技能数时；**默认 `cordis.patch.yml` 未列出该字段，需要自己加** |

被设定的完整 YAML 示例（把可选字段也写出来）：

```yaml
- insert:
    - id: skill-fast
      name: '@duma520/dsh-skill-fast'
      config:
        enabled: true
        concurrency: 16
        cacheTtlHours: 12
        # 可选：自定义缓存目录（绝对路径；默认 <DSH_HOME>/skill-fast）
        cacheDir: "/var/tmp/dsh-cache/skill-fast"
        # 可选：冷扫描后输出一行统计日志
        logStats: true
```

**数据文件说明**

- 默认缓存文件：`<DSH_HOME>/skill-fast/cache.json`（`DSH_HOME` 未设置时为 `~/.dsh/skill-fast/cache.json`；Windows 即用户目录下的 `.dsh\skill-fast\cache.json`）。
- 文件内容为本地明文 JSON：`version`（当前 `1`）、`pluginVersion`（当前 `"0.1.0"`）、`entries`（以「provider 配置指纹 + cwd」为键）。每个条目含时间戳 `t`、技能候选数组 `candidates`、指纹 `fp`（根目录与文件的路径、`mtimeMs`，文件另有 `size`）。
- 文件缺失、损坏或 `version` 不符时按首次运行处理（不报警、重新扫描）；可随时安全删除，插件会重新生成。
- 该文件仅是本机运行数据，**不要提交到 Git 仓库或分享给他人**（含技能名称、描述、路径等信息）。

<a id="scenarios"></a>
## 五、完整操作示例（4 个场景）

### 场景 1：默认配置直接用（最简单用法）

**目的**：什么都不调，先享受并发 + 两层缓存。

**操作序列**：按[安装](#install)三步放好插件并登记 → 完全重启 DSH → 看日志出现 `[skill-fast] v0.1.0 已启用（并发 16，缓存 12h）` → 照常新开会话 → 稍后检查 `<DSH_HOME>/skill-fast/cache.json` 已生成。

**预期结果**：第一次技能列表扫描后约 250ms 内写出缓存；同一进程内再列技能走内存直接返回（不重新读盘）；重启后首次列表先校验磁盘指纹（`stat` 每个根与已缓存文件），通过则复用缓存并写入内存。

### 场景 2：机械盘/低配机，降低并发（常见组合）

**目的**：减少同时发起的磁盘读取，避免机械盘寻道抖动或低配机资源争抢。

**操作**：把插件条目 `config` 改为：

```yaml
      config:
        enabled: true
        concurrency: 8
        cacheTtlHours: 12
```

完全重启 DSH，启动日志变为 `[skill-fast] v0.1.0 已启用（并发 8，缓存 12h）`。

**说明**：并发上限只决定同时读取的技能文件/目录数，冷扫描总耗时可能比 16 并发更长或相近，取决于磁盘；首版实测冷启动在机械盘约 3 秒（有磁盘缓存时），没有缓存的新盘可能更久（原 README 记有另一回约 12 秒）。不建议低于 1 或高于 64（越界会被截断）。

### 场景 3：缓存目录改到其他盘 + 打开统计日志（进阶排障）

**目的**：系统盘空间紧，或需要确认每次扫描的快慢与是否完整。

```yaml
      config:
        enabled: true
        concurrency: 16
        cacheTtlHours: 24
        cacheDir: "/srv/dsh-cache/skill-fast"
        logStats: true
```

重启后日志应出现 `[skill-fast] v0.1.0 已启用（并发 16，缓存 24h）`；新会话触发冷扫描时出现一行：

```text
[skill-fast] <provider名>: 99 个技能，3500ms，complete=true
```

（数字仅为示意，实际以你的机器为准。）此时缓存文件为 `/srv/dsh-cache/skill-fast/cache.json`；旧目录里的 `cache.json` 不会自动删除，可手工清理。

### 场景 4：临时停用与回滚（不改代码）

- **临时停用**：把 `enabled` 改为 `false`（必须是 YAML 布尔 `false`），完全重启 DSH。启动日志**不再**出现「已启用」行，行为回到原生串行扫描；`<DSH_HOME>/skill-fast/cache.json` 可保留不动。
- **彻底卸载**：从 profile 的 `package.json` 的 `dependencies` 与 `dsh.profile.bundles` 中删掉 `@duma520/dsh-skill-fast`，删除 `node_modules/@duma520/dsh-skill-fast` 链接，完全重启 DSH；缓存目录按需删除。其他插件的条目不要动。

<a id="work"></a>
## 六、工作原理（技术参考）

### 6.1 拦截点

`index.js` 导出 `name = 'skill-fast'`、`inject = ['skills']`、`apply(ctx, config)`，零第三方依赖（仅 `node:fs`、`node:fs/promises`、`node:path`、`node:os`）。

`apply` 过程（`index.js`）：

1. 读取配置（归一化见上表）；`enabled` 为 `false` 直接返回。
2. 取 `ctx.skills`；若已打过 `PATCHED` 标记则直接返回（重入保护）。每个 `skills` 服务对应一份 state（`WeakMap`），含 `dshHome`（`DSH_HOME` 或 `~/.dsh`）、`memory`、`diskEntries`、`inflight`、`generation` 计数与统计计数。
3. 遍历 `skills.layers.global` 与 `skills.layers.scoped` 中每个 `providers` 注册项，包装符合形状的本地文件 provider。
4. 包装 `skills.registerProvider`：创建 provider 时传入一个包装后的 `control`（保留 `signal` getter，`invalidate()` 先清缓存再调原 `invalidate`），创建后再尝试包装该 provider。
5. 通过 `ctx.effect` 注册清理：按逆序撤销包装、清防抖定时器、同步落盘一次缓存。
6. 输出启用日志（`[skill-fast] v0.1.0 已启用（并发 X，缓存 Yh）`）。

**只有满足以下全部条件的 provider 会被包装**：是对象；`roots` 与 `get` 是函数；`watchManager !== undefined`；`customSkillDirs` 是数组。包装后的 `provider.list` 会调用快速路径；`WRAPPED`/`PATCHED` 是 Symbol 标记，确保同一 provider 不被重复包装。

### 6.2 快速路径的调用与回退

`provider.list(options)` 进入 `fastList`：

- 若 `options` 不是对象，或 `options.host !== undefined` → 直接调用原 `list()`（隔离/远程调用不动缓存）。
- 若 `options.signal` 已中止 → 抛 `AbortError`（不吞取消）。
- 计算缓存键 `cacheKey = JSON.stringify({name, dshHome, agentsHome, includeDefaultRoots, customSkillDirs, bundledSkillDir}) + "|" + path.resolve(options.cwd)`（`cwd` 非字符串时为 `""`）。
- **内存命中**：`memory.get(key)` 存在且 `Date.now() - t <= cacheTtlHours * 3_600_000` → 计数 `memoryHits` 并返回 `candidates.slice()`（浅拷贝，调用方改数组不影响缓存）。
- **并发去重**：同键已有进行中的 Promise（`inflight`）→ 复用它，结果同样返回浅拷贝。
- 否则启动 `doFastList`：先尝试磁盘命中（`loadDisk` 只读一次，`validateFingerprint` 校验）；有效则写回内存（标 `complete: true`）、计数 `diskHits` 并返回；无效则从 `diskEntries` 删除该键并进入扫描。
- `scanFast` 得到 `{candidates, complete, fp}`。若 `complete === true`、未中止且 `generation` 未变，才写入 `memory` 与 `diskEntries`（时间戳取完成时刻 `Date.now()`），并调用 `persistSoon`（250ms 防抖、定时器 `unref()`、写临时文件 `<cache.json>.<pid>.tmp` 后 `renameSync`；rename 失败则回退为读取临时文件覆盖写入并尽力删除临时文件）。
- 仅当 `complete === true` 时返回 `result.candidates.slice()`；否则返回 `{ candidates: result.candidates.slice(), complete: false }`（不写缓存）。
- 若 `logStats === true` 且本次实际进行了扫描（不是内存/磁盘命中），调用 `logger.info("[skill-fast] " + provider.name + ": " + N + " 个技能，" + ms + "ms，complete=" + ...)`。

**异常回退**：`fastList` 或其调用链抛错时——若 `signal.aborted` 或 `provider.disposal !== undefined`，原样抛出；否则 `logger.warn("[skill-fast] 快速路径失败，回退原实现：" + 错误文本)` 并调用原 `list()`。包装安装阶段的异常只打 warn `[skill-fast] 安装失败：…`，不影响注册与技能服务本身。

### 6.3 扫描流程（`scanFast`）

1. `provider.roots(options.cwd, signal)` 取得根目录列表。
2. `provider.watchManager.observeRoots(roots)` 让上游 watcher 观察这些根；若抛出且 provider 没有 `disposal`，则 `complete = false`（继续扫描但不缓存）。
3. 排序：`trustedHost !== true` 的根在前、`trustedHost === true` 的根在后，组内保持 `roots()` 的原始顺序（与上游一致）。
4. 以 `concurrency` 为池宽并发枚举每个根（`enumerateRoot`）：`readdir(root.path, { withFileTypes: true })` 后按 `name.localeCompare` 排序，并 `stat` 根记录 `rootMtime`；候选定位文件的来源如下：
   - 目录 → 候选定位文件 `<目录>/SKILL.md`，`directory = 目录`；
   - `.md` 文件 → 定位文件即自身，`directory = 根目录`；
   - 符号链接 → `stat` 一次，目录或 `.md` 文件分别按上两条处理，否则跳过；
   - 其他类型跳过；`root.skipSystem === true` 时跳过 `.system` 目录。
   根目录或候选定位文件不存在（`ENOENT`/`ENOTDIR`/`FS_NOT_FOUND`/`FS_NOT_DIRECTORY`）时按缺省跳过；其他错误把该根标记 `failed` 且 `complete = false`。
5. 汇总所有根的条目为任务列表，用同一个并发池逐项调用 `provider.get(probe, options)`：`probe` 是一个带占位 `name: '__skill_fast_probe__'`、`description: ''`、`invocation: {modelInvocable: true, userInvocable: true}`、`provider`/`source`/`rank`/`locator`/`resourceBase`/`path` 的对象。**真正的名称、描述、`whenToUse`、`invocation`、`metadata` 全部由上游 `provider.get` 解析得到**。`definition === undefined` 的项只记录文件指纹、不入候选列表；某项处理异常（非中止/非 disposal）则把该根标记 `failed`、`complete = false`。
6. 生成指纹：`fp.roots = [{ path, mtimeMs }]`（根不存在时 `mtimeMs: null`）；`fp.files = [{ path, mtimeMs, size }]`（成功处理的候选定位文件）。**注意 failed 根的文件不会进入指纹与候选。**
7. 返回 `{ candidates, complete, fp }`；`stats.scans` 递增，记录 `lastScanMs`、`lastCount`。

### 6.4 磁盘缓存的加载、校验、失效与原子写

- **加载（`loadDisk`）**：每个 state 第一次进入 `doFastList` 时同步读取缓存文件一次（`diskLoaded` 后不再读）。仅接受 `data.version === 1`（`DISK_VERSION`）且 `entries` 为对象的文件；条目需 `typeof t === 'number'` 且 `candidates` 是数组。读取/解析失败一律当作首次运行。
- **命中校验（`validateFingerprint`）**：TTL 内（`now - t <= cacheTtlHours * 3_600_000`）且 `fp` 存在时，以 `concurrency` 并发 `stat` 每个根与文件；根要求 `mtimeMs` 相等（根不存在时缓存值 `null` 与当前缺失视为相等）；文件要求 `mtimeMs` 与 `size` 均相等。任一不匹配、`stat` 报非不存在错误、或根存在性不一致 → 校验失败；一旦 `ok = false` 后续任务直接跳过。校验期间被中止则抛出（不吞取消）。校验通过 → 写入内存且 `complete: true`，返回缓存候选。
- **缓存键的持久性**：内存/磁盘条目都以同一个 `cacheKey` 为键；指纹中 `provider.name` 等字段用的是创建快照时的值。
- **失效（`invalidateAll`）**：仅由被包装的 `control.invalidate()` 触发（上游 watcher 检测到技能目录/`SKILL.md` 变化或增删时）。动作：`generation += 1`（让并发进行中的旧扫描结果不被写入缓存）、清空 `memory`、`inflight`、`diskEntries`，并同步/尽快写回磁盘（如果已有防抖定时器则取消并立即 `persistNow`；否则若 `diskLoaded` 已为真则 `persistSoon`）；随后才调用原 `control.invalidate()`。**清空的是该 skills 服务的全部条目**，不只某一个 provider。
- **原子写与容错**：`persistNow` 先 `mkdirSync(dir, { recursive: true })`，把所有 `diskEntries` 写成 `{ version: 1, pluginVersion: "0.1.0", entries }`；先写 `<file>.<pid>.tmp` 再 `renameSync`，失败则用 `fs.readFileSync(tmp)` 覆盖写回目标并尽力删除临时文件；**所有写盘错误都被忽略**（写缓存失败绝不影响技能列表返回）。
- **卸载清理**：`ctx.effect` 的清理函数逆序还原 provider `list`（若当前仍是本插件的包装函数：原本自有属性则还原为原函数，否则删除自有属性恢复原型方法）与 `registerProvider`（若仍是包装函数），清定时器并 `persistNow` 一次；每个还原步骤各自 try/catch，provider 已被销毁也不会抛错。

### 6.5 一致性边界（重要）

| 场景 | 行为 |
| --- | --- |
| 磁盘缓存命中 | 每次命中都校验根目录与文件的 `mtimeMs`/`size`；不一致即删除条目并重新扫描 |
| 内存缓存命中（TTL 内） | **不**重新 `stat` 文件； freshness 依赖上游 watcher 调 `control.invalidate()` 的回调清空；若上游没触发失效，最多陈旧到 `cacheTtlHours` 过期或进程重启 |
| 扫描不完整（`complete=false`） | 不写内存、不写磁盘，并把 `{ candidates, complete: false }` 返回给调用方（调用方可见"不完整"信号） |
| 根目录/文件不存在 | 按缺省跳过（`ENOENT`/`ENOTDIR`/`FS_NOT_FOUND`/`FS_NOT_DIRECTORY`），根缺失状态记为 `mtimeMs: null` 参与指纹 |
| 带 `options.host` 的调用 | 直接走原 `list()`，完全不碰缓存 |
| `signal` 中止 | 快速路径抛出 `AbortError`，不落入回退；未完成扫描结果不写缓存 |
| `provider.disposal !== undefined` | 快速路径中的错误原样抛出（不当作可回退错误） |

<a id="perf"></a>
### 6.6 性能实测（首版 README 原记录，2026-12-17 本机）

> 以下数字来自首版作者在本机（2026-12-17）的实测记录，**本次 2026-12-29/30 发布没有重新跑性能压测**；你的机器、磁盘类型、技能数量不同，结果会变化。这些数字不构成性能承诺。

| 场景 | 结果 |
| --- | --- |
| 原版 `filesystem` 串行扫描（99 个有效技能） | 约 75.6 秒 |
| 首次快扫，无缓存（99 个） | 约 3.5 秒（冷盘另一次约 12 秒） |
| 同进程二次调用 | <1ms |
| 重启后磁盘缓存校验（101 个） | 约 3.1 秒 |
| 技能注册表快照（97 项） | 约 0.18 秒 |

技能目录里另有 14 个目录（如 description 含非法引号或名称不合规范）不被上游解析器接受，插件保持同样结果（不额外收录、不改变解析语义）。

<a id="troubleshoot"></a>
## 七、排错手册

先看两处：DSH 启动日志中的 `[skill-fast]` 行，以及 `<DSH_HOME>/skill-fast/cache.json`（或你自定义 `cacheDir` 下的 `cache.json`）是否存在。

| 现象 | 可能原因 | 解决 |
| --- | --- | --- |
| 新会话首次技能扫描仍要几十秒 | 插件未加载；`enabled: false`；技能提供方不满足包装条件；或缓存 TTL 已过期/首次运行正在冷扫描 | 查启动日志是否有 `[skill-fast] v0.1.0 已启用（并发 16，缓存 12h）`；确认 profile 的依赖、bundles 与 `node_modules/@duma520/dsh-skill-fast` 链接；确认技能是本地 filesystem 提供方；设 `logStats: true` 看冷扫描耗时 |
| 启动日志完全没有 `[skill-fast]` 任何行 | 插件未进当前 profile；bundle 未登记；profile `package.json` JSON 语法错或链接缺失 | 校对 `<DSH_HOME>/profiles/<profile>/package.json` 两处登记；确认启动的正是该 profile；确认链接目标存在且含 `index.js`；完整重启 |
| `cache.json` 没生成 | 尚未有过 `complete=true` 的完整扫描；`cacheDir` 改到了别处；目录无写权限；`enabled: false` | 开 `logStats: true` 确认出现 `complete=true`；确认缓存目录位置与权限；写盘失败被设计为静默，不影响列表返回 |
| 日志出现 `[skill-fast] 快速路径失败，回退原实现：…` | 快速路径运行期异常，已自动回退原 `list()`；技能仍可用但本次没有提速 | 记录冒号后的错误原文；偶发可忽略；持续出现则带 DSH 版本、错误原文与复现步骤提 issue |
| 日志出现 `[skill-fast] 安装失败：…` | 包装阶段异常（如 `skills` 服务形状变化），技能服务未受影响但插件未接管 | 附错误原文与 DSH 版本提 issue；可回滚/停用插件 |
| 改了 `SKILL.md`，同一进程内仍看到旧描述 | 内存命中不校验文件系统；上游 watcher 的 `invalidate()` 未触发（例如修改不在被观察根内，或外部替换方式未被观察） | 确认文件在被 `roots()` 观察的目录内被正常保存；重启 DSH 立刻清空内存；或等 `cacheTtlHours` 过期/触发上游 invalidate |
| 重启后第一次扫描仍慢（约 3 秒） | 磁盘命中也要逐个 `stat` 根与每个缓存文件做指纹校验（机械盘冷启动原实测约 3.1 秒） | 属正常代价；可适当调大 `cacheTtlHours` 减少重扫频率，或把缓存目录放到更快的磁盘 |
| `logStats: true` 没有那行统计日志 | 配置值不是布尔 `true`；没重启；本次走的是内存/磁盘命中（不打印） | 写 `logStats: true`（YAML 布尔），完整重启；确认至少有一次真正的冷扫描 |
| 改了 `cacheDir` 后旧缓存文件还在 | 改目录不会迁移/删除旧目录的缓存文件 | 旧文件不会影响新目录（新目录从空开始）；确认新目录 `cache.json` 已生成后，旧文件可手工删除 |
| 并发调了但没感觉/更慢 | 总耗时取决于磁盘 I/O；并发只限制同时读取项数；池宽 `min(concurrency, 任务数)` | 用 `logStats` 对比 8/16/24 的 `lastScanMs` 实际值，按本机结果选择；机械盘不建议盲目拉高 |
| `cache.json` 报 JSON 损坏/被截断 | 运行中强杀/磁盘异常导致文件不完整 | 直接删除该文件，重启 DSH 会按首次运行重新扫描并重建；不影响技能本身 |

**日志关键词速查**：

- 启用成功：`[skill-fast] v0.1.0 已启用（并发 16，缓存 12h）`
- 冷扫描统计（需 `logStats: true`）：`[skill-fast] <provider>: <N> 个技能，<X>ms，complete=true`
- 快速路径回退警告：`[skill-fast] 快速路径失败，回退原实现：<错误>`
- 安装失败警告：`[skill-fast] 安装失败：<错误>`

<a id="faq"></a>
## 八、FAQ（常见问题）

**Q1：它会改变技能的解析结果或调用权限吗？**
不会。目录发现与 frontmatter 解析仍由 DSH 上游完成：插件只负责枚举根目录/目录/`.md` 文件，然后把探测对象交给上游 `provider.get(probe, options)`，候选里的 `name`、`description`、`whenToUse`、`invocation`、`metadata` 全部取自上游定义；被上游解析器拒绝的技能照旧被排除。

**Q2：它会修改 DSH 程序文件吗？**
不会。只在运行时包装当前 `skills` 服务的 `registerProvider` 与已注册/后续注册的本地 filesystem provider 的 `list` 方法；卸载时若方法仍是本插件的包装函数就还原。不改磁盘上的 DSH 文件，也不写 `node_modules`。

**Q3：为什么装完界面没有任何变化？**
它是 host-only 后台优化插件，没有 Web 客户端半边、没有按钮/面板/设置对话框。是否生效看启动日志的「已启用」行、`cache.json` 是否生成、以及新会话首轮技能发现耗时。

**Q4：哪些技能提供方会被加速？**
只包装满足 `isLocalFileSkillProvider` 的 provider：对象且 `roots`、`get` 为函数，`watchManager !== undefined`，`customSkillDirs` 是数组。不符合条件的提供方（例如项目级蓝图提供方或远程 provider）保持原生行为。首版 README 记录项目级蓝图提供方本身已较快（单条 78ms），未纳入本插件包装。

**Q5：重启后为什么第一次仍要花几秒？**
磁盘缓存命中并不是零成本：要先对每个根目录与每个已缓存文件做 `stat` 校验 `mtimeMs`/`size` 指纹（并发上限同样受 `concurrency` 约束）。首版实测校验 101 个技能约 3.1 秒；这是为了保证磁盘上看到的技能文件确实与缓存一致。校验通过后同进程内再调用走内存直接返回。

**Q6：内存命中会不会返回已被修改的旧技能？**
内存缓存 TTL 内不重新 `stat`；它依赖上游 watcher 检测变化后调用 `control.invalidate()`——插件把注册时传入的 `control.invalidate()` 包装为「先 `invalidateAll` 清空两层缓存再调原 `invalidate`」。如果上游 watcher 没触发（修改位置未被观察、外部替换方式没被监听等），内存条目最多陈旧到 `cacheTtlHours` 过期或进程重启；磁盘命中路径则每次都用 `mtimeMs`+`size` 校验。这是本设计的已知边界。

**Q7：`cacheTtlHours` 是"缓存保留时长"还是"多久校验一次"？**
是条目有效期（内存与磁盘命中判断共用）：`now - entry.t <= cacheTtlHours * 3_600_000`。有效期内的磁盘条目每次命中仍会校验文件指纹；有效期外的条目直接作废重扫。默认 12 小时，最小 0.1、最大 168。

**Q8：两个并发调 `list()` 会扫描两遍吗？**
同一键（provider 指纹 + cwd）的进行中 Promise 存在 `inflight` 里，后到者 `await` 同一个任务并拿到结果的浅拷贝，不会重复扫描。不同键（不同 cwd 或 provider 配置）各自独立。`invalidate` 会让 `inflight` 清空并递增 `generation`，使旧扫描完成后不写缓存。

**Q9：缓存文件里有什么？安全吗？**
是本机明文 JSON（`version: 1`、`pluginVersion`、`entries`），条目含技能候选的元数据（名称、描述、`whenToUse`、调用权限、provider/来源/rank、定位路径、metadata 等）以及文件路径、`mtimeMs`、`size`。插件不发起任何网络请求、零第三方依赖。因为含技能名称/描述/本机路径，建议不要提交进仓库或分享；缓存位于 `$DSH_HOME/skill-fast/`（或你的 `cacheDir`），仅本机使用。

**Q10：多工作目录/多工作区共用一份缓存吗？**
共用同一份 `cache.json` 文件，但每个「provider 配置指纹 + `path.resolve(options.cwd)`」是独立键和独立条目；某 provider 触发 `invalidateAll` 时会清空该 `skills` 服务的**全部**条目并重写磁盘文件。

**Q11：为什么两个 cwd 写法不同会命中不同缓存？**
键里的 `cwd` 经过 `path.resolve()`，相对路径按 DSH 进程 cwd 解析后转成绝对路径；只有解析后相同的路径才共享条目。

**Q12：可以删掉 `cache.json` 吗？可以改 `cacheDir` 吗？**
可以。删掉后下次按首次运行重新扫描；`cacheDir` 可在 `config` 里指定任意目录，实际文件为 `<cacheDir>/cache.json`，相对路径按进程 cwd 解析。切换目录不会迁移旧文件，旧目录文件可手工删除；改完需完全重启 DSH。

**Q13：为什么文档里提到 75.6 秒到 3.5 秒，而我没这么快？**
那是首版 README 记录的 2026-12-17 单机样本（99 个有效技能），冷盘另一次约 12 秒；你的技能数、磁盘类型（SSD/HDD）、杀毒软件扫描、文件系统缓存都会影响结果，本次发布没有重新跑性能压测，不承诺固定倍数。

**Q14：怎么判断磁盘缓存真的命中了？**
当前实现没有在日志里输出磁盘命中次数（`stats.diskHits` 只存在内存统计对象中，见 `__testing.states`）。可直接观察：重启后第一次扫描应明显快于无缓存的全量快扫（首版本机数据 101 个约 3.1 秒 vs 首次约 3.5 秒，差距取决于技能数与磁盘），且 `cache.json` 的 `t` 时间戳在命中时不会刷新（命中不重写条目时间）；或在代码/Node REPL 中读取 `__testing.states` 对象的统计（仅开发调试用）。

**Q15：如果 DSH 升级改动了 `skills` 服务接口怎么办？**
插件有防御：不满足形状的 provider 直接跳过；`apply` 整体有 try/catch（失败打 `[skill-fast] 安装失败：…` 警告）；`list` 快速路径异常自动回退原实现。但若 `skills.layers`、`watchManager.observeRoots`、`control.invalidate` 等接口变化，可能表现为静默不包装或持续回退——此时以日志/回滚为准，并反馈 issue。

**Q16：这个仓库有测试吗？`
当前没有自动化测试脚本（`npm test` 未定义）；本次发布执行了 `node --check index.js` 与 `node -e "import('./index.js')..."` 两条校验（均通过）。`__testing = { states, readConfig }` 导出用于单元级/调试读取。

<a id="limits"></a>
## 九、已知限制与安全说明

- **只优化 host 端本地 `filesystem` 技能提供方**；项目级蓝图提供方、远程或不符合形状的 provider 不被包装（首版 README 记项目级蓝图提供方单条 78ms，已足够快）。
- **无 DSH 版本声明闸门**：`package.json` 未写 `dsh.engines.dsh` 或 `peerDependencies`，DSH 不会对其做版本兼容校验；只在 DSH 0.x 的 `skills` 服务上验证（`inject: ['skills']`）。在未验证的 DSH 版本上可能静默不生效，请以日志与回滚为准。
- **磁盘缓存校验仍需 `stat`**：首次启动/重启后首次列表不是零成本，机械盘冷启动约 3 秒（原记录）；且冷盘首次快扫可能到 12 秒（原记录）。
- **内存缓存 TTL 内新鲜度依赖上游失效回调**：见 6.5 与 FAQ Q6；上游 watcher 若未触发，内存会陈旧到 TTL 过期或进程重启。
- **指纹是 `mtimeMs` + 文件大小**，非内容哈希；内容变了但 mtime 与 size 完全一致（极少见）不会被判失效。
- **不完整结果不缓存**：`complete=false` 只返回当前看到的部分候选并带标记，不落盘；`complete=false` 可能由 `observeRoots` 失败、根枚举/`provider.get` 异常导致。
- **写缓存静默容错**：磁盘满/无权限等写失败被吞掉，不影响技能列表，但你会看不到 `cache.json`；排查看日志/权限。
- **无网络访问、无遥测、无第三方依赖**；运行时只读技能根目录与 `cache.json`，只写 `cache.json`（及其 `.tmp`）与目录。
- **缓存是本地明文**：含技能元数据与路径，请勿提交仓库或分享；`cache.json` 已列入 `.gitignore`（当放在仓库目录内时）。
- **本次发布不改插件行为**：`index.js`、`package.json`、`cordis.patch.yml` 与首版一致；仅补文档、LICENSE、INSTALL、避坑指南、.gitignore 并首次推送 GitHub 仓库/Release。

<a id="layout"></a>
## 十、目录结构

仓库（<https://github.com/duma520/dsh-skill-fast>，main 分支）：

```text
dsh-skill-fast/
├─ index.js                # 全部实现：工具函数、配置归一化、并发池、缓存、扫描、包装与回退
├─ package.json            # 包元数据：@duma520/dsh-skill-fast 0.1.0，type module，main ./index.js
├─ cordis.patch.yml        # DSH bundle 补丁声明（insert id: skill-fast）
├─ README.md               # 本文件：从零基础到高级应用的完整说明
├─ INSTALL.txt             # 三步安装 + 快速上手
├─ 避坑指南.md              # 缓存语义/配置/行为边界/排错速查
├─ 软件升级迭代记录.md       # 版本变更与验证记录（含下次改动模板）
├─ LICENSE                 # MIT License（Copyright (c) 2026 duma520）
└─ .gitignore              # 忽略 node_modules、缓存、version/ 等本地/运行期产物
```

> Release zip 只包含运行与阅读所需文件：`index.js`、`package.json`、`cordis.patch.yml`、`README.md`、`INSTALL.txt`、`LICENSE`、`软件升级迭代记录.md`、`避坑指南.md`；不含 `.gitignore`、`.git`、`version/` 与任何本机缓存/运行期产物。

本地运行期文件（不在仓库内）：

```text
<DSH_HOME>/skill-fast/
└─ cache.json              # 磁盘缓存（若有 cacheDir 则位于 <cacheDir>/cache.json）
```

`<DSH_HOME>` 默认 `~/.dsh`（Windows 为用户目录下的 `.dsh`）。

<a id="dev"></a>
## 十一、开发、验证与回滚

- **环境**：Node.js（ESM），零第三方依赖；无构建步骤、无打包产物；`main: "./index.js"`。
- **语法与导入检查**（本机 2026-12-29 执行，两条均 exit 0）：

  ```sh
  node --check index.js
  node -e "import('./index.js').then(m => console.log(m.name, m.inject))"
  ```

  预期输出：`skill-fast [ 'skills' ]`。导入模块不依赖 DSH 运行时（`apply` 才使用 `ctx.skills`），因此可直接 import；`__testing.readConfig({})` 可读到默认配置 `{enabled:true, concurrency:16, cacheTtlHours:12, logStats:false}`。
- **手工冒烟建议（可选，需真实 DSH 环境）**：重启 DSH 看「已启用」日志 → 看 `cache.json` 生成 → 新开会话观察技能清单 → 修改某个 `SKILL.md` 后观察 watcher 触发重扫（或在同进程第二次列技能验证内存命中）。
- **调试入口**：`export const __testing = { states, readConfig }`——`states` 是 `WeakMap<skillsService, state>`，state 内有 `stats`（`scans`、`diskHits`、`memoryHits`、`lastScanMs`、`lastCount`）、`memory`、`diskEntries` 等；仅用于调试/单测，不属于稳定公共 API。
- **无自动化测试脚本与 CI**：本项目当前没有 `npm test`，也没有 `.github/` 工作流；发布回归以语法检查 + 模块导入为准。
- **回滚**：优先把 `enabled` 设 `false` 并重启（立即回到原生 `list()`，插件 apply 直接返回）；彻底卸载见[场景 4](#scenarios)。缓存文件可保留或删除，删除不影响正确性。

<a id="changelog"></a>
## 十二、版本更新简表

| 版本 | 日期 | 一句话变更 |
| --- | --- | --- |
| `0.1.0` | 2026-12-17 | 首版：并发读取技能目录/`SKILL.md` + 进程内存缓存 + 跨重启磁盘缓存（`mtimeMs`+大小指纹、TTL 12h）+ 上游 watcher 失效 + 完整回退；首版实测记录见[性能实测](#perf) |
| `0.1.0`（GitHub 首次发布） | 2026-12-29 | 首次公开仓库与 Release（v0.1.0），**不改插件行为、不改版本号**；补全 README 详尽指南、LICENSE、INSTALL.txt、避坑指南.md、.gitignore，并脱敏原 README 中的本机路径 |

完整逐条记录见 [软件升级迭代记录.md](软件升级迭代记录.md)。

<a id="license"></a>
## 十三、许可与安全说明

- 许可：**MIT**，Copyright (c) 2026 duma520；完整条文见 [LICENSE](LICENSE)。
- 安全：插件零第三方依赖、不联网、不执行外部命令；唯一写盘为缓存文件（`cache.json` 及同目录临时文件）与创建缓存目录；只读取 DSH 技能根目录下的技能相关文件。缓存为本地明文 JSON，请勿提交仓库或分享。
- 问题反馈：<https://github.com/duma520/dsh-skill-fast/issues>（请附 DSH 版本、`index.js` 版本、日志中 `[skill-fast]` 行原文与复现步骤）。
