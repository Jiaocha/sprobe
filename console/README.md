# Console 前端与边缘服务

Console 是 Sprobe 的独立前端与边缘控制台项目。

- 🌐 **在线生产演示环境**: [https://sprobe-console.pages.dev](https://sprobe-console.pages.dev)
- 📖 **详细技术规范与设计**: [docs/frontend/sprobe_v1_2.md](../docs/frontend/sprobe_v1_2.md)

---

## 核心架构与特性

1. **极致轻量与硬体积门限**：
   - 基于 **Vue 3 + Pinia + Vite + TypeScript + Tailwind CSS**；
   - 通过路由按需懒加载、弹窗异步拆分与演示数据动态加载，首屏打包体积实测约 **60.09 KiB gzip**（CI 硬门限 `npm run check:size` ≤ 61 KiB gzip）；
   - 完整保留卡片/表格双视图、国旗识别、月度出账流量配额条与 SVG 实时折线（缺失点按 `null` 断线展示）。

2. **Cloudflare 单一零 KV 写边缘后端 (Zero-KV-Write Guard)**：
   - 唯一默认部署的边缘端服务为 `console/public/_worker.js`（已统一输出契约 1.0 `{schema_version, generated_at, view, summary, nodes}` 信封、ETag 304 与简写路径拦截）；原 Pages Functions + D1 实现已归档至 `console/legacy-functions/` 作为付费扩展参考；
   - 探针数据上报与心跳完全通过 **Cloudflare Cache API (`caches.default`)** 与边缘热内存交换，**单日 Workers KV 写操作严格锁定为 0**。

3. **演示数据隔离与显式错误态**：
   - API 失败或 401/403 时**禁止静默回退到假数据**：系统显示明确的错误横幅或跳转至 `/login`；
   - 只有显式开启演示模式时才动态加载 `src/mock/nodes.ts`，并常驻显示 `DemoBanner` 横幅与节点级「演示」徽标。

---

## 快速开发与构建

```bash
# 安装依赖
npm install

# 启动本地开发服务 (http://localhost:5173)
npm run dev

# 生产环境打包 (输出至 console/dist)
npm run build
```

---

## 目录结构

```text
console/
├── package.json
├── vite.config.ts
├── tsconfig.json
├── tailwind.config.js
├── postcss.config.js
├── public/
│   ├── _worker.js              # Cloudflare Pages 边缘服务 (零 KV 写保护模式)
│   ├── install.sh              # 官方一键接入安装脚本
│   └── favicon.svg
├── src/
│   ├── App.vue                 # 根组件 (顶部导航、只读状态胶囊、管理解锁)
│   ├── router/                 # 页面路由 (/overview, /node/:id, /settings)
│   ├── stores/                 # 节点状态与设置管理
│   ├── utils/auth.ts           # 管理员口令认证状态管理
│   ├── components/             # AuthModal 密码拦截弹窗、Cards/Table 视图组件
│   └── pages/                  # Overview, NodeDetail, Settings
└── dist/                       # 生产打包产物
```
