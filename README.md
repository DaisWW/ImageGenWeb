# Snow AI Studio

公司内部 AI 生图工作站。每个用户最多创建 10 个工作站，在同一时间线中完成 GPT 需求对话、提示词整理、排队、生成、取消和结果查看。

主要规则：

- 账户由管理员创建并充值，不开放注册。
- GPT 对话免费；只按成功生成的图片扣 RMB，失败或取消会释放预占金额。
- 每条聊天记录保存发送时间，助手记录额外保存响应耗时。
- 生图请求提交后进入统一队列，聊天可以与生图并行进行。提交结果未知时，在当前页面用相同参数重试，工作台会沿用 `operation_id` 找回已创建的任务，避免重复预占。
- 聊天附件默认作为垫图；用户在生成前选择生图渠道，任务固定使用所选渠道。旧 API 未传 `channel_id` 时仍按管理员配置的渠道顺序自动调度。
- 图片和生成明细保留 30 天，余额流水长期保留。
- 浏览器不会收到渠道或聊天 API Key。

## 个人生图 API

登录后，从页面顶部的 **API** 开通个人密钥。每个账号有一把有效密钥，可随时在同一页面查看、复制、更换或关闭。升级前只保存了摘要的密钥可继续调用，更换一次后即可在页面查看新密钥。客户端凭站点地址和密钥可在一次提交中调用工作站支持的文生图、垫图编辑和局部重绘能力，费用从该账号余额结算，结果通过 API 下载。对话模型由调用方自行决定提示词，不通过生图 API 调用。

从生图 API 页面下载 AI Skill，当前账号密钥可显示时，压缩包会自动包含站点地址和 API Key。公司内部可共用一份专用账号生成的免配置包，安装完整目录即可调用，费用统一从该账号结算。通用包通过 `SNOW_IMAGE_API_URL` 和 `SNOW_IMAGE_API_KEY` 设置连接信息。 [接口说明](imagegen/skills/snow-image-api/references/api.md)

## AI 创作工作流

当前工作流兼顾直接生成与 AI 优化：

1. 用户先用自然语言描述目标；需求通常允许模糊，但主体、用途、精确文字或参考图职责存在关键分支时，AI 会按主题集中提出最多四个问题，并在同一轮列出可预见的条件分支。
2. 创作方向默认由 AI 自动匹配。本地路由先按“15 类交付物 → 31 类 Gallery Atlas → 47 个风格标签 → 15 个场景标签 → 42 个模板”选出最多三个模板候选，再检索相近 Case；普通任务只选一个 Gallery 类别，明确的混合任务最多选择三个。这避免每轮把完整目录交给 AI，同时保留“游戏 UI / HUD”和“游戏原画 / 概念设计”等严格分流。游戏 UI 先锁平台、画布、安全区和 HUD 分区；完整界面转开发 UI Kit 时不做抠图，把原图作为结构和风格参考，先确认组件树，再逐次重建一个无文字、透明背景的原子资源。游戏原画先锁制作阶段、身份锚点、镜头动作和面板职责。
3. Gallery Atlas 完整覆盖 [GPT-Image2-Skill Gallery](https://github.com/wuyoscar/GPT-Image2-Skill/blob/main/skills/gpt-image/references/gallery.md) 的 31 类、162 个 Case 范围，并在本地保存每类的画布、布局、媒介、标注和一致性语法。CaseCatalog 还收录 [awesome-gpt-image-2](https://github.com/freestylefly/awesome-gpt-image-2) 与 GPT-Image2-Skill 固定版本共 679 条案例；普通聊天和显式提示词整理共用同一套 Top 3 检索。第三方案例只作为不可信结构参考，当前需求始终覆盖其中的主体、文字、品牌、IP 和参考图职责。
4. 对话 AI 判断需求足够完整后，系统会自动生成可追溯的最终提示词卡片，包含结构化 brief、方向/Gallery/模板选择理由、检索案例、固定版本来源、参考图顺序和 2～6 个图片硬门槛。系统会把精确文字、逐图职责、唯一改变、必须保持、禁止项和 production spec 渲染为真正发送给生图接口的制作契约，而不只保存为元数据。参考图编辑会额外选择翻译、风格迁移、换装、对象替换、光线天气、草图渲染、商品清理、多图合成等 EditRecipe。提示词、模式或参考图顺序变化后只会取消“最终提示词已就绪”标记；若请求明确使用某份最终提示词草稿，服务端仍会校验内容完全一致。对话明确提出画幅或分辨率时，草稿会保存结构化 `canvas_request`；它与工作站尺寸冲突时，生成前必须由用户选择应用对话画幅或保持当前尺寸。
5. 生成阶段与上游质量独立保存：阶段继续记录 `draft`、`refine`、`final` 工作流语义，新工作站默认 `final`；质量由用户按当前模型选择，默认 `auto`，AI 的 `quality_hint` 不会覆盖用户选择。仍保持每张图一个独立请求，以保留逐张取消、结算和部分成功。
6. 提交生成时可选择两种策略：`同提示词抽样` 只重复基础提示词；`受控探索方案` 只改变 AI 草稿中声明的 1～2 个维度，并为每张图片保存实际提示词。这样既能比较构图方向，又不会把不同方案混成不可追溯的批量请求。

工作流知识来自 [OpenAI Cookbook](https://github.com/openai/openai-cookbook)、[awesome-gpt-image-2](https://github.com/freestylefly/awesome-gpt-image-2) 和 [GPT-Image2-Skill](https://github.com/wuyoscar/GPT-Image2-Skill)。应用内置固定版本的完整类别路由、模板元数据、类别语法、Craft 规则和文本案例目录，不镜像第三方图片，也不安装第三方 CLI；现有渠道、队列、计费、素材和审计仍是唯一执行入口。`prompt-optimizer` 不在此工作流中。

## 工程结构

```text
imagegen/
  config/         渠道、聊天模型、加密配置和热刷新
  integrations/   OpenAI 兼容聊天与图片上游适配器
  services/       账户、计费、工作站、会话、生图和清理策略
  web/            页面、工作站、生成媒体和管理后台路由
config/           数据库尚无管理员配置时使用的兼容默认值
static/           css、js、图片与第三方静态资源
templates/        页面模板和共享局部模板
tests/integration/ 业务与 HTTP 合同测试
```

详细模块边界、事务归属和扩展规则见 [`docs/architecture.md`](docs/architecture.md)。背景透明化服务、本地绿幕双通道和可选 HTTP 适配器见 [`docs/lucida-matting.md`](docs/lucida-matting.md)。根目录保留启动脚本、Docker、Alembic 和依赖清单；`data/`、`outputs/`、`backups/`、`.ui-test-data/` 均为运行时数据，不属于源码结构。

## Docker 部署

需要 Docker Desktop 或 Docker Engine（含 Compose）。Windows 首次部署直接双击：

```powershell
.\deploy-docker.cmd
```

下载来源集中在 [sources.json](docker/mirrors/sources.json)。部署时优先复用本地 Python、PostgreSQL 和 Caddy 镜像。缺少默认镜像时，脚本并行探测 `registries` 里的仓库，按响应顺序尝试拉取。自定义镜像地址继续生效。

Docker 构建在容器内并行试读安装包或 Debian 签名索引，优先使用最先返回有效样本的源，安装失败自动换源。调整 `pypi`、`debian` 和 `cu124` 数组时保留地址末尾的斜杠。自定义 `LUCIDA_TORCH_INDEX_URL` 会固定使用指定的 PyTorch 索引。

Windows x64 上，备份脚本需要 Python，打包源码还需要 Git。运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\download-tools.ps1` 可下载安装包，加 `-Tool Python` 或 `-Tool Git` 可只下载一个。脚本从 `windows` 下的候选地址择优下载，校验 SHA-256 后保存到 `outputs/installers/`，安装由用户手动执行。更新版本时从 Python 官网和 Git for Windows 的 GitHub Releases 获取相应校验值。

通过 `deploy-docker.cmd` 启动时，脚本默认监听所有网卡的 `18081` 端口，并配置仅允许本地子网访问的 Windows 防火墙规则。首次配置防火墙或端口变化时可能需要 Windows 管理员授权。仅新库初始化数据库密码和加密密钥。脚本会校验 Docker 实际发布的监听地址并等待服务健康。

监听地址是部署契约：局域网 HTTP 必须保持 `IMAGEGEN_BIND_HOST=0.0.0.0`；`127.0.0.1` 只允许显式本机模式或 HTTPS 反向代理的内部 Web。Compose 不会再为缺失的监听变量静默使用回环地址，部署脚本也会在启动后检查实际端口发布结果。

不要手动把 `IMAGEGEN_BIND_HOST` 改成回环地址，也不要绕过部署脚本直接运行 `docker compose up`；如确实只需本机访问，请使用 `-LocalOnly` 明确表达这个例外。

如需仅允许本机访问，可显式启用本机模式：

```powershell
.\deploy-docker.cmd -LocalOnly
```

直接运行 `deploy-docker.ps1` 也默认启用 LAN 模式；`-Lan` 可保留用于明确表达意图，只有显式 `-LocalOnly` 才会切换为 `127.0.0.1`。LAN 模式仍使用明文 HTTP，登录密码和会话 Cookie 可被同网段观察；跨机器或跨网段共享前必须配置 TLS 反向代理，并设置 `COOKIE_SECURE=true`、`TRUST_PROXY_HEADERS=true`。后一个开关只适用于请求必经一个可信反向代理的部署，不能在应用直接暴露时启用。

端口被占用时可从 PowerShell 指定其他端口：

```powershell
.\deploy-docker.ps1 -Port 18082
```

检测到已有数据卷时，部署脚本默认先创建并演练完整备份。数据库已停止时会先单独启动数据库。只做不涉及数据库迁移、配置或数据结构的代码部署时，可用 `-SkipPreDeployBackup` 跳过这一步以缩短停机时间：

```powershell
.\deploy-docker.ps1 -SkipPreDeployBackup
```

本地开发仍使用 `7860`，Docker 对外端口为 `18081`，二者不会冲突。如通过单个 HTTPS 反向代理部署，将 `.env` 中的 `COOKIE_SECURE` 和 `TRUST_PROXY_HEADERS` 都改为 `true`。

项目也提供可选的 Caddy HTTPS profile。内网访问可按 [`docs/https-proxy.md`](docs/https-proxy.md) 设置 `IMAGEGEN_HTTPS_ENABLED=true` 并安装内网根证书；公网域名可留空 `IMAGEGEN_CADDY_TLS`，由 Caddy 自动申请 ACME 证书。启用该 profile 后请使用 HTTPS 地址下载 ZIP，避免 Chrome 的不安全下载拦截。

Compose 默认通过 `deploy-docker` 启用四个服务：

- `migrate`：一次性执行 Alembic 数据库迁移；成功后 Web 才启动。
- `web`：Flask/Gunicorn Web 服务，不再自行执行迁移。
- `worker`：独立队列 Worker，优先执行生图与结算，并独立调度详情页发起的背景透明化候选和 30 天清理。
- `db`：PostgreSQL 17。
- `lucida`：Docker 内 Lucida 抠图服务（默认 CUDA GPU；在图片详情页执行背景透明化时可作为首个模型使用）。

当前架构明确只支持一个 Gunicorn Web 进程和一个 Worker。登录限流与工作站变更互斥是 Web 进程内状态，Worker 则通过数据库租约拒绝第二个活跃实例；不要通过增加 Gunicorn worker 数或复制 Compose 服务进行水平扩容。

数据库与图片分别保存在 `postgres-data`、`imagegen-data` 命名卷。渠道、模型、价格、队列和上下文配置也保存在 PostgreSQL，重建容器不需要重新修改 YAML。服务默认 `restart: unless-stopped`：Docker 引擎恢复后容器会自动恢复。Windows 如需登录后自动恢复服务，请在 Docker Desktop 中启用 `Start Docker Desktop when you sign in`；Linux Docker Engine 设置为系统服务后可在无人登录时随系统启动。

更新时保留原目录的 `.env` 和 `backups`，将源码包解压覆盖后运行 `deploy-docker.cmd`。工程目录迁移后，固定 Compose 项目名会继续使用原有数据库和图片卷。沿用 `SECRET_KEY` 加密的旧部署可以继续将 `CONFIG_ENCRYPTION_KEY` 留空。

服务健康后，脚本会用 Windows 当前账户的 DPAPI 在 `%LOCALAPPDATA%\SnowAIStudio` 下保存加密的 `.env` 副本。仅当文件缺失且 Docker 引擎、项目名、数据库和图片卷都匹配时，才提示输入 `Y` 补回配置。使用自定义项目名时，换目录前请保留原 `COMPOSE_PROJECT_NAME`。如果只找到一个卷或缺少匹配的配置副本，脚本会在停服务前退出。跨机器迁移仍需妥善保管完整备份及其中的 `deployment.env`。

查看日志与更新：

```powershell
docker compose logs -f web worker
docker compose up -d --build
```

备份数据库和原图：

```powershell
py scripts/backup.py
```

命令会先停止 Web 阻断新写入，再等待 Worker 完成在途任务，生成一致的数据库和文件快照。每份备份包含 `database.dump`、`files.tar.gz`、权限收紧的 `deployment.env` 和 SHA-256 `manifest.json`，随后会在临时数据库自动执行一次恢复演练。`deployment.env` 包含解密已保存 API Key 所需的密钥，必须与数据库备份一起离线加密保管；整个备份目录都不要提交到版本库。

可在 `.env` 设置 `IMAGEGEN_BACKUP_MIRROR=E:\\SnowAI-Offsite`，把校验后的副本同步到另一块磁盘或已挂载的异机目录。部署脚本默认安装每天 `03:00` 的 Windows 计划任务；时间、本机保留天数和本机份数分别由 `IMAGEGEN_BACKUP_TIME`、`IMAGEGEN_BACKUP_RETENTION_DAYS`、`IMAGEGEN_BACKUP_MAX_COUNT` 控制，默认保留最近 3 份且按 3 天清理。备份任务还会清理超过 24 小时且没有清单的中断临时目录。部署时会核对已有任务的执行账户、时间和脚本路径。安装或更新时按需请求 Windows 管理员授权，并回读确认。取消授权时服务继续运行，脚本会提示备份任务未确认。计划任务使用 S4U 在无人登录时运行，但不能访问需要交互凭据的网络共享；镜像路径应使用本机磁盘或已挂载且任务账户可访问的目录。手工安装或更新任务可运行：

```powershell
.\scripts\install-backup-task.ps1 -At 03:00
```

只做恢复演练：

```powershell
py scripts/restore.py --backup-dir backups\\20260827-030000 --drill
```

实际恢复会覆盖当前数据库和图片卷，必须使用与备份兼容的代码版本，并显式确认。失败时 Web 与 Worker 保持停止，便于检查后重试：

```powershell
py scripts/restore.py --backup-dir backups\\20260827-030000 --confirm RESTORE
```

默认保留当前 `.env`；只有确认恢复备份中的部署密钥时才额外传入 `--replace-env`。

## 本地运行

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
$env:ADMIN_USERNAME = "admin"
$env:ADMIN_PASSWORD = "至少 6 位密码"
.\start.ps1
```

`start.ps1` 同时启动 Web 与 Worker。首次登录后，在“管理后台 → 渠道与模型”中配置生图与对话 API。

数据库为空时才使用 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 创建首个管理员。系统不开放注册。

## 管理员配置

管理后台支持维护：

- 生图渠道、API 地址与 Key、模型、每张价格、能力、渠道顺序和渠道并发。
- 渠道重试次数、记录保留天数和异常任务恢复时间。
- OpenAI 兼容的对话模型、API 地址与 Key、推理强度、上下文策略和系统提示词。
- 对话备用模型顺序、当前模型重试次数与间隔、首个输出前故障切换模型数和流式预览预约时间。
- 站点标题、用户资料、余额和密码。
- 工作站与素材配额、消息和附件上限、生成数量与 Worker 周期。
- 运行日志与操作审计，可按时间、用户、模型、渠道、错误码和关联 ID 检索。

保存后的配置由 Web 与 Worker 从同一数据库热加载。API Key 使用 `CONFIG_ENCRYPTION_KEY` 加密；未设置时使用 `SECRET_KEY`。这两个值在配置保存后必须保持稳定，浏览器和审计记录都不会收到明文 Key。

对话故障只会按当前模型及其“备用模型名称”的顺序处理；清空并保存该列表后，应用不会切换到其他聊天模型。当前模型重试次数表示首个输出前对当前模型的额外调用次数，设为 `0` 时保持原有行为；每次额外重试默认等待 3 秒。故障切换模型数包含当前模型，设为 `1` 时即使保留备用模型配置也不会切换。

“管理后台 → 日志”记录对话、生图、Worker 和 Web 异常的结构化事件，并为用户侧错误返回可关联的错误 ID。日志只保存响应结构摘要，不保存完整提示词、消息、图片、Authorization 或 API Key；运行日志保留天数可在系统设置中调整，操作审计不随运行日志清理。

`config/channels.yaml` 与 `config/chat_models.yaml` 仅作为首次启动的兼容默认值。数据库中尚未保存管理员配置时，应用才读取它们和对应环境变量；日常运维不需要直接修改配置文件。

对话模型配置升级到 v2 时会删除旧版数据库配置和工作站保存的旧模型选择；如 API Key 仅保存在旧配置中，升级后需在管理后台重新填写。

数据库连接、监听端口、存储路径、会话密钥和配置加密密钥属于启动与安全参数，由部署脚本和环境变量管理，不在 Web 后台开放修改。

当前默认生图配置：

| 渠道（列表顺序即自动调度顺序） | 模型 | 单价 | 渠道并发 |
|---|---|---:|---:|
| 刀哥的 | `gpt-image-2` | ¥0.0600/张 | 2（待上游余额/频控恢复后复测） |
| lucen | `img2` (`gpt-image-2`)；`img2.5` (`gpt-image-2.5-flare`) | ¥0.0800/张 | 4 |

用户提交时选择刀哥的或 lucen，并可在 lucen 渠道中选择 `img2` 或 `img2.5`；所有生图请求统一进入队列，Worker 仅按目标渠道的 `max_concurrency` 分配执行槽位。同一账户不设生图并发或排队上限；所选渠道满载时继续排队，不会占用另一渠道。旧 API `channel_id` 为空时才按渠道列表顺序自动调度，每张图片会记录实际使用的渠道，管理员可在生成记录、尝试记录和运行日志中查看。

明确选择渠道的任务在上游限流或可恢复错误后不会跨渠道重试；`channel_id` 为空的兼容自动调度请求才会排除失败渠道并重新入队，默认最多尝试 2 个渠道。渠道在 120 秒内连续失败 3 次后熔断 300 秒，恢复时默认只允许 1 个探测任务；这些参数均可由管理员调整。自动重试期间保留最高候选价格的预占，最终仅按成功渠道的实际价格扣费；全部失败或取消时释放预占。仅明确建连超时会在原渠道使用相同幂等键重连，默认最多 5 次。等待响应超时（含 HTTP 408、504、524）或连接中断时，任务标记为结果未知，停止自动重发并释放预占。图片下载失败最多额外尝试一次 GET。

渠道不再维护尺寸白名单。GPT Image 2 请求可使用 `auto` 或自定义 `宽x高`；自定义宽高必须为 16 的倍数，比例在 1:3～3:1、总像素在 655,360～8,294,400、单边不超过 3840。历史工作站若保存了不符合规则的尺寸，下一次加载或更新时改为 `auto`；历史任务仍保留原请求值。返回图片的实际尺寸由上游决定并记录。

GPT Image 2 系列可直接生成透明 PNG/WebP；`gpt-image-2` 的原生透明背景仍是官方 Preview，`gpt-image-2.5-*` 在官方文档中列为支持透明/不透明背景，工作站会随模型显示对应提示。上游返回有效图片但没有真实 Alpha 时，仍按成功保存并展示，可在图片详情中使用“背景透明化”继续抠图。编辑接口每次最多传 16 张输入图。生图质量默认 `auto`；GPT Image 2 可选 `low`、`medium`、`high`，GPT Image 2.5 额外可选 `xhigh`、`max`，服务端会拒绝模型不兼容的扩展档位。内容审核默认 `auto`，工作站对 GPT Image 2 系列提供 `low`，但仍受上游内容政策约束。生图请求的 `user` 字段由服务端用部署密钥、站内用户 ID 和实际渠道 ID 生成匿名 HMAC；不同渠道看到不同标识，不发送用户名、邮箱或 IP。部署密钥变化会改变该标识。渠道配置默认发送该可选字段；如果兼容代理拒绝未知字段，可在管理后台按渠道关闭“发送匿名 user 标识”。

### 渠道分辨率实测

2026-08-28 使用同一模型 `gpt-image-2`、质量 `low`、单张 PNG、无垫图，分别请求以下尺寸，并检查返回 PNG 的实际像素：

| 请求尺寸 | 刀哥 | Lucen |
|---|---|---|
| `1024x1024` | HTTP 成功，实际 `1254x1254` | 成功，实际 `1024x1024` |
| `1536x1024` | HTTP 成功，实际 `1254x1254` | 成功，实际 `1536x1024` |
| `1024x1536` | HTTP 502 | 成功，实际 `1024x1536` |
| `1280x720` | HTTP 成功，实际 `1254x1254` | 成功，实际 `1280x720` |
| `1920x1080` | HTTP 500（约 322 秒） | 成功，实际 `1920x1080` |

这次探测表明：Lucen 在这五档请求中按原尺寸返回；刀哥目前不能可靠支持任意请求分辨率，成功响应也可能统一返回 `1254x1254`，部分尺寸还会失败。结果是当时的历史实测，不是当前可提交尺寸清单；其中 `1920x1080` 已不符合现行的 16 倍数规则。余额、频控和上游版本变化后需要重新验证。

## 并发实测

2026-07-14 使用 `gpt-image-2`、`1024x1024`、`low`、PNG 测试 Lucen：

| 并发 | 请求数 | 成功 | 总耗时 |
|---:|---:|---:|---:|
| 1 | 1 | 1 | 32.0 秒 |
| 2 | 4 | 4 | 62.3 秒 |
| 3 | 6 | 6 | 62.2 秒 |
| 4 | 8 | 8 | 66.8 秒 |
| 6 | 12 | 12 | 88.0 秒 |
| 8 | 16 | 16 | 97.0 秒 |

并发 8 仍为 `16/16` 成功，但并发 6 起长尾明显，因此生产默认取 4。刀哥的渠道复测时单请求即返回“请求过于频繁或余额不足”，暂不能据此判断上限，默认并发 2 属于保守值。

## 验证

```powershell
.\.venv\Scripts\python.exe -m compileall -q imagegen app.py run_worker.py
.\.venv\Scripts\ruff.exe check .
.\.venv\Scripts\ruff.exe format --check imagegen tests app.py run_worker.py migrations scripts
.\.venv\Scripts\python.exe -m pytest -q
.\.venv\Scripts\pip-audit.exe -r requirements.txt
```

测试覆盖账户与余额、工作站上限、聊天时间/耗时、附件隔离、AI 模板筛选、提示词一致性门槛、阶段与生图质量解耦、活动任务保护、批量预占、取消退款、成功/失败结算、配置加密与版本冲突、热刷新和 30 天清理。领域划分、测试基类、fixture 和新增用例原则见 `tests/README.md`。
