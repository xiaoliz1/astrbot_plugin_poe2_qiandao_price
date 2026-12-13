# PoE2 千岛神圣石 D 价通知插件 (`astrbot_plugin_poe2_qiandao_price`)

配合本地或 Windows 虚拟机 Chrome 扩展，合规读取你已登录千岛网页的 **国服 / 国际服神圣石最低卖家价（买入价）与最高收购价（卖出价）**，提供：
- AstrBot 侧边栏双服实时报价与历史走势折线面板
- QQ 定时播报（如每 60 分钟）
- QQ 跌破低价 / 涨破高价 / 短时剧烈波动即时预警
- QQ 掉登录自动提醒（通知你去虚拟机重新扫码）
- QQ 指令：`/d价`、`/千岛`、`/d价订阅`、`/d价退订`、`/d价预警 <国服|国际服> <低价> <高价>`

## 安装步骤

### 1. 安装 AstrBot 插件
1. 在 AstrBot 后台 **插件 → 安装插件 → 上传插件压缩包**，选择 `astrbot_plugin_poe2_qiandao_price.zip`（或将文件夹放入 `AstrBot/data/plugins/`）。
2. 插件配置中确认：
   - `receiver_port`: 默认 `8788`（Docker 部署请确保映射 `-p 8788:8788`）
   - `push_token`: 默认 `poe2-qiandao-2026`（可自定义）
3. 在目标 QQ 群或私聊发送 `/d价订阅` 开启推送。

### 2. 在 Windows 虚拟机安装 Chrome 扩展
1. 解压 `qiandao_price_watcher_extension.zip`。
2. 打开 Chrome 访问 `chrome://extensions/` → 打开右上角 **开发者模式** → 点 **加载已解压的扩展程序** → 选中解压出来的文件夹。
3. 点击右上角扩展图标，填入：
   - 推送地址：`http://192.168.5.113:8788/api/qiandao/push`
   - 推送密钥：`poe2-qiandao-2026`（与 AstrBot 插件配置保持一致）
4. 在虚拟机 Chrome 里**手动扫码登录千岛**，打开 **2 个标签页**：
   - 标签页 1：选择 `国际 > 赛季 > 普通` → `神圣石`
   - 标签页 2：选择 `国服 > 赛季 > 普通` → `神圣石`
5. 点一下扩展弹窗里的 **「⚡ 立即上报」**，回到 AstrBot 侧边栏 **「千岛D价监控」** 即可看到双服实时价格与走势！
