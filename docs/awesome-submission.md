# 投稿到 awesome-dsh-plugin

目标列表是 [awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)（通常也被称作 awesome-dsh-plugins）。它采用「一个插件一个 YAML」的数据文件投稿方式，不接受手工修改生成的 README。

## 现在的状态

- [x] MIT 许可证：根目录 `LICENSE`，`package.json` 的 `license` 为 `MIT`。
- [x] 仓库根目录已初始化并完成本地 git 提交。
- [x] 插件清单包含 `dsh.bundle.patch`，不需要构建步骤即可加载。
- [x] 66 项测试通过（普通 Node 运行 55 项并通过 11 项宿主测试跳过；DSH Electron Node 运行时 66 项全部通过）。
- [x] 已生成安装包：`dist/dsh-model-fuse-0.6.4.tgz`（已在 `.gitignore` 中忽略，不入库）。
- [ ] 公开 GitHub 仓库 `Side-Cloud/dsh-model-fuse`（当前尚不存在）。
- [ ] 给仓库添加 `dsh-plugin` topic，并等待仓库创建满 24 小时（列表的硬性门槛）。
- [ ] 上传 GitHub Release 资产，并在条目中补上 `tarball` 字段。
- [ ] Fork 列表仓库、添加条目文件并提交 PR。

> GitHub 账号：本机保存的 GitHub 登录凭据属于 `Side-Cloud`（GitHub 名称 Ceyun），因此条目草稿按 `https://github.com/Side-Cloud/dsh-model-fuse` 准备。如果实际要在 `Math-Cloud` 下发布，请同步修改 `package.json` 的 `repository` / `homepage` / `bugs`、`README.md` 的 Issues 链接、`docs/awesome-entry.yml` 的 `url` 与 `name`，以及投稿文件名。

## 投稿步骤

1. 在 GitHub 创建公开仓库 `Side-Cloud/dsh-model-fuse`，推送本地 `main` 分支，并添加 topic：`dsh-plugin`、`dsh-model`、`deepseek-harness`。
2. 等仓库创建满 24 小时（`check-submission.mjs` 的 `MIN_AGE_DAYS = 1`）。
3. 可选但推荐：创建 `v0.6.4` tag 和 GitHub Release，把 `dist/dsh-model-fuse-0.6.4.tgz` 作为 Release 资产上传。随后在 `docs/awesome-entry.yml` 增加：

   ```yaml
   tarball: https://github.com/Side-Cloud/dsh-model-fuse/releases/download/v0.6.4/dsh-model-fuse-0.6.4.tgz
   ```

4. Fork `awesome-dsh-plugin/awesome-dsh-plugin`，从最新 `main` 新建分支，只新增一个文件：
   `data/plugins/Side-Cloud__dsh-model-fuse.yml`，内容与 `docs/awesome-entry.yml` 一致（不要包含注释）。不要修改 `README.md` 或 `README.zh.md`，它们会在合并后由工作流重新生成。
5. 在列表仓库里做本地预检（可选）：

   ```sh
   npm ci
   node scripts/generate-readme.mjs
   node scripts/generate-readme.mjs --check
   ```

   生成 README 后不要把它一起提交；PR 只保留新增的 `data/plugins/Side-Cloud__dsh-model-fuse.yml`。
6. 提交 PR。标题与正文可直接用：

   **Title**: `Add Side-Cloud/dsh-model-fuse`

   **Body**:

   ```markdown
   Adds `Side-Cloud/dsh-model-fuse` under **Models & Providers** (`model`).

   - Hide selected chat models in the native picker and expose each aggregate member as a native fake model with the real model's own name and reasoning choices, grouped under its real provider's original name with no aggregate prefix, effort suffix or "member" badge.
   - An independent per-session aggregate selector in the composer toolbar beside the model selector switches the live session without changing the global default model.
   - Failure classification with source-level risk/auth cooldowns and member-level quota, rate-limit, timeout and prerequisite cooldowns.
   - Context-window-aware and image-capability-aware member selection, sticky session affinity with new-session spreading, and automatic continuation after partial output.
   - Each model's reasoning options can be configured individually on the aggregate settings page, and each fake model exposes only the thinking levels enabled for that member.
   - Manifest declares `dsh.bundle.patch`; no build step. Local suite: 66/66 passing, including real DSH runtime integration with a local upstream mock and client UI slot tests.
   - Release tarball: https://github.com/Side-Cloud/dsh-model-fuse/releases/download/v0.6.4/dsh-model-fuse-0.6.4.tgz
   ```

7. 维护者评审通过后合并；README 由 `sync-readme.yml` 重新生成，不需要再手动改列表 README。

## 参考

- 投稿指南：`https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md`
- 可比的已有条目：`data/plugins/CarlCN2003__dsh-model-fallback.yml`、`data/plugins/Chrono-rigger__dsh-model-rotation.yml`、`data/plugins/ArcaneOrion__dsh-model-channel-manager.yml`
