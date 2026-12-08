# Windows 服务部署说明

1. 将编译或下载的 `sprobe.exe` 放入 `C:\Program Files\Sprobe\sprobe.exe`，配置文件放入 `C:\ProgramData\Sprobe\config.toml`。
2. 使用管理员身份打开 PowerShell 执行安装与启动：

```powershell
powershell -ExecutionPolicy Bypass -File .\ops\windows\install.ps1
```

3. 卸载服务并清理数据/WAL 目录：

```powershell
powershell -ExecutionPolicy Bypass -File .\ops\windows\install.ps1 -Uninstall -Purge
```
