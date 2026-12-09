# WeLearn Studio Windows 安装器

在 Windows x64 上运行 `WeLearn-Studio-v0.1.0-win-x64-setup.exe`。安装器在当前用户目录安装程序，并在桌面创建 **WeLearn Studio** 快捷方式。双击快捷方式即可启动。安装包已包含 Electron，无需另装 Node.js。课程功能使用已安装的 Chrome 或 Microsoft Edge。程序数据保存在 `%LOCALAPPDATA%\WeLearn Studio\Data`，卸载程序会保留该目录。

安装器支持静默安装，适合在当前用户会话中部署。

```powershell
Start-Process .\WeLearn-Studio-v0.1.0-win-x64-setup.exe -ArgumentList '/S' -Wait
```

## 从源码构建

需要 Windows x64、Git、Node.js/npm 和 [NSIS](https://nsis.sourceforge.io/Download)。解压安装器源码到目录中，克隆应用源码对应的标签，再运行构建脚本。

```powershell
git clone --branch v0.1.0 https://github.com/luan-ajds/welearn-studio.git
powershell -NoProfile -File .\Build-WindowsInstaller.ps1 `
  -SourceRepository .\welearn-studio `
  -NsisCompiler 'C:\Program Files (x86)\NSIS\makensis.exe' `
  -OutputDirectory .\dist
```

构建脚本从指定 Git 提交读取应用源码，在打包副本中加入 Microsoft Edge 支持，然后按锁文件安装依赖并运行测试。脚本会根据 Electron 官方发布的 SHA-256 校验运行时，再打包 Windows 安装器及本源码归档。`APPLICATION-COMMIT.txt` 记录该版本所用的应用提交。源码按随附的 MIT 许可证发布，Electron 及其内置 Chromium 的许可文件随运行时分发。
