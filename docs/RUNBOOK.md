# AIO Agent 运行手册

面向运维与故障处理。安全模型与设计理由见 [架构与安全边界](ARCHITECTURE.md)。

## 1. 服务组成

当前部署（2026-10-02）在当前 Mac 以 Docker Compose 运行界面与控制层，沙箱层及全部用户沙箱
在 Intel Mac `old-mb` 上运行。`var/runtime.env` 里 `PA_DEPLOY=compose`，当前机设置在
`var/deploy/aio.env` 与 `var/deploy/control.env`；节点配置与迁移回退见 [Intel 远程沙箱部署](REMOTE-SANDBOX-MAC.md)。

| 组件 | 说明 | 入口 |
| --- | --- | --- |
| workspace launcher | 统一服务管理（launchd 下的守护会在几秒内拉起被停掉的服务） | `/Users/mengxiao/workspace/tools/start.sh start\|restart\|stop\|status personal-agent` |
| 项目守护 `bin/serve` | 运行 `deploy/aio.mjs run`（校验镜像 → `compose up -d --wait` → 跟随日志，SIGTERM 时 `compose stop`）+ 专用 tunnel | `projects/personal-agent/bin/serve` |
| 界面层 `aio-ui-1` | 控制台静态文件 + `/api` 原样转给控制层 | `127.0.0.1:4891`（主站入口） |
| 控制层 `aio-control-1` | API、SSE、伴随站代理、成员网关；数据在当前机卷 `aio-control-data`；无 Docker 访问；控制面 Codex 登录开启，支持分配 GPT 的成员 | `127.0.0.1:4892`（伴随站入口）、网关 `127.0.0.1:4902` |
| 沙箱层 `ai.aio.sandboxd` | old-mb 上的 Node/launchd 服务，持有该机 Docker 访问 | 本机 `127.0.0.1:4894`，经 Tailscale Serve 提供 `100.80.219.88:4894` |
| 专用 tunnel | 主站 → 4891，伴随站与旧域名 → 4892 | `var/cloudflared/config.yml` |
| 沙箱容器 | old-mb 上的 AIO 1.11.0 amd64，现有四个用户各 4 GiB 上限，重启策略 `unless-stopped`，不是 compose 服务 | `personal-agent-sandbox`（节点 loopback 18081）、`aio-user-<散列>` |

PID 在 `.pids/personal-agent.pid`（即 `bin/serve`）。日志：`.logs/personal-agent.log`（守护）、
`var/logs/personal-agent.log`（三层容器的合并日志流）、`docker logs aio-control-1` 等。
下文的 `docker exec personal-agent-sandbox ...` 等用户容器命令须在 old-mb 执行；控制面命令仍在当前机执行。

`PA_DEPLOY=host`（默认）是不用镜像的另一种运行方式：`bin/serve` 起三个宿主进程（sandboxd :4894、控制层 :4892、
界面层 :4891），数据在 `var/`，节点令牌 `var/sandbox-node.env` 自动生成。

## 2. 日常操作

```bash
# 状态（只读 pidfile；running 不代表被守护，见下方“崩溃恢复验证”）
/Users/mengxiao/workspace/tools/start.sh status personal-agent

# 定点重启本服务（不要重载全局 supervisor）
/Users/mengxiao/workspace/tools/start.sh restart personal-agent

# 停止
/Users/mengxiao/workspace/tools/start.sh stop personal-agent

# 健康：ready 需要 dependenciesReady && servicesReady && agentReady 同时为真；compatible = 能驱动沙箱节点
curl -s http://127.0.0.1:4892/healthz
# {"ok":true,"dependenciesReady":true,"servicesReady":true,"agentReady":true,"ready":true,"compatible":true,...}
curl -s http://127.0.0.1:4891/healthz       # 界面层：控制层提供它需要的 API 版本
cd projects/personal-agent && AIO_ENV_FILE=var/deploy/aio.env node deploy/aio.mjs ps

# 公网两处入口
curl -s -o /dev/null -w '%{http_code}\n' https://agent.clawpage.ai/                 # 200 登录页
curl -s -o /dev/null -w '%{http_code}\n' https://agent-workspace.clawpage.ai/terminal  # 401（未登录）
```

`ready` 的语义：`dependenciesReady` = 沙箱健康 + 宿主机 Codex 登录有效 + 原生表面
（terminal / code-server / Jupyter）可达；`servicesReady` = 三个表面都返回 <500；
`agentReady` = 沙箱内 Codex 会话已建立。详细分解在登录后的 `/api/status`（含 `sandbox.surfaces`）。

## 3. 构建与升级

```bash
cd projects/personal-agent
npm run typecheck && npm test
npm run build                      # host 模式需要；bin/serve 会拒绝启动早于 src 的 dist
node deploy/aio.mjs build          # compose 模式：重建三个镜像（只改了某层时可只建那层）
AIO_ENV_FILE=var/deploy/aio.env node deploy/aio.mjs check
AIO_ENV_FILE=var/deploy/aio.env node deploy/aio.mjs busy --wait 1200   # 等到没有重启会打断的工作（最多 20 分钟），见下方「控制面重启」
/Users/mengxiao/workspace/tools/start.sh restart personal-agent   # 自动先跑上面的 busy：有会被打断的工作就拒绝重启；确需打断用 FORCE=1
# 只改了界面（含移动端，App 加载的就是这个界面）时不用等任务结束：只换 ui 容器，控制面不重启
AIO_ENV_FILE=var/deploy/aio.env node deploy/aio.mjs build ui && AIO_ENV_FILE=var/deploy/aio.env node deploy/aio.mjs refresh ui
# npm run smoke 默认只打本地；当前部署要对公网冒烟必须显式给出两个 origin：
PA_PRIMARY_ORIGIN=https://agent.clawpage.ai \
PA_COMPANION_ORIGIN=https://agent-workspace.clawpage.ai npm run smoke
```

### 控制面重启（不必等空闲）

沙箱里的 `codex app-server` 跑在常驻桥接（`src/control/codex/appServerBridge.ts`）下：控制面经 `docker exec -i`
只连到桥接的 unix socket（沙箱内 `/tmp/aio-codex-bridge.sock`，Codex 的 stderr 在 `/tmp/aio-codex-bridge.sock.log`），
重启控制面只断开这条连接，Codex 和它的轮次照常跑。新控制面启动时把执行中的 Codex 轮次重新接上（不再标成 `unknown`），
桥接把上一个控制面没确认的通知与未答复的请求重放一遍；桥接没了（沙箱重启过）或日志溢出丢了消息时，才照旧标 `unknown`、由任务续跑。
重启窗口里沙箱调网关（模型、工具）连不上：节点上的转发（`src/sandbox/relay.ts`）对未送达的请求每 0.5 秒重试、最多 60 秒；
控制面的网关端口启动即监听（Docker 对已发布但进程没在听的端口是接受后重置连接，转发不会重试），每个账号的令牌在监听之前就已登记，请求立即处理，不等其他账号的沙箱：Codex 等工具启动最多 30 秒，等久了那个会话会丢掉全部平台工具。
控制面不在时它前面的 Tailscale Serve 自己回 502：网关自己的每个回答都带 `x-aio-gateway` 头，没带这个头的 502–504 对模型调用（`/u/<账号>/…`）同样按未送达重试；
工具调用不重发（代理的 502 可能是网关已经收到）。重启时正在流式返回的模型回答，转发会立刻断开给沙箱，Codex 马上重连、落到重启后的网关上；
以前转发让这条流挂着，Codex 要等满 300 秒空闲超时才重连（2026-11-29 一次部署让一个成员任务白等了 5 分钟）。

已打开的会话一直用它开始时拿到的网关工具地址，控制面重启也不变。所以轮换数据目录里的 `*-token`（如 `env-token`）后，控制面在每条消息开始前发现地址变了，
会在空闲时重启沙箱里的 Codex，旧会话随即用上新地址（2026-12-25 轮换 `env-token` 后，owner 的旧会话操作手机一直 403）。
轮换后要在一个**旧会话**里实际调一次该工具验收，只看新会话不够。

因此 `aio.mjs busy` 只拦重启真会打断的：排队中的轮次、Claude Code 上或还没拿到 Codex 轮次 ID 的轮次、正在停止或追加补充的任务；
派单中、等待中的任务重启后自己接着来，也不拦。轮次是否在桥接下跑，看它的 `turn.codex_started` 事件里 `bridged: true`。

- **首次上线**：已在跑的旧 app-server 不在桥接下，第一次部署带桥接的控制面仍要等空闲（`busy` 会照旧拦住）。之后每个沙箱的 Codex 都在桥接下启动。
- **换 Codex 版本或启动参数**：桥接记着启动时的参数指纹；新控制面接上指纹不同的旧 app-server 时继续用它跑完手头的轮次，等没有轮次时自动换新的。
- **改了 `src/sandbox/`（sandboxd，含上面的转发）**：重启 sandboxd 会断开 `docker exec` 连接，但桥接下的 Codex 不受影响；控制面在连接断开后最多 60 秒内每秒重新接一次，sandboxd 回来就接上，执行中的轮次不标 `unknown`。
- **关掉**：`PA_CODEX_BRIDGE=0` 回到每个控制面直连自己的 app-server（重启即打断执行中的轮次）。

### 沙箱 Codex CLI 版本

与镜像分开固定：模型可用性由 CLI 版本决定，固定镜像里的旧 CLI
（`codex-cli 0.139.0`）无法运行 `gpt-6-sol`。因此控制面不调用 `PATH` 上的 `codex`，而是调用持久卷里的
固定版本：

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `PA_SANDBOX_CODEX_VERSION` | `0.177.4` | 固定版本；安装前缀与二进制路径都由它推导，不会与路径不一致 |
| `PA_DEFAULT_MODEL` | `gpt-6-sol` | 新会话与旧会话后续轮次的默认模型；`/api/models` 也以它标记默认项 |
| `PA_TITLE_MODEL` | `gpt-6.2-sol` | 主会话派单器（Codex 执行器时）的临时线程模型，Sol 6.2 / Luna 为 low、90 秒；其他模型 high；满载时 Sol 与 Luna 互为备用、只重试一次；变量名沿用旧称 |

- 二进制路径：`/home/gem/.codex/tools/codex-<版本>/node_modules/.bin/codex`（在 `personal-agent-codex` 卷内）。
  核实版本后再把它链接到 `/opt/gem/bin/codex`（登录 shell 的 PATH 首位、排在镜像自带旧版之前），
  这样智能体在沙箱里执行 `codex --version` 看到的就是实际运行它的版本；链接在容器层，每次接管时重做。
- 每次接管容器时控制面会核实版本；缺失或版本不符时用
  `npm install --prefix <前缀> @openai/codex@<版本>` 以 `gem` 用户补齐，不改动固定镜像。
  补齐失败会明确报错并保持 `/healthz.ready=false`，**不会**静默回退到镜像里的旧 CLI。
- 升级步骤：改 `PA_SANDBOX_CODEX_VERSION`（写 `var/runtime.env`）→ `npm run build` → 定点重启服务。
  先用独立 `CODEX_HOME` 验证 `model/list` 与一次真实 turn，再让生产使用；旧版本目录保留，
  把版本改回去即可回退。
- 默认模型迁移：服务启动时若 `meta.model_default_migration_v1` 不存在，会把仍为旧默认
  `model='gpt-5.5'` 的会话改为 `PA_DEFAULT_MODEL`（只改 `model` 列，不动历史消息与线程），
  并写入该 meta 键。迁移只跑一次，之后用户手动选择 5.5 不会被重置。风险场景（需恢复旧默认）：
  删掉该 meta 行并重启会再跑一次，会同时把用户手动选择的 5.5 一起改掉，只在明确需要时使用。

### 沙箱文档工具

用于会话预览与智能体创建、转换文档。
工具装在**持久工具目录** `/home/gem/.codex/tools/aio-doc`（不在镜像里，卷保留即保留），
分两层：root 只做系统包与目录权限，gem 用户建 venv 并安装 Python 库。

**每个沙箱（owner 与全部成员）自带这套工具**：容器每次启动（服务重启接管、休眠唤醒、新账号首次创建、
容器重建）后，控制面在后台做一次就绪检查，缺什么装什么，不需要任何人点按钮；已就绪的沙箱只多一次检查。
新环境第一次安装约一两分钟，期间聊天和任务照常，日志里是 `document tools missing; installing` →
`document tools installed`，失败是 `document tools not installed`（常见原因是沙箱没有网络出口）。
文档 skill（`aio-documents`）同时写入 Codex 与 Claude Code 两个执行器的 skill 目录。

owner 仍可在工作区「文件」页底部展开「文档处理」点「安装/修复」手动重试；它与后台安装共用同一次执行，
不会同时跑两个 apt。

也可以在**项目根目录**手工执行等价的两步（`cd` 到本仓库根再运行）：

```bash
# 只读就绪检查（不改任何东西）
docker exec -u gem personal-agent-sandbox \
  bash /home/gem/.codex/tools/aio-doc/scripts/provision.sh check /home/gem/.codex/tools/aio-doc

# root 层：apt 装 libreoffice / poppler-utils / 中文字体 / python3-venv。
# root 脚本必须以受信任的 stdin 传入当前源码仓的内容，绝不执行 gem 可写的沙箱内脚本
# （否则被入侵的 gem 账号就能改变 root 执行的东西）。故用 `bash -s -- <tool_dir> gem`
# 加 `docker exec -i` 重定向；注意在项目根目录执行：
docker exec -i -u root personal-agent-sandbox \
  bash -s -- /home/gem/.codex/tools/aio-doc gem \
  < src/control/documents/scripts/install-root.sh

# 用户层：venv + python-docx/openpyxl/python-pptx/pypdf/reportlab（gem 自己的脚本，可读路径执行）
docker exec -u gem personal-agent-sandbox \
  bash /home/gem/.codex/tools/aio-doc/scripts/provision.sh install /home/gem/.codex/tools/aio-doc
```

两步都幂等、可重复执行；已就绪时走 fast path，只刷新 CLI，不跑 apt/pip。

- 控制面每次启动会**非阻塞**同步一次工具脚本（含 `src/control/documents/scripts/aio-doc`，发布到沙箱的 `tools/aio-doc/bin/aio-doc`），只做 digest 比对
  与写文件，不跑 apt/pip，不会拖慢聊天启动；失败只记日志。
- **重建/换新沙箱后系统包要重装**：venv 在持久卷里会保留，但 apt 系统包（LibreOffice、
  poppler、字体）属于容器层，随容器重建消失，需重新执行上面的 root 层安装，再跑一次就绪检查。
- 智能体侧的用法说明写在沙箱内 `/home/gem/.codex/skills/aio-documents/SKILL.md` 与
  `/home/gem/.codex/tools/aio-doc/bin/aio-doc --help`（未加 PATH，用绝对路径）；技能文件由控制面在每次沙箱启动时写入；AGENTS.md 只更新带标记的系统管理段，「我的补充」不动。
- 转换在独立 LibreOffice profile 下运行（禁宏、不自动更新外链、限制时长/页数/并发），
  输出为新文件，不覆盖原件；不做 100% 保真承诺（字体与 LO 复杂特性可能有差异）。

### 沙箱镜像升级

单独任务，需人工确认。

1. 记录当前镜像与 digest。
2. `docker pull` 目标版本，在**临时容器名**下验证 `/health`、`code-server`、`jupyter`、`vnc`、`aio browser`。
3. 更新 `PA_SANDBOX_IMAGE`（写入 `var/runtime.env`）。
4. 停掉本服务、删除旧容器（三个命名卷保留），再 `/Users/mengxiao/workspace/tools/start.sh start personal-agent`，由控制面按新镜像重建。
5. 复验 `npm run smoke` 与一次真实浏览器 / 文件任务。
6. 更新 [配置参考](CONFIGURATION.md) 与本文档中的版本号。

### 手机（Mac App）

手机只经 Mac App 接入（任何账号，owner 也一样；`docs/FEATURES.md`“手机”）：手机用 USB 接在装了 App 的 Mac 上并允许 USB 调试，
在 App 的工作区「手机」里点「连接这台 Mac 的手机」。控制面不再运行宿主手机桥接，也没有相关配置。

- 看连接：`docker logs aio-control-1 2>&1 | grep device-link`（`device link online/offline`，`refused` 是令牌不对或已移除）。
- Mac 上：组件与令牌在 `~/Library/Application Support/ai.clawpage.agent/`；删掉其中 `phone/` 会在下次连接时重装。
- 中文输入：在 Mac 上用 App 装好的 Node 运行 `PA_PHONE_DIR=<上述目录>/phone <上述目录>/phone/node-*/bin/node <上述目录>/phone/mobile-mcp/phone-bridge.mjs devicekit`，
  把 devicekit 装到手机上。
- Mac 终端（`aio_mac_native` 的 read/write/edit/bash）：在那台 Mac 的 App 里，工作区「Mac 终端」打开「允许 AI 使用这台 Mac 的终端」，需要 Mac 上有 tmux（`brew install tmux`）。
  旁观或排查：`tmux -L aio-agent ls`、`tmux -L aio-agent attach -t aio-<执行会话>`；会话文件在 `$TMPDIR/aio-mac-shell/`。关掉开关或退出 App 会结束全部会话。

### 语音键盘（配件说话，Mac 光标处输入）

键盘桥是一个后台小 App「AIO Keyboard」（`bin/keyboard-bridge/main.swift`，无 Dock 图标），macOS 的辅助功能权限只授予它。首次或改了 Swift 源码后：

```bash
cd projects/personal-agent
node bin/keyboard-bridge.mjs setup     # swiftc 编译到 var/keyboard/AIO Keyboard.app（ad-hoc 签名），生成 ~/.config/aio-agent/keyboard-bridge.env
```

启用：`var/runtime.env` 加 `PA_KEYBOARD_BRIDGE=1`；`var/deploy/control.env` 加 `PA_KEYBOARD_BRIDGE_URL=http://host.docker.internal:4904`；
`var/deploy/aio.env` 加 `AIO_SECRET_KEYBOARD_BRIDGE=<上述 env 文件绝对路径>`；然后 `tools/start.sh restart personal-agent`
（日志 `var/logs/personal-agent-keyboard.log`）。第一次说话时 macOS 弹窗，到「系统设置 › 隐私与安全性 › 辅助功能」打开 AIO Keyboard；
重新编译会改变签名，需要先把旧条目删掉再授权一次。验收：

```bash
T=$(sed -n 's/^KEYBOARD_BRIDGE_TOKEN=//p' ~/.config/aio-agent/keyboard-bridge.env)
curl -s -H "authorization: Bearer $T" http://127.0.0.1:4904/status    # {"trusted":true}
```

停用：删去 `PA_KEYBOARD_BRIDGE_URL` 并重启（键盘桥退出时会让 App 一起退出）。

### 朗读服务（aio_tts）

所有账号的朗读工具共用 old-mb 上的一台语音服务（`docs/FEATURES.md`「朗读」）：Qwen3-TTS 12Hz 0.6B CustomVoice，纯 C 引擎
`gabriele-mastrapasqua/qwen3-tts`（钉在 `ef339be`，AVX2 构建），`--int8 -j 6 --serve 4911`，launchd 标签 `com.workspace.qwen3-tts`，
目录 `~/workspace/projects/qwen3-tts`（`src/` 源码与二进制、`models/qwen3-tts-0.6b/` 约 2.4 GB、`var/server.log`）。

- 部署或升级：本机运行 `deploy/tts/deploy.sh`（默认 `max@100.80.219.88`；改钉住的提交就改脚本里的 `rev`），会编译、补下载模型、重写 plist 并重启。
- 启用：`var/deploy/control.env` 加 `PA_TTS_URL=http://100.80.219.88:4911/v1/tts`（old-mb 的 tailnet 地址，不用会变的局域网地址），重建并重启控制面；新开的执行会话获得 `aio_tts`。
- 看状态：`curl -s http://100.80.219.88:4911/v1/health`（`num_requests_running`、`timed_out` 等计数）；控制面日志
  `docker logs aio-control-1 2>&1 | grep tts-tool`（`speech made` 含字数、分段、等候与耗时，`speech failed` 是失败）。
- 实测（2026-10-21，经局域网）：4 秒音频 6.6 秒、27 秒音频 39 秒，RTF 约 1.45；用 X-ASR 回听，中英混读、小数、百分号都读对。
- 服务监听所有网卡、没有鉴权（同 `:4910`），只在家庭网络与 tailnet 内可达；沙箱不直接调用它。

### 配音工作室（aio_voice）

只给名单内账号的高质量语音（`docs/FEATURES.md`「配音工作室」）：Qwen3-TTS 1.7B（VoiceDesign 与 Base，8 位量化），跑在这台 Mac 的 GPU 上，由 `bin/serve` 看护 `deploy/voice-studio/server.py`（127.0.0.1:4905）。

- 安装：`deploy/voice-studio/setup.sh`（装进 `var/voice-studio`，约 6.5 GB：两个模型 6.2 GB 加 Python 包；生成 `~/.config/aio-agent/voice-studio.env`）。
- 启用：`var/runtime.env` 加 `PA_VOICE_STUDIO=1` 并重启 `bin/serve`；`var/deploy/aio.env` 加 `AIO_SECRET_VOICE_STUDIO=<上面的 env 文件>`；
  `var/deploy/control.env` 加 `PA_VOICE_STUDIO_URL=http://host.docker.internal:4905` 与 `PA_VOICE_STUDIO_ACCOUNTS=owner,cr`，刷新控制面。
- 看状态：`var/logs/personal-agent-voice.log`（`model loaded`、`speech made`、`model unloaded`，不含文本）；控制面 `docker logs aio-control-1 2>&1 | grep voice-studio`。
- 占用：说话时约 4 至 7 GB 内存（同时只载入一个模型），闲置 5 分钟释放；空转只有一个小的 Python 进程。
- 停用（回退）：删去 `PA_VOICE_STUDIO_URL` 并刷新控制面，两个账号即回到 `aio_tts`；存过的音色留在账号数据目录里。

## 4. 账号与凭据

创建受信任普通成员（构建后，使用同一生产环境配置）：

```bash
node --env-file=var/runtime.env bin/create-user.mjs <username>           # host 模式
docker exec aio-control-1 node bin/create-user.mjs <username>          # compose 模式（密码写在卷内 /data/user-secrets/）
```

账号固定 member，随机密码只写 `var/user-secrets/<username>.txt`（0600）；重复执行拒绝覆盖。
也可凭 owner 在配置页「邀请码」生成的一次性邀请码在 `/register` 自助注册（同样只建 member）；注册页提示的申请邮箱来自 `PA_INVITE_EMAIL`（当前部署写在 `var/deploy/control.env`，为 invitation@clawpage.ai）。两种方式都不改变 owner 密码与会话。member 默认 `gpt-6.3-astra` / high，经成员模型网关使用控制面的 ChatGPT 登录，因此上线前需确认控制面已 `codex-login` 且 `AIO_HOST_CODEX=on`。
member 首次访问或服务启动时创建独立 `aio-user-<散列>` 容器及三卷，数据存在控制层数据目录的 `users/<散列>/`；owner 原卷保留。
每个 member 还有自己的网络 `aio-user-<散列>`（停着的沙箱也保留它），节点 sandboxd 从 `10.213.0.0/16` 里挑一个空闲的 /24 建（`src/sandbox/driver.ts`，最多 256 个）。不用 Docker 默认地址池：它总共只够约 31 个网络，2026-11-22 曾被占满，新账号建不出沙箱，只看到「独立环境暂不可用」。控制面日志 `member runtime unavailable` 会写明原因。
每个账号的工作区在自己的域名 `aw-<散列>.clawpage.ai`（`var/deploy/control.env` 的 `PA_WORKSPACE_ACCOUNT_HOSTS=aw-*.clawpage.ai`），新账号无需新增 DNS/TLS/tunnel：`*.clawpage.ai` 的通配解析与证书已有，流量经 `tools/linode-local` 的 tunnel 与 nginx（`nginx.conf` 里 `aw-` 的 server 块）转到 4892，所以那套 compose 停了工作区就打不开（控制台与分享页不受影响）。域名与会话账号不符时 401，不会回退 owner 工作区。`agent-workspace.clawpage.ai` 只提供公开分享页，旧的 `/u/<用户名>/` 工作区链接跳到新域名。回退：删掉该变量并重启控制面，界面不用动。
成员模型网关只接受各成员分配模型的请求：`gpt-6.3-astra` 成员的无状态 Responses（另允许定时任务的 `gpt-6.1-terra` 与知识库管家的 `gpt-6.2-sol`）、Claude 成员的 Messages，其余一律拒绝（默认端口 4902，控制面的 ChatGPT 登录与 owner 的 Claude 凭据只在宿主侧附加；成员自带的 API key 同样只在宿主侧附加，加密存中央数据库 `model_keys`，加密密钥 `model-keys-key` 在同一数据目录，两者须一起备份，丢了密钥只能请成员重新填写），凭据按账号存放 `var/users/<散列>/model-token`，不可公开。网络守卫镜像 `aio-agent-network-guard:1` 从固定沙箱镜像构建，独立只读运行并只授予 NET_ADMIN。
运行验收必须包括：两个账号的同名文件互不可见；任务/HTTP/WS 指向各自容器；成员不能 TCP 连接 owner 容器与宿主私网服务；成员卷没有 owner auth.json/记忆；成员无法读取 owner 历史响应。


- owner 密码：`var/owner-secret.txt`（0600，明文，方便本人查看；git 忽略；从不写日志；compose 模式下卷内
  `/data/owner-secret.txt` 是生效的那份）。**不要**删除或重置已运行实例的密码。compose 模式确需轮换：在
  `var/deploy/control.env` 临时加 `PA_OWNER_PASSWORD_RESET=1`，重启一次，看到 “owner password rotated” 后删掉这行
  再重启，并用 `docker exec aio-control-1 cat /data/owner-secret.txt` 更新 `var/owner-secret.txt`。host 模式轮换：
  ```bash
  /Users/mengxiao/workspace/tools/start.sh stop personal-agent                       # 必须先停，避免第二个进程争用端口与数据库
  cd /Users/mengxiao/workspace/projects/personal-agent     # 用绝对路径，避免相对路径找不到 start.sh
  PA_OWNER_PASSWORD_RESET=1 node dist/control/index.js      # 生成新密码、覆盖 secret 文件并吊销全部旧会话
  # 看到 “owner password rotated” 后 Ctrl-C 结束
  /Users/mengxiao/workspace/tools/start.sh start personal-agent
  ```
  轮换会同时撤销所有已登录会话，旧密码与旧 cookie 立即失效。
- 普通成员密码（`bin/create-user.mjs` 建的账号，密码在卷内 `/data/user-secrets/<用户名>.txt`）：
  `docker exec aio-control-1 node bin/reset-user-password.mjs <用户名>` 生成新密码、替换该文件，只登出这个账号的会话，
  不打印密码；其他账号与 owner 不受影响（owner 仍用上面的 `PA_OWNER_PASSWORD_RESET`）。之后用
  `docker exec aio-control-1 cat /data/user-secrets/<用户名>.txt > var/user-secrets/<用户名>.txt` 更新本机副本，不要输出到终端。
- 停用违规成员：`docker exec aio-control-1 node bin/suspend-user.mjs <用户名>`，登录与公开页立即失效；
  再按 `node deploy/aio.mjs busy` 挑空闲时重启控制面，让已加载的任务与定时任务停下，最后停掉它的沙箱容器 `aio-user-<namespace>`。
  恢复用 `--lift` 再重启。不删除任何数据；要删除账号走 `docs/play-console.md`「处理账号删除」。
- host 模式下沙箱 Codex 登录由 Mac 上已有 `codex login` 提供；失效时 `/healthz.ready=false`，
  控制台顶部显示明确提示，恢复方式是在 Mac 上重新 `codex login`，无需改配置。compose 模式使用控制面自己的登录
  （`deploy/aio.mjs codex-login`，存于卷内 `/data/codex-home`，`AIO_HOST_CODEX=on`），状态用 `codex-login status` 查看；
  不要把 Mac 的 `~/.codex` 挂进容器。owner 的 Claude Code 凭据（`~/.config/aio-agent/claude-code.env`）只读挂载进控制层。
- compose 模式的凭据都是只读挂载的原文件（`var/deploy/aio.env` 的 `AIO_SECRET_*`），镜像里不含密钥。
- tunnel 凭据：`var/cloudflared/credentials.json`（0600）。不要复制到别处或提交。

### 给账号发客服卡片

修复说明、重做的文件等需要直接送到某个账号主会话时（界面见 [功能说明](FEATURES.md#客服卡片)），在本机执行，正文 Markdown 从标准输入读：

```bash
docker exec -i aio-control-1 node bin/support-card.mjs <账号> --title "<标题>" --id <幂等键> < message.md   # compose 模式
node --env-file=var/runtime.env bin/support-card.mjs <账号> --title "<标题>" --id <幂等键> < message.md    # host 模式
```

- 输出 JSON：`taskId`、`duplicate`（同一 `--id` 已发过时为 true，不会再发一张）、`pushed`（收到通知的设备数）；`--no-push` 不发通知。
- 要附图片或文件，先把文件放进**该账号自己的**工作区（例如 `tasks/<目录>/`，成员在其 `aio-user-<散列>` 容器的 `/home/gem/workspace` 下），
  正文里写 `![说明](/home/gem/workspace/tasks/<目录>/<文件>.png)`；别的账号工作区里的文件不会显示。
- 卡片直接写进该账号的运行库（owner 为根库，成员为 `users/<散列>/agent.sqlite`），主会话下次轮询（约 2.5 秒）即出现；账号从未登录过时没有运行库，命令会拒绝。

## 5. Tunnel 与 DNS

- 专用 tunnel 名 `personal-agent`，ID `384645fd-a428-4df6-a84b-e392c6e0df2d`；
  配置 `var/cloudflared/config.yml`，ingress 列出两个正式 hostname，另保留旧主站的跳转入口，最后一条默认 404。
- 正式入口为 `agent.clawpage.ai`，工作区为 `agent-workspace.clawpage.ai`。设置
  `PA_LEGACY_PRIMARY_HOST=agent.zymx.tech` 后，旧入口仅跳转新主站，不接受 API 写入。
  域名变更后需在新域名重新登录一次，沿用既有账号密码与数据。
- DNS 只有两条记录，由有界脚本维护：
  ```bash
  python3 bin/dns-agent.py check    # 只读，逐条核对类型/目标/proxied
  python3 bin/dns-agent.py create   # 缺失才创建；已指向别处会拒绝覆盖并打印
  ```
  **不要**运行 `tools/linode-local/dns.py` 的 plan/apply/rollback（不属于本项目）。

## 6. 故障处理

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `bin/serve` 拒绝启动并提示 dist 过期 | 改了 `src/control`、`src/sandbox` 或 `src/common` 没重新构建 | `npm run build:server` 后再启动 |
| `/healthz.ready=false` 且 `servicesReady=false` | 沙箱内某程序未运行 | `docker exec personal-agent-sandbox supervisorctl status`；对失败程序单独 `supervisorctl start <prog>`，**不要** `supervisorctl restart all` |
| code-server 反复 `EACCES mkdir '/home/gem/.config/code-server'` | 挂载卷导致 `/home/gem/.config` 变为 root 属主 | 控制面启动时会修正属主；手工修：`docker exec -u root personal-agent-sandbox chown -R 1000:1000 /home/gem/.config /home/gem/.local/share/code-server` 然后只 `supervisorctl start code-server` |
| 终端/VNC/Jupyter 502 | 沙箱未就绪或刚被重启 | 看 `/healthz` 与容器状态；控制面每 30 s 自动重试接管容器与 Codex |
| 智能体不回话、`agentReady=false` | Codex 登录失效 | host 模式在 Mac 上 `codex login`；compose 模式 `AIO_ENV_FILE=var/deploy/aio.env node deploy/aio.mjs codex-login`；再 `/Users/mengxiao/workspace/tools/start.sh restart personal-agent` |
| 登录提示会话过期 | 会话被吊销或超过 TTL | 重新登录即可；控制台打开期间每 15 分钟及回到前台时自动心跳续期（不换 token），30 天不打开才会过期 |
| 登录返回 429 | 本机限速：同一 IP 密码错误过多（默认锁定 15 分钟） | 等待锁定窗口结束后再登录；不要反复重试 |
| 登录页出现 Cloudflare 提示页或 1015 | 公网边缘限流（高频自动化登录触发） | 降低登录频率并等待冷却；这是正确的保护行为，不要放宽边缘策略 |
| 手机端外链工作区要求再次登录 | 跨来源 cookie 在部分浏览器被拦截 | 用「新标签页打开」按钮；或回到控制台重新点开工作区 |

## 7. 浏览器内存生命周期（空闲释放 / 按需恢复）

owner 与成员默认都空闲释放（`PA_BROWSER_RELEASE_IDLE=1` / `PA_MEMBER_BROWSER_RELEASE_IDLE=1`，空闲时长同 `PA_BROWSER_IDLE_SECONDS`）；设 `0` 的账号保留一个常驻浏览器，后台巡检发现它处于已释放状态会自动恢复一次。以下释放/恢复流程只对开启释放的账号生效。
核对登录有没有随释放丢失：比较快照的 `storageCounts.cookies`（`browser-runtime.py status`）与恢复后浏览器里的 cookie 数（CDP `Storage.getCookies`，只数数量、不读值），会话 cookie（`session: true`）应全部回来。

只有**沙箱 Chromium** 会被释放，容器与 Codex/终端/code-server/Jupyter 不受影响。控制面从不
自己发信号：它把受管 helper 写进持久卷再按子命令调用，helper 负责核对归属后才可安全停/启。

```bash
# 只读状态（父端验收用；绝不停/不停/不唤醒）
docker exec -i -u root personal-agent-sandbox python3 - status \
  < src/control/browser/scripts/browser-runtime.py
# 期望：真实运行时 {"ok":true,"browserRunning":true,"browserAttribution":"owned",...}
# 无法确认归属时必须是 browserRunning:null + "unknown"，绝不当作"不存在"。
```

- **停止前必须两处归属都成立**：supervisor 与 browser 都 `owned`，且快照里的 source
  PID/starttime 与实际一致；否则拒绝并如实报 `stop_unattributed`/`stop_failed`，不动进程。
- **上游 helper 的强杀**：向 `/opt/gem/browser-supervisor.py` 发 SIGTERM 后，它会在内部约 10 秒
  后强制结束其 Chrome（upstream 行为，不改镜像）。生产执行前应按下方受控脚本观察它确实退出。
- **快照失败/未支持的页面**：不停止浏览器；拒绝原因会出现在 UI。恢复失败保留快照并可重试。
- **恢复失败的监控**：运营看板「任务质量」的浏览器恢复失败列出账号与停在哪一步；日志里成员运行时的每行带 `account`，`grep '"browser restore failed"'` 看 `fields.reason`，具体原文在同一时刻的 `browser lifecycle failure` 行（`fields.detail`，已去掉网址）。同一账号反复出现同一原因再进容器查：`/var/log/gem/browser-supervisor.log` 看 Chromium 起停，`browser-snapshot.json.restore.json` 看 `tabFailures` 与 `completed`（不要读快照本身，含登录数据）。
- **快照文件**：持久卷内 0600 原子写入，含标签/URL/滚动/sessionStorage、cookies 和当前站点的 localStorage/IndexedDB；URL 与存储内容从不
  进日志或 API。

**受控真实验收（仅本服务所有者、确认当前无活动任务与观看者后执行）**

```bash
cd /path/to/aio-agent
# 0) 只读确认没有正在运行的任务/观看者，并记录当前 Chrome PID/starttime
docker exec -i -u root personal-agent-sandbox python3 - status \
  < src/control/browser/scripts/browser-runtime.py
# 1) 快照 -> 睡眠 -> 唤醒，逐步执行并观察真实 PID 变化与标签恢复
#    snapshot:  docker exec ... python3 /opt/aio-browser/browser-runtime.py snapshot --snapshot <snapshotPath>
#    stop:      docker exec ... python3 /opt/aio-browser/browser-runtime.py stop --snapshot <snapshotPath> \
#                 --source-pid <pid> --source-starttime <starttime>
#    wake:      docker exec ... python3 /opt/aio-browser/browser-runtime.py wake --snapshot <snapshotPath> --wait-ms 60000
# 2) 每一步后重新 status，核对 browserRunning/pid/starttime/restorePending
# 3) 恢复后从控制台或 AIO MCP 触发一次真实浏览器工具，确认连到新浏览器
```

> 不要在有人正在看浏览器、或有任务在跑时执行上面的 stop/wake。

## 8. 整个容器空闲休眠

owner 与成员默认都开启（`PA_SANDBOX_RELEASE_IDLE=1` / `PA_MEMBER_SANDBOX_RELEASE_IDLE=1`）。
沙箱不在用、控制台也不在前台（可见且 5 分钟内有人操作才算前台），两者都持续 `PA_SANDBOX_IDLE_SECONDS`（默认 180）后先「小睡」（释放浏览器、容器保留，日志 `sandbox dozing` / `sandbox awake from doze`），持续 `PA_SANDBOX_COLD_SECONDS`（默认 7200）或节点可用内存低于 `PA_SANDBOX_PARK_BELOW_FREE_MB` 时才停容器（日志 `node memory short; stopping the dozing sandbox`）。停容器前先检查容器里有没有仍在运行的 shell 命令、10 秒平均 CPU（不含 Chromium）是否 ≥ 5%，再给浏览器做快照并释放，最后 `docker stop` 容器。日志里 `sandbox in use` 会写明是哪个信号让容器留着。判定细节见 [功能说明](FEATURES.md#5-沙箱容器空闲休眠)。

- 看状态：`grep -E "sandbox (stopped after idle|waking from idle)|sandbox idle" var/logs/personal-agent.log var/users/*/logs/personal-agent.log`；`docker ps -a --filter name=aio-user-` 或 `--filter name=personal-agent-sandbox` 里 `Exited` 是休眠，不是故障。
- 休眠时巡检会跳过这个容器，不要手动 `docker start`：控制面会以为它还在休眠，就不会把 Codex 会话接回来。要唤醒就打开该成员的控制台，或在工作区页面刷新一下。
- 成员容器的出站规则在它自己的网络命名空间里，每次启动都会丢。节点因此断网启动容器、装好规则再接网（Docker 29 起；更早的版本不给后接的网络发布端口，退回「启动后立即装规则」，留约 1 秒窗口并记警告）。装不上规则就停掉容器。新建的成员容器重启策略为 `no`；旧容器若仍是 `unless-stopped`，主进程结束或 Docker 重启时会被 Docker 自己拉起，由 sandboxd 监听启动事件补装规则（约 1 至 2 秒），sandboxd 启动时也逐个补装。核对：在容器里 `curl http://host.docker.internal:18081/` 必须连不上。
- 预备沙箱：`sqlite3 <控制面库> "SELECT value FROM meta WHERE key='spare_user_id'"` 是它的 id，容器名是 `aio-user-<该 id 的 sha256 前 20 位>`；
  日志里 `spare sandbox taken by a new account` 表示被注册接手、下一个已开始准备，`spare sandbox not prepared` 表示准备失败（下次服务启动或下一次接手时重试）。
  它常驻运行、不因空闲停掉（`docker ps` 里一直是 `Up`），注册接手后才按普通成员休眠；它没有账号，不要为它手动建账号或删除它的卷。
- 重启服务不会拉起停着的容器（owner 与成员相同）：运行时照常建立（定时任务、未完成的任务照旧），容器按休眠接管，等该账号的页面显示或有任务时再启动；日志里是 `sandbox left stopped at start`。重启时正在运行的容器照常接管，没人用的话 5 分钟后停掉；还不存在的容器（新账号）照常创建。

## 9. 崩溃恢复验证（唯一可靠方式）

```bash
# compose 模式：容器崩溃由 Docker 的 unless-stopped 拉起；守护链本身这样验
cd /Users/mengxiao/workspace
docker exec aio-control-1 node -e 'process.kill(1,"SIGTERM")'  # 控制层进程退出（镜像里没有 kill 命令）（docker kill/stop 算人工停止，不会自动拉起）
sleep 15 && docker inspect aio-control-1 --format '{{.State.Status}} restarts={{.RestartCount}}'   # running，次数 +1（2026-10-02 实测 6 秒恢复）
curl -s http://127.0.0.1:4892/healthz   # 应恢复 ready:true、compatible:true
# host 模式：杀子进程，bin/serve 应在 ~3s 后拉起
SERVE=$(cat .pids/personal-agent.pid)
CHILD=$(pgrep -P "$SERVE" -f 'dist/control/index.js' | head -1)
kill -9 "$CHILD"
sleep 6 && pgrep -P "$SERVE" -f 'dist/control/index.js'
grep -E 'exited code|started pid' .logs/personal-agent.log
```

登录密码、会话数据、工作区文件都应保持；沙箱容器不受影响。全局 supervisor 不会被触碰。

## 10. 数据与备份

| 数据 | 位置 | 备份价值 |
| --- | --- | --- |
| 对话、事件、会话、票据、成员库、推送密钥、分享快照 | compose：卷 `aio-control-data`（`/data`）；host：`var/` | 高（历史与登录态） |
| 工作区文件 | docker volume `personal-agent-workspace`（成员 `aio-user-<散列>-workspace`） | 高 |
| Codex / Claude Code 会话状态 | docker volume `personal-agent-codex` | 中（同时保存固定版 CLI） |
| 浏览器 profile | docker volume `personal-agent-browser` | 低 |
| owner 密码 | 卷内 `/data/owner-secret.txt`；`var/owner-secret.txt` 是迁移前的同一份（`npm run smoke` 读它） | 高（丢失需重置） |
| tunnel 凭据 | `var/cloudflared/`（宿主机，不进卷） | 高 |
| 节点令牌、部署设置 | `var/deploy/`（0600） | 中（丢失可重新生成令牌后重启） |

compose 模式下 `var/` 里的数据库是 2026-10-02 迁移前的旧副本，**不再更新**（迁移前的一致备份在
`var/backups/pre-compose-20261002-034925/`）。备份与回退：

```bash
cd projects/personal-agent
# 卷 → 目录（控制层必须先停：stop 后 launchd 守护几秒内会拉起，故在同一条命令里做完）
/Users/mengxiao/workspace/tools/start.sh stop personal-agent && \
  AIO_ENV_FILE=var/deploy/aio.env node deploy/aio.mjs export-data /path/to/backup
```

退回 host 模式：先把卷导出，用导出的数据库替换 `var/` 里的旧副本，再把 `var/runtime.env` 的 `PA_DEPLOY`
改成 `host` 并重启；跳过导出会让控制层用上迁移前的旧数据。

## 11. Codex MCP 隔离验收

### 浏览器提示“没有操作权限”

任务计划的 `resources.browser` 是启动前预热提示，不是操作授权。所有执行线程都接入按任务
隔离的 `aio_tabs`；未预测到浏览器需求的任务也可按用户请求使用自己的标签页。实际工具调用
前，标签服务通过成员网关的 `POST /browser/ready` 检查和恢复所属账号的浏览器，恢复失败
返回工具错误并停止该次操作，不执行网页动作；元数据查询不唤醒浏览器。`browser-token`
保存在各账号控制数据目录（0600），只传入所属沙箱的标签服务环境；请求中的账号字段不能
选择其他运行时。工具恢复通道不提供文件、命令执行或账号凭据接口。

排查时先核对任务计划与实际工具事件：只有文本声称“无权限”、没有浏览器调用，不能当作
鉴权拒绝。区分浏览器恢复失败、标签页属于其他任务、用户正在接管等真实工具错误。部署此
修复只重建控制层，在没有 running/queued/planning 任务时更新；下次接管沙箱会更新标签
服务，不重建用户容器、不清除浏览器 profile。目录归属错误还应核对容器是否已经休眠，
不能把已停止容器的 exec 失败当作目录权限损坏。

构建并启动后运行 `npm run smoke:isolation`：使用真实沙箱与既有账号，只查询配置及工具元数据，
验证强行开启 Apps/插件无法突破受管理策略，而用户自己添加的 MCP 可以启用。
临时 app-server 与宿主机鉴权辅助进程会在验收结束后关闭，不创建模型轮次。

容器每次接管时都会更新由本项目管理的 `/etc/codex/requirements.toml`。不覆盖未知管理者的
策略文件；遇到该冲突应先审查合并，不要删除文件绕过。新容器同时写入禁用 Apps/插件的默认
config，已有容器保留自定义 config、memory 和 AGENTS，通过独立系统策略生效。

用固定版本的 Codex 运行 `features list`，应看到 `apps`、`plugins`、`remote_plugin` 为 false，
memory 保持原值。`mcp list --json` 中有沙箱内 `aio_browser` 与用户自己添加的服务；通过
app-server 的 `mcpServerStatus/list` 与 `app/list` 只验元数据，应分别得到 AIO 工具和空 App
清单。验收不需要读取或发送任何邮件。启动参数和 requirements 变化需重启本服务的 Codex
进程才对已运行实例生效；先核对 running/queued 轮次，不能静默中断任务。

知识库等平台工具按账号授权靠网关：每个获准的运行时有自己的能力地址，未获准的账号没有地址，猜的地址返回 403。

以上为工具接入隔离，不是共享账号 token 的服务端权限裁剪；需要更强的独立信任边界时应
另外使用没有个人 Connector 的账号/凭据与受控网络出口。

## 12. 派单超时、反复追问与页面压力

先区分派单模型与执行模型：owner 选择 GPT 时，执行按其设置运行，派单使用
`PA_TITLE_MODEL`（默认 `gpt-6.2-sol`，low）；选择 Claude 时，派单走 Claude auxiliary
model。不能只凭任务卡上的执行模型，把分配失败归因于该模型的回答质量。

- 从 `recall_events.fail_reason`、`latency_ms` 与任务错误区分会话创建超时、模型结果无效、
  执行会话恢复失败。派单的 ephemeral thread 禁用旧 `aio_browser` MCP 和本地 memory，
  只接收有界的主会话/任务上下文；个人事实交给有知识库工具的执行者检索。
- owner 的派单日志逐轮显示实际派单模型、沙箱就绪、模型连接、会话创建、请求提交、
  提交至首字、首字至完成和总耗时；未收到首字或 Claude 单次 JSON 输出时，缺失的阶段
  不显示。旧记录没有这些阶段时间，不能据 `ask` 时间戳反推模型自身耗时。
- `thread/start` 超时仅重试一次，因为尚未发送执行轮次。`turn/start` 送达不明时不能
  自动重放；不重启共享 Codex 来救一个派单。界面已明确引用待补充任务的自由文本和附件
  直接合入原任务，再统一评估，不额外分类这条回答。
- 派单只确定任务归属、资源与已明确的定时安排，不产生新的待补充问题；即使旧格式返回
  `clarification` 也直接启动执行。执行者先查已有资料、必要时读取源件，再决定是否向用户追问。
  “自己查”“登录了”“不是这个价格”等继续原目标，当前纠正优先；不把别的行程限制套入新任务。
  此行为策略在每次新建/恢复执行会话时注入，不覆盖用户自定义 SOUL 或已有记忆文件。
- 同一沙箱的浏览器与 Codex 共用内存。出现连续 start/resume 超时，要同时查看
  `/sys/fs/cgroup/memory.current`、`memory.max`、`memory.events` 与标签服务 `/healthz`。
  `max` 持续增长，即使 `oom_kill=0`，也可能已在反复回收内存而严重变慢。
- 打开网页最多等 30 秒（`AIO_TABS_LOAD_MS`）：到点时页面已有文字就先读已显示的部分，完全没反应才报「没有响应、换来源」。同一任务里等满过一次的网站，10 分钟内再打开只等 8 秒（`AIO_TABS_SLOW_LOAD_MS`），能打开后恢复。脚本或点击跳到没反应的网站时，后续调用同样按此提前结束，不再等满 90 秒。
- 网页上的文件用 `browser_save_file` 直接存进任务目录（带该页登录状态，最多 30 MB；地址返回的是网页而不是文件时报错），不再用脚本分段读出。
- 每个任务默认最多 3 个标签页（`AIO_TABS_MAX_TASK_TABS`），并发创建也计入上限。
  新开页面前先清理可回收页面；仍没有 `AIO_TABS_MEM_NEED_MB`（默认 400 MB）余量时
  返回明确的内存提示。可回收页面依次是：已结束任务的页、用户闲置的页、没人管的闲置页，
  最后是运行中任务**正在用的那一页以外**、闲置超过 1 分钟（`AIO_TABS_SPARE_IDLE_MS`）且没打过字的页；
  每个运行中任务保底一页，正在用的页和用户接管的页从不关。
  浏览器关掉了前进后退缓存（对齐浏览器身份时加 `--disable-features=BackForwardCache`，
  旧进程缺这个参数会被重启一次），否则一个标签页连跳多站会把跳走的页面整页留在内存里。
  批量查询应保存结果后复用页面。已结束任务由现有 finish/prune 生命周期回收。

验收须覆盖：显式自由文本补充归并、单次创建超时重试且不重复执行、真实 Chromium 下的
并发开页上限/内存拒绝/页面复用/用户接管保护，以及实际部署模型的检索与派单回放。
发布前确认各账号无活动轮次，只更新 control；沙箱接管会更新标签服务脚本。

## 13. Token 用量统计

- owner 侧栏「运营看板」的 token 用量部分；`GET /api/usage?days=7|30|90`。主站认证且仅 owner，成员 403。
  查询直接读取控制机的根库与账号库，不会创建执行器或唤醒远程沙盒。
- 每账号的控制数据库增量增加 `token_usage`、`token_usage_counters`、`token_usage_meta` 三表；
  只保存数字、时间和内部去重键，不复制消息或凭据。随原控制数据备份，不在沙盒节点记账。
- Codex 在辅助线程路由之前采集 `thread/tokenUsage/updated`：按线程累计值求差；首次只计
  `last`（防止把续接线程的旧累计值计入今天），重复/迟到/回退快照不增加用量。基线持久化，
  服务重启不会重复计数。首次启动按原事件时间回填本账号已有 Codex 事件，幂等。
- Claude 使用 result 的 `modelUsage`（含子代理）按会话和模型累计值求差；没有该字段时，
  使用 result `usage` 并按 UUID 去重。首次观察到旧会话续接时只计本轮主循环 usage，
  再建立累计基线，不把缺日期的旧累计值补到今天。旧子代理用量可能缺失。
  依据 [Claude 官方用量口径](https://code.claude.com/docs/en/agent-sdk/cost-tracking)。
- Claude cache read / creation 与普通 input 相加；Codex input 已含缓存。输出已含 reasoning，
  不重复相加。总 token = 输入 + 输出，不等于供应商计费额度。
- 日期按 `PA_BROWSER_TIMEZONE` 的日历日归属（默认 `America/Los_Angeles`），包含今天；
  夏令时按 IANA 时区处理。跨午夜的累计差值在报告收到的日期入账。
- 覆盖限制：旧 Claude 与旧辅助调用未落库；不估算缺失事件、未报告的失败/中断、计数回退、
  外部客户端、图片生成或 Jev。控制数据缺失/损坏的账号标为不可用；从未运行的账号无记录。
  看板展示各账号实时采集开始时间和最早记录；无记录不代表供应商实际零消耗。
- 本功能只重建 `ui control` 两层并定点重启，不重建用户沙盒或改变 4 GiB 配额。
- **每日上限**（`src/control/quota.ts`，`DAILY_TOKEN_LIMIT` 1 亿）：每个账号库 `token_usage_meta` 的 `quota_started` 是上限生效时刻（该版本控制面第一次打开该库时写入），只计其后、当天美西 2:00 之后的 `input+output`。
  改上限或刷新时刻改 `quota.ts` 的常量后重新构建 control。要给某成员当天解禁，没有开关：可把其账号库的 `quota_started` 改成当前时间（只影响当天，次日照常从 2:00 计），改库前先备份并停 control 或确认该账号空闲。
  估算费用的标价在 `src/control/usage.ts` 的 `PRICES`，官方调价时改这里。

## 13a. 个人知识库（知识管家）

行为见 [功能说明](FEATURES.md#个人知识库aio_task_kb)。日常只需看日志与队列：

```bash
grep -E "knowledge (batch applied|batch not applied|backfill queued|maintainer run failed|files not written)|wiki review failed" var/logs/personal-agent.log var/users/*/logs/personal-agent.log | tail
# 队列（owner 在主库，member 在各自的 var/users/<散列>/agent.sqlite；compose 部署在 aio-control-1 的 /data 下）
sqlite3 <库> "SELECT kind,type,status,count(*) FROM kb_packets GROUP BY 1,2,3"
sqlite3 <库> "SELECT status,count(*) FROM kb_nodes GROUP BY 1"
```

- `batch not applied` 带前 5 条校验错误：多数是管家引用的原话与原文不一致，下一批会重试，三次后该消息标 failed，不影响其他消息。
- 一直 pending 不动：管家只在沙箱容器开着（running 或 dozing）且该账号没有任务在跑时运行；容器已停（parked）的账号要等下次使用。
- owner 回溯只做一次（`meta` 表 `task_kb.backfill_v1`）；要重做，先确认没有在跑的批次，删掉这一行后重启服务。
- 只读副本 `workspace/kb/` 坏了或被改了不用管，下一次变更会重写；要立刻重写，可在页面上删一条无关内容，或等管家下一批。
- 用户在页面上关掉知识库后，已有内容保留、仍可读；不再整理新任务、不再注入派单。

## 13b. 注册验证码发信（Resend，现有部署）

- 账号：Resend，注册邮箱是 owner 的 Gmail（2026-11-07）。凭据只在本机 `var/user-secrets/`（Git 忽略、0600）：`resend-account.txt`（登录密码）、`resend-admin.key`（完全权限，只用于本机配置域名，不进任何容器）、`resend-sending.key`（只能发信、只限 clawpage.ai）、`resend-domain.json`（域名 id 和要求的 DNS 记录）。
- 域名 `clawpage.ai` 在 Resend 已验证（区域 us-east-1）。Cloudflare 上为它新建了 4 条记录，都在子域，不碰根域的收信：TXT `resend._domainkey`（DKIM）、MX `send`（10 feedback-smtp.us-east-1.amazonses.com）、TXT `send`（`v=spf1 include:amazonses.com ~all`）、CNAME `rsend` → `send.forge.rmta.net`（仅 DNS）。这是用户明确同意的一次例外，其他 DNS 仍只按 AGENTS.md 规则维护。
- 生产：`~/.config/aio-agent/resend.env`（0600，`PA_RESEND_API_KEY=` 发信 key），`var/deploy/aio.env` 的 `AIO_SECRET_RESEND` 指向它，compose 挂到 control 的 `/run/secrets/resend`。去掉这一行并刷新 control 即关闭验证码（注册不再要求码）。
- 查发信：Resend 控制台 Logs，或 `GET https://api.resend.com/emails/<id>`（用 admin key）。换发信 key：用 admin key 新建 `sending_access` 且限定域名的 key，写进 resend.env，刷新 control。

## 13c. 附件用的私有桶与 Worker（Cloudflare，现有部署）

- 桶 `aio-agent-files`（2026-12-28，区域 wnam，不公开、没有绑定域名）。不要把它设为公开，也不要改用公开的 `clawpage-blobs`。过期规则：`up/` 1 天，`f/` 7 天。
- Worker `aio-agent-files`（`deploy/files-worker/`）挂在路由 `blob.clawpage.ai/aio/*`，用绑定读写桶，不需要 R2 密钥；该域名的其他路径不受影响，也不新增 DNS 记录。
- 部署：`npx wrangler login`（用户本人登录）后，在 `deploy/files-worker/` 运行 `npx wrangler deploy`。换签名密钥：`npx wrangler secret put SIGNING_KEY`，同时改 `files.env` 并刷新 control；两边不一致时附件自动走老路。
- 生产：`~/.config/aio-agent/files.env`（0600），`var/deploy/aio.env` 的 `AIO_SECRET_FILES` 指向它，`AIO_FILES_ORIGIN=https://blob.clawpage.ai/aio/`。
- 关闭：去掉 `AIO_SECRET_FILES` 并刷新 control，附件回到经控制面的老路，不影响已有文件（正本都在工作区）。
- 沙箱推不上去时控制面日志有 `file copy not made`，取不下来时有 `upload not taken from object storage`；两种情况用户都会走老路。响应头 `x-aio-cache` 是 hit / miss。


## 13d. 页面的边缘副本（Cloudflare Worker，现有部署）

- Worker `aio-site`（`deploy/site-worker/`）只挂页面路由：控制台的 `/`、`/login*`、`/register*`、`/u/*`，官网的首页、`/docs*`、`/use-cases/*`（路由不能按查询参数匹配，`/?lang=` 的首页仍回源）。`/api` 与各账号工作区不经过它；脚本、样式、图标由 Cloudflare 按响应头缓存，本来就在边缘。
- 就近节点先给保存的页面，超过 1 分钟的同时在后台取新的，最多保存一天；取页面时不带访客的 cookie 与地址。刷新、以及控制台查询已部署版本的请求（`no-cache` / `max-age=0`）总是问服务器，并顺带换掉该节点的副本。所以发版不需要额外步骤，也不用清缓存；某个节点发版后的第一位访客可能还看到旧页面，控制台会自己发现（`staleBuild.ts`）。
- 部署：`npx wrangler login`（用户本人登录）后，在 `deploy/site-worker/` 运行 `npx wrangler deploy`。响应头 `x-aio-cache` 是 hit / miss。
- 官网改了语言选择规则（clawpage `src/lib/lang.ts`）或某个页面开始按登录、cookie、其他参数变化时，要同步改 `worker.mjs` 或移除该路由。
- 停用：在 Cloudflare 删除该 Worker 的路由，页面即直接回源。

## 14. 已知限制

- 未实现自动滚动升级镜像；升级需人工按第 3 节执行。沙箱内 Codex CLI 是卷里的固定版本，
  升级方式见第 3 节，不需要重建镜像。
- 编辑器/笔记本等原生界面依赖浏览器 iframe 与第三方 cookie 策略；不支持内嵌时用新标签页打开。
- JupyterLab 首次加载会打印 `@jupyter-widgets/base` 的第三方 widget 前端告警；内核执行正常，
  不影响 `/v1/jupyter/execute` 与 notebook 计算。
- Playwright 用例覆盖登录、工作区标签竞态、文件列表与 code-server 可达、横向溢出；
  VNC/CDP 帧流仍由人工验收。
