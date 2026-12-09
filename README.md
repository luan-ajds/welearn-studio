# WeLearn Studio

Windows 桌面端，使用 Electron、Vue、Vite 和 Playwright。现有的[技术方案与实现说明](./WeLearn%20Studio%20技术方案与实现说明.md)保留为历史设计记录。

## 启动

```powershell
npm.cmd ci
npm.cmd run build:renderer
npm.cmd start
```

需要 Chrome，或运行 `npx playwright install chromium` 安装 Playwright Chromium。本机重建使用了可用的 Electron 缓存。重新安装时请允许 Electron 和 esbuild 下载或安装其运行文件。

## 使用

1. 在「账号与会话」添加账号，填写已加入课程的目录链接。浏览器登录由 WE Learn 统一认证完成，可选择临时会话或 Windows 加密保存。首次登录后默认检测当前课程。
2. 在「任务配置」按单元、关键词和状态筛选。选择当前筛选结果后保存配置。若已登录，可用「重新检测」更新目录。正式提交需在该课程的任务配置中勾选许可。
3. 核对账号和范围后运行。队列逐项读取站点状态、播放媒体并回读答案。已有站点成绩的练习直接跳过，零分也按已完成处理。正式提交前保存检查点，课件明确确认完成的不计分练习也会结束。出现未确认或未达满分的新提交后停止队列。

生词表按 Passage 或 News Report 区分，同名资料各有自己的记录。生词表和技能页持续显示至少 15 秒后，程序重新读取目录确认学习完成。资料页在预览与正式模式中都会记录实际学习进度。

账号、课程状态和运行记录默认保存在 `.runtime/data`。当前机器上的旧记录可以在首次启动时通过 `npm.cmd start -- --restore-legacy` 恢复。登录会话需要能由同一 Windows 用户解密，历史记录仍可在重新登录后使用。

## 答案与验证

**答案包适用范围仅限《全新版大学英语〈视听说教程〉2》。** 公开仓库和 Windows 安装器均不内置真实答案。使用答案相关功能时，需要自行准备与该教程及站点课件版本匹配的本地答案包。

本地 A 版答案包用于对应的课件。`resources/verified-answers.json` 记录已与本地参考答案逐题核对的练习及摘要。连线答案可保存在本地的 `resources/local-matching-answers.json`。长视频练习会显示当前播放进度。组合填空、选择与填空混排按页面题号逐项回读。题号、控件数量或答案无法核对时会暂停对应练习，主观题标记为手动作答。

未安装本地答案包时，也可以启动工作台、添加账号和检测站点目录。依赖答案包的练习会保留站点状态，答案核验通过后才能进入正式任务。登录会话、课程状态、运行报告和本地答案资源均由 `.gitignore` 排除。自动测试使用模拟数据。

```powershell
npm.cmd test
npm.cmd run test:ui
```

回归覆盖零分跳过、历史待核验、提交响应丢失、重启后防重提、实测题量上限及账号和课程隔离。界面测试使用独立临时数据。

## Privacy policy

WeLearn Studio stores account labels, course links, task state, and run logs on the user's device. Sign-in sessions are temporary unless the user chooses to store them using Windows encryption. The Windows installer uses `%LOCALAPPDATA%\WeLearn Studio\Data` by default, and uninstalling preserves that directory.

The app connects to WE Learn and the services used by its sign-in and courseware pages when the user performs course-related actions. WeLearn Studio does not send telemetry or upload local records to the project maintainers.
