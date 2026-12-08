# 学术翻译网页 · 部署指南

朋友打开一个网页，输入你给的访问码，粘贴英/法/德文学术文本，得到按你的翻译规则译出的简体中文。费用记在你自己的 Anthropic API 账户上，和你的 Claude 订阅无关。

```
朋友的浏览器 ──> 网页（GitHub Pages，免费）──> 中转服务（Cloudflare Worker，免费）──> Claude API（你付费）
                                                   ↑ API 密钥只存在这里，网页上看不到
```

文件夹里有：

| 位置 | 作用 |
|---|---|
| `docs/index.html`、`docs/config.js` | 网页本身 |
| `docs/extract.js`、`docs/vendor/` | 在浏览器里读取 PDF / EPUB（pdf.js、JSZip，文件不上传） |
| `worker/src/index.js` | 中转服务：查访问码、限额、调用 Claude |
| `worker/src/prompt.js` | 翻译规则和推荐译名表（从你的翻译 skill 改写） |
| `worker/wrangler.toml` | 中转服务的设置：模型、每日上限等 |

整个过程大约 40 分钟，全部在浏览器里完成，不需要装任何软件。需要你亲手做的是注册账户、付款和复制密钥，这些我不能替你做。

---

## 第 1 步：Anthropic API 账户（约 10 分钟）

1. 打开 <https://platform.claude.com>，用邮箱注册。这是开发者平台，账户与 claude.ai 的订阅分开计费。
2. 左侧 **Settings → Billing**，点 **Buy credits**，先充 10 美元左右。额度用完 API 就会停，不会欠费。不建议开 auto-reload（自动充值）。
3. **Settings → Limits**（如有）里设一个每月花费上限，例如 20 美元，作为最后一道保险。
4. **Settings → API Keys → Create Key**，名字填 `translation-web`。密钥以 `sk-ant-` 开头，**只显示一次**，先复制到一个只有你能看到的地方（例如备忘录），第 3 步要用。
   - 不要把密钥发到任何聊天里（包括这里），也不要写进 GitHub 上的文件。

## 第 2 步：GitHub 仓库（约 10 分钟）

1. 打开 <https://github.com>，注册账户。记住你的用户名，下面用 `你的用户名` 代替。
2. 右上角 **+ → New repository**：
   - Repository name：`translate`（可以换，下面的网址跟着变）
   - 选 **Public**（免费账户只有公开仓库能用 GitHub Pages；代码里没有任何密钥，公开是安全的）
   - 点 **Create repository**
3. 在新仓库页面点 **uploading an existing file**，把压缩包 `translation-web.zip` 解压后**里面的全部内容**（`docs`、`worker` 两个文件夹和 `README.md`）拖进去，点 **Commit changes**。

## 第 3 步：Cloudflare 中转服务（约 15 分钟）

1. 打开 <https://dash.cloudflare.com/sign-up> 注册（免费计划即可）。
2. **建计数器**：左侧 **Storage & Databases → KV → Create**（或 Create namespace），名字填 `translation-usage`。创建后复制它的 **ID**（一长串字母数字）。
3. **改设置文件**：回到 GitHub 仓库，打开 `worker/wrangler.toml`，点右上角铅笔图标编辑：
   - 把 `PASTE_YOUR_KV_NAMESPACE_ID_HERE` 换成刚复制的 ID
   - 把 `https://YOUR-GITHUB-NAME.github.io` 换成 `https://你的用户名.github.io`（全小写，结尾不加 `/`，不加 `/translate`）
   - 点 **Commit changes**
4. **从 GitHub 部署**：Cloudflare 左侧 **Workers & Pages → Create → Import a repository**（或 “Connect to Git”），授权 GitHub，选 `translate` 仓库，然后：
   - Project name：`academic-translation`（要和 `wrangler.toml` 里的 `name` 一致）
   - **Root directory**（在高级设置里）：填 `worker`
   - Build command 留空，Deploy command 保持 `npx wrangler deploy`
   - 点 **Deploy**，等一两分钟到显示成功。
5. **放入密钥**：进入这个 Worker → **Settings → Variables and Secrets → Add**，类型选 **Secret**，添加两项（注意：不要加在 **Settings → Build** 下面的 “Variables and secrets” 里，那是构建用的，服务运行时读不到）：
   - `ANTHROPIC_API_KEY`：粘贴第 1 步的密钥
   - `ACCESS_CODES`：给每位朋友一个名字和访问码，格式 `名字:访问码`，用英文逗号隔开，例如
     `marin:my-own-code-81, lin:sunflower-42, chen:quiet-river-7`
     访问码请自己编，长一点、不要重复。以后加人或取消某人，就改这一项。
6. 如果概览页显示 “No URLs enabled”：进入 **Settings → Domains & Routes**，把 **workers.dev** 一行点 **Enable**。然后在概览页找到它的网址，类似 `https://academic-translation.xxxx.workers.dev`，复制下来。在浏览器打开 `这个网址/api/health`，看到 `{"ok":true}` 就说明中转服务在运行。

## 第 4 步：发布网页（约 5 分钟）

1. GitHub 仓库里打开 `docs/config.js`，点铅笔编辑，把引号里的地址换成第 3 步第 6 点的 Worker 网址（结尾不加 `/`），**Commit changes**。
2. 仓库 **Settings → Pages**：Source 选 **Deploy from a branch**，Branch 选 `main`，文件夹选 `/docs`，**Save**。
3. 等一两分钟，网页地址是 `https://你的用户名.github.io/translate/`。用你自己的访问码登录，翻一小段试试。
4. 把这个网址和各人的访问码分别发给朋友。

---

## 日常管理

- **看花了多少钱**：platform.claude.com → **Usage / Cost**。
- **改每日上限、换模型**：在 GitHub 上编辑 `worker/wrangler.toml` 的 `[vars]`，提交后 Cloudflare 会自动重新部署。
  - `DAILY_REQUESTS_PER_USER`：每人每天最多几次（长文每一批算一次，默认 30）
  - `DAILY_BUDGET_USD`：全站每天的估算花费上限（默认 3 美元）
  - `MODEL`：默认 `claude-sonnet-5-5`（性价比高）。想要更好的译文可改成 `claude-opus-5-5`，价格约两倍，同时把 `PRICE_INPUT_PER_MTOK` 改成 `4`、`PRICE_OUTPUT_PER_MTOK` 改成 `20`。
  - `EFFORT`：思考深度，`low` / `medium` / `high`，越高越贵越细。
- **更新翻译规则或推荐译名**：编辑 `worker/src/prompt.js`，提交即可。
- **查错**：Cloudflare 里这个 Worker → **Logs**，每次翻译都会记一行用户名和估算花费。
- **密钥泄露或想换**：在 Anthropic Console 删除旧密钥、建新的，再到 Cloudflare 的 Secret 里替换。

## 费用估算（Sonnet 5.5，2026 年 12 月价格：输入 2 美元、输出 10 美元 / 百万 token）

一批约 8,000 个英文字符（约 1,300 词），大约花 0.04–0.08 美元；一篇 1 万词的论文约 0.3–0.6 美元。默认每天 3 美元封顶，所以最坏情况一个月约 90 美元，再加上 Console 里的月度上限兜底。

## PDF 和 EPUB

- 点“打开文件”选 PDF 或 EPUB，文字在朋友自己的浏览器里提取，文件不会上传，也不额外花钱。
- PDF：可选页码范围，默认在每页开头插入 `[p. N]`。N 用的是 PDF 自带的页码标签，没有标签时就是文件里的第几页，可能和印刷页码不同，必要时手动改。
- 扫描版 PDF 没有文字层，网页会提示先做 OCR，不会乱猜内容。
- EPUB：列出各章，勾选要翻译的章节。有 DRM 加密的电子书读不出来。
- 提取后的文字在原文框里，可以先删掉页眉、目录等再翻译。原文框下方会显示要分几批、今天还剩几次。

## 需要注意

- **中国大陆**：`workers.dev` 在大陆通常打不开，`github.io` 也时好时坏。如果朋友在大陆不用代理，需要给 Worker 和网页绑定你自己的域名（Cloudflare 里可以买或接入），这一步以后可以再做。
- 网页会记住访问码（存在朋友自己浏览器里），点右上角“退出”可清除。
- 同一网络地址输错访问码 10 次会被锁一小时。
- 译文由 AI 生成，引用前应对照原文核对。
