# Assetory 项目上下文

## 当前目标

Assetory 是本地优先的月度资产价值追踪工具。它以单个 JSON 账本保存月末资产、流水、汇率、价格与趋势分析；网页只计算和展示，不保存用户账本到服务器。

## 文件与发布

- `src/index.template.html` / `src/styles.css`：页面结构和样式源码。
- `src/js/core.js`：公共状态、数据模型、严格校验与基础计算。
- `src/js/storage.js`：IndexedDB、加密、文件读写、导入导出和账本管理。
- `src/js/transactions.js`：流水联动、成本基础、对账和跨月同步。
- `src/js/quotes.js`：汇率与股价更新。
- `src/js/trends.js`：盈亏归因和趋势图表。
- `src/js/ui.js`：月度页面、资产/流水表和对话框。
- `src/js/app.js`：全局事件、PWA 和启动流程。
- `scripts/build.mjs`：将模板、CSS 和上述模块合并为独立 HTML 构建产物；无第三方依赖。
- `assetory.html`：独立账本工作台生成物，不应直接编辑。
- `index.html`：产品介绍页生成物，不应直接编辑。
- `assetory-demo-ledger.json`：公开演示账本；运行时由网页加载，**不得内嵌到 HTML 构建产物**。
- `manifest.webmanifest` / `service-worker.js`：PWA 安装与离线程序缓存；修改缓存资源或加载模型时递增 `CACHE_NAME`。
- `README.md`：面向使用者的两种使用方式与最小开发者入口。

修改源码后必须运行 `npm run build`，并用 `npm run check` 确认 `index.html`、`assetory.html` 和 `guide.html` 未过期。如需部署，可使用任意支持 HTTPS 的静态网站服务。发布时只上传公开程序与演示文件，绝不上传真实账本 JSON、备份或密钥。

## 数据模型

```text
ledger.schema = "assetory-ledger-v1"
ledger.months[YYYY-MM]
  balance[]       月末资产/负债；每项必须有稳定的 id
  balance[].priceChecks[]  可选，当月股票单价手工确认历史，保存原价、确认价和此前报价状态，不传给子月
  flows[]         流水；通过 fromAssetId / toAssetId 引用资产 id
  fxRates         本月原币 -> CNY 汇率
  opening[]       必填的显式期初快照，新记录含投资成本，用于重放、趋势和对账
  copiedFrom      上一个来源月份（如有）
  revision        本月内容版本号
  sourceRevision  子月已接收的来源版本号
  changeLog[]     按 revision 记录内部变更摘要与字段级明细
  createdAt / updatedAt 内部时间记录
```


## 核心约束

1. 所有账本内容修改应走 `transact()`：先克隆快照，成功后一次 `persist()`，写入失败则回滚内存数据。
2. `validateLedger()` 与 `normalizeLedger()` 只接受最新的 `assetory-ledger-v1`，分别负责严格结构校验与无语义损失的文本/数值规范化，不推断或修复旧账本和外部非规范数据。任何用户文本渲染到 `innerHTML` 前都用 `escapeHTML` / `escapeAttr`。
3. 流水新增或编辑必须先通过 `buildFlowDraft()` 校验；新增、编辑和删除均由 `replayMonth()` 从期初按日期及同日保存顺序重放，逐笔校验容量，重新计算成本和已实现盈亏，再调用 `applyFlowToBalance()`。新流水的金额和数量必须为正数。股票允许从零持仓建立空头，但单笔买卖不得穿过零仓，反向建仓必须拆成两笔；基金和固定资产不可超卖；还款本金不得超过当前负债余额；跨币种还款必须先通过现金转账换汇。还款金额 `amount` 为本金与利息之和，新流水以 `principalAmount` 与 `interestAmount` 保存各自金额，历史流水没有拆分字段时全部按本金计算。本金减少负债，利息计入支出，两项均减少现金。收入可流入任意非负债资产；流入股票时以数量和价格联动持仓，其余资产按金额联动。只有流入现金资产的收入计入净现金流，股票或实物激励等非现金收入只增加资产与净资产。
4. 删除资产必须先下载备份，删除当前及后续月份的关联流水和资产，再沿继承链重放余额。
5. 每笔事务在写入前按月份顺序沿 `copiedFrom` 链更新。父月期末变化更新子月期初，并由 `rebuildChildFromParent()` 调用统一重放，子月独立价格及汇率保留。来源版本识别旧账本遗留的未更新月份；插入中间月份重连原直接子月。容量或引用冲突时整笔回滚，版本、继承和日志留在内部。
6. 月度资产负债表中，资产类占比以总资产为分母；负债类占比以总负债绝对值为分母。净资产不是配置比例分母。
7. 本月资产盈亏与收入/支出的净资产贡献不同：资产盈亏用于价格、汇率、买卖成本和资产收益归因；收入/支出在盈亏趋势中单列。归因、净资产变动和月面板环比统一以上一个实际月份的期末为比较基准；账本首月使用必填的 `opening` 显式期初快照。`opening` 同时是趋势、同步重建和对账的唯一首月基准，不再从期末反向推断。现金盈亏另外拆分汇率影响、资产收益和手工余额调整。估值语义由 `ASSET_CLASSES[].valuation` 统一配置：`marketPnl` 的正负调整计入资产本月盈亏，`balanceAdjustment` 作为账面修正；所有 `FLOW_TYPES[].internal` 事件保留给对账、同步和回滚，但不在日常流水表展示。
8. 所有修改由 `transact()` 自动生成字段级变更明细。新手工盘点流保存原币 `targetValue`，重放时动态计算 `amount = targetValue - 当时推算值`，并保留零额确认。当前月盘点时间按本地日期确定，历史月为月末，同日按保存顺序。旧估值流无 `targetValue` 时仍为相对差额，历史未记入流水的差额也按原相对差额保留。旧期初缺成本时优先使用已知来源成本或根据已有成交成本明细还原；缺明细时按期初市值估算。
9. JSON 导入只接受规范 `assetory-ledger-v1` 数据。收入流水必须显式包含布尔值 `nonCashIncome` 和 `incomeAssetMode: "quantity" | "value"`，不得根据 `qty`、`price` 或资产类别猜测历史语义。
10. `src/` 是唯一源码，根目录的 `index.html`、`assetory.html` 和 `guide.html` 都是构建产物。所有功能修改必须落在对应模块中，再运行构建脚本；禁止只修改生成物，否则下一次构建会覆盖变更。
11. 在线示例由 `loadDemoLedger()` 通过相对路径请求 `assetory-demo-ledger.json`；构建脚本不得读取、拼接或内嵌该 JSON。Service Worker 必须缓存该独立资源，保证已安装 PWA 的离线示例可用。
12. 新账本创建本地自然月，打开或返回应用时若最新月份早于当前月，只创建一个当前月并继承余额和成本。保留补录历史入口，不创建未来月，在线示例不自动追加月份。
13. 行情按需获取，在当前月每天检查一次，创建月份、新增或配置自动资产时检查缺失或过期报价。请求按账本、月份、参数去重，返回后核对对象身份、资产 ID 和手工确认状态。FX 缺失时汇总暂估并提示，不写入默认 1，获取失败保留已有有效值。

## 关键函数

- `applyFlowToBalance`：流水联动余额与成本基准。
- `assetProfitAttribution` / `profitAttribution`：月度资产盈亏和净资产归因。
- `replayMonth` / `rebuildChildFromParent` / `updateChangedMonths`：同月及跨月统一重放。
- `reconcile`：期初、流水和期末差异检查。
- `renderMonthPanel`：月度资产负债表、移动端紧凑卡片和流水表。
- `renderTrendSummary` / `renderTrend`：顶部指标与趋势分析。

## 当前 UI 规则

- 桌面资产负债表默认信息态；点“编辑”后才展示操作按钮。切换月份或账本时重置编辑态。桌面和手机行内编辑原币余额或单价，使用本月副本实时预览表内金额、占比与盈亏，回车可标记数值不变的行。点“完成编辑”一次保存改动及明确确认的行。草稿按账本、月份、资产 ID 隔离，报价不得覆盖。资产设置只修改分组与报价配置。
- 添加资产可记入期初或进入买入建仓、卖出开空，后两者复用流水校验和事务，不写期初。新流水与盘点共用本地日期规则，编辑保留原日期和同日顺序。跨币种转账在转出币种对到账币种的方向计算，编辑时以实际到账 `toAmount` 为准。
- 日常流水下的盘点记录默认折叠。余额修正原位更新 `valuation`，无 `targetValue` 的相对调整保留差额语义。单价盘点保留在股票行的 `priceChecks` 中，不进入资金和数量重放。修正或撤销均走 `transact()`。
- 窄屏（<=560px）用 `balance-mobile` 紧凑卡片替代横向滚动资产表。
- 分组小计的资产/负债占比固定显示一位小数。
- 顶部四张卡显示期末减期初的变化和两端余额。投资资产只含股票和基金的正余额，总资产另含现金和固定资产的正余额。可用现金流按现金账户余额合计（含负余额）。
- 整体趋势默认最近 12 个实际月份，盈亏归因和资产分布共用区间。分布由 `distributionMonths` 读取月末快照，以 `rowCNY` 和 `monthTotals` 分别计算各层和合计。整体金额图折线为月末净资产。整体占比按正资产合计，投资占比按股票和基金正余额合计，投资分组取各月的 `group`。负债、空头和其他负余额互斥，均不计入分母，以同一分母计算负占比并在零线下方堆叠，负净值时负占比合计可低于 −100%。分布仅读取账本，不增加录入或持久化字段。
- 股票和基金在价格或余额旁显示只读状态图标，区分自动更新成功、本月手动确认和自动更新失败尚未手动调整。现金、固定资产和负债仅在本月手动修改后显示“手”。新盘点用 `directEdit` 区分直接修改与确认原值，补录流水重算差额不改变该标记。旧盘点按非零差额判断，保留旧账本的对账差异提示。统一通过资产负债表的“编辑”修改。
- 美股历史价格优先使用腾讯日线或其月末报价，目标旧月份无数据时回退新浪 JSONP 历史日线；不要恢复会触发浏览器 CORS 的东财接口。
- PWA 仅在 HTTPS 环境注册；本地 `file://` 模式跳过 PWA，仍使用原有 JSON 机制。移动浏览器始终显示“添加到桌面”，不能直接安装时展示系统菜单指引；发布新版需递增 `service-worker.js` 的 `CACHE_NAME`。
- 密码输入统一使用 `requestPassword()` 的 password 类型对话框；加密账本修改密码时留空并确认会取消加密，恢复明文 JSON。
- 新建资产和流水建仓使用 `assetGroupList` / `assetAccountList` 推荐历史分组与账户，但始终允许自定义输入；流水金额由 `parseArithmetic()` 支持基础四则运算与括号。

## 最低验证

```sh
npm run build
npm run check
```

还应检查 `assetory-demo-ledger.json` 能被解析，且每条 `fromAssetId` / `toAssetId` 都存在于该月 `balance`。数据计算或同步逻辑改动时，优先用演示账本手工验证买入、卖出、资产收益、删除资产与跨月同步。
