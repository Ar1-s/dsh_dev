using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Web.Script.Serialization;

namespace DshInstaller
{
    internal sealed class Layout
    {
        public bool TestMode;
        public string TestRoot;
        public string BaseDirectory;
        public string PayloadDirectory;
        public string OfficialDirectory;
        public string AppDirectory;
        public string AppExecutable;
        public string V15Root;
        public string LogsDirectory;
        public string BackupRoot;
        public string DshHome;
        public string ProfileDirectory;
        public string StartMenuLnk;
        public string DesktopLnk;

        public static Layout ForOptions(Options options)
        {
            Layout layout = new Layout();
            layout.TestMode = options.TestMode;
            layout.BaseDirectory = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            layout.PayloadDirectory = Path.Combine(layout.BaseDirectory, "payload");
            layout.OfficialDirectory = Path.Combine(layout.BaseDirectory, "official");

            if (options.TestMode)
            {
                string root = Path.GetFullPath(options.TestRoot).TrimEnd('\\', '/');
                if (root.Length == 2 && root[1] == ':')
                {
                    root += "\\";
                }

                layout.TestRoot = root;
                layout.AppDirectory = Path.Combine(root, "app");
                layout.V15Root = Path.Combine(root, "localappdata", "DSH-v1.5");
                layout.DshHome = Path.Combine(root, "home", ".dsh");
                layout.StartMenuLnk = Path.Combine(root, "startmenu", "DSH v1.5.lnk");
                layout.DesktopLnk = Path.Combine(root, "desktop", "DSH v1.5.lnk");
            }
            else
            {
                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                layout.AppDirectory = Path.Combine(localAppData, "Programs", "DeepSeek Harness");
                layout.V15Root = Path.Combine(localAppData, "DSH-v1.5");
                string dshHome = Environment.GetEnvironmentVariable("DSH_HOME");
                if (string.IsNullOrEmpty(dshHome))
                {
                    dshHome = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                        ".dsh");
                }

                layout.DshHome = dshHome;
                layout.StartMenuLnk = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                    "DSH v1.5.lnk");
                layout.DesktopLnk = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                    "DSH v1.5.lnk");
            }

            layout.AppExecutable = Path.Combine(layout.AppDirectory, "DeepSeek Harness.exe");
            layout.ProfileDirectory = Path.Combine(layout.DshHome, "profiles", "desktop");
            layout.LogsDirectory = Path.Combine(layout.V15Root, "logs");
            layout.BackupRoot = Path.Combine(layout.V15Root, "backup");
            if (options.TestMode)
            {
                layout.EnsureConfined();
            }

            return layout;
        }

        public void EnsureConfined()
        {
            string prefix = TestRoot + "\\";
            string[] paths = new string[]
            {
                BaseDirectory,
                PayloadDirectory,
                OfficialDirectory,
                AppDirectory,
                AppExecutable,
                V15Root,
                LogsDirectory,
                BackupRoot,
                DshHome,
                ProfileDirectory,
                StartMenuLnk,
                DesktopLnk
            };
            foreach (string path in paths)
            {
                string full = Path.GetFullPath(path);
                if (!full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                {
                    throw new WrapperException(8, "测试模式路径越界：" + path);
                }
            }
        }
    }

    internal sealed class Installer
    {
        private readonly Options options;
        private readonly Layout layout;
        private InstallLog log;

        public Installer(Options options)
        {
            this.options = options;
            layout = Layout.ForOptions(options);
        }

        public Action<string> Progress { get; set; }

        public string FailureMessage { get; private set; }

        public string LogPath
        {
            get { return log == null ? null : log.Path; }
        }

        public int Run()
        {
            try
            {
                log = InstallLog.Open(layout.LogsDirectory);
                log.Info("DSH v1.5 安装器启动；测试模式=" + (layout.TestMode ? "是" : "否"));
                Report("检查运行环境");
                CheckEnvironment();

                Report("读取安装清单");
                InstallManifest manifest = InstallManifest.Load(layout.PayloadDirectory);
                log.Info("release=" + manifest.release + " baseVersion=" + manifest.baseVersion);

                Report("校验安装包内容");
                ProfileInstaller.ValidatePayloadProfile(layout, manifest, log);

                Report("校验官方安装器");
                string installerPath = manifest.InstallerPath(layout.BaseDirectory);
                Verification.VerifyInstaller(installerPath, manifest, log, layout.TestMode);

                Report("运行官方安装器（静默）");
                int code = RunInstaller(installerPath, "/S");
                if (code != 0)
                {
                    log.Warn("官方安装器 /S 返回 " + code.ToString(CultureInfo.InvariantCulture) + "，改为启动图形界面");
                    Report("静默安装失败，等待官方安装器界面");
                    code = RunInstaller(installerPath, "");
                    if (code != 0)
                    {
                        throw new WrapperException(
                            3,
                            "官方安装器未完成安装（返回码 " + code.ToString(CultureInfo.InvariantCulture) + "）");
                    }
                }

                Report("校验官方应用");
                VerifyApplication(manifest);

                Report("检查 DSH 配置目录");
                EnsureWritableDirectory(layout.DshHome);
                EnsureWritableDirectory(Path.Combine(layout.DshHome, "profiles"));

                Report("备份并安装 profile");
                ProfileInstaller.Install(layout, manifest, log);

                Report("停用应用内更新");
                DisableUpdater();

                Report("写入安装状态");
                WriteInstallState(manifest);

                Report("创建快捷方式");
                Shortcuts.Create(layout.StartMenuLnk, layout.AppExecutable, layout.AppDirectory, log);
                Shortcuts.Create(layout.DesktopLnk, layout.AppExecutable, layout.AppDirectory, log);

                Report("启动 DSH");
                LaunchApplication();

                log.Info("安装完成");
                Report("安装完成");
                return 0;
            }
            catch (WrapperException exception)
            {
                FailureMessage = exception.Message;
                SafeError(exception.Message);
                return exception.ExitCode;
            }
            catch (Exception exception)
            {
                FailureMessage = "安装失败：" + exception.Message;
                SafeError("未预期的安装异常：" + exception);
                return 1;
            }
            finally
            {
                if (log != null)
                {
                    log.Dispose();
                }
            }
        }

        private void CheckEnvironment()
        {
            if (Environment.OSVersion.Platform != PlatformID.Win32NT)
            {
                throw new WrapperException(8, "只支持 Windows 系统");
            }

            if (!Environment.Is64BitOperatingSystem || !Environment.Is64BitProcess)
            {
                throw new WrapperException(8, "只支持 64 位 Windows");
            }

            Version windows = Environment.OSVersion.Version;
            if (windows.Major < 10 || (windows.Major == 10 && windows.Build < 17763))
            {
                throw new WrapperException(8, "只支持 Windows 10 1809 及以上版本");
            }

            if (!Directory.Exists(layout.PayloadDirectory))
            {
                throw new WrapperException(2, "安装包缺少 payload 目录");
            }

            List<string> running = FindRunningApplications();
            if (running.Count > 0)
            {
                log.Warn("检测到正在运行的 DeepSeek Harness：" + string.Join("；", running.ToArray()));
                throw new WrapperException(7, "DeepSeek Harness 正在运行，请先关闭应用后重试");
            }

            string appParent = Path.GetDirectoryName(layout.AppDirectory);
            EnsureWritableDirectory(appParent);
            EnsureWritableDirectory(layout.V15Root);

            string driveRoot = Path.GetPathRoot(Path.GetFullPath(layout.AppDirectory));
            DriveInfo drive = new DriveInfo(driveRoot);
            if (!drive.IsReady)
            {
                throw new WrapperException(8, "目标磁盘不可用：" + driveRoot);
            }

            const long requiredBytes = 2560L * 1024L * 1024L;
            if (drive.AvailableFreeSpace < requiredBytes)
            {
                throw new WrapperException(8, "目标磁盘剩余空间不足 2.5 GB");
            }

            log.Info("运行环境检查通过；目标磁盘剩余 " +
                (drive.AvailableFreeSpace / (1024L * 1024L)).ToString(CultureInfo.InvariantCulture) + " MB");
        }

        private List<string> FindRunningApplications()
        {
            List<string> matches = new List<string>();
            foreach (Process process in Process.GetProcessesByName("DeepSeek Harness"))
            {
                try
                {
                    if (!layout.TestMode)
                    {
                        matches.Add(process.ProcessName);
                        continue;
                    }

                    string path = process.MainModule.FileName;
                    if (path != null &&
                        path.StartsWith(layout.TestRoot + "\\", StringComparison.OrdinalIgnoreCase))
                    {
                        matches.Add(path);
                    }
                }
                catch (Exception)
                {
                    // 读不到进程路径时忽略；测试模式只认 test-root 内的进程。
                }
                finally
                {
                    process.Dispose();
                }
            }

            return matches;
        }

        private static void EnsureWritableDirectory(string directory)
        {
            try
            {
                Directory.CreateDirectory(directory);
                string probe = Path.Combine(directory, ".dsh-write-probe-" + Guid.NewGuid().ToString("N"));
                File.WriteAllText(probe, "probe");
                File.Delete(probe);
            }
            catch (Exception exception)
            {
                throw new WrapperException(8, "目录不可写：" + directory + "（" + exception.Message + "）");
            }
        }

        private int RunInstaller(string path, string arguments)
        {
            ProcessStartInfo startInfo = new ProcessStartInfo(path, arguments);
            startInfo.UseShellExecute = false;
            startInfo.WorkingDirectory = Path.GetDirectoryName(path);
            using (Process process = Process.Start(startInfo))
            {
                const int timeoutMilliseconds = 30 * 60 * 1000;
                if (!process.WaitForExit(timeoutMilliseconds))
                {
                    throw new WrapperException(3, "官方安装器长时间没有结束，已停止等待");
                }

                log.Info(
                    "官方安装器结束（参数：" + (arguments.Length == 0 ? "<无>" : arguments) +
                    "），退出码 " + process.ExitCode.ToString(CultureInfo.InvariantCulture));
                return process.ExitCode;
            }
        }

        private void VerifyApplication(InstallManifest manifest)
        {
            if (!File.Exists(layout.AppExecutable))
            {
                throw new WrapperException(4, "官方安装器结束后找不到 DeepSeek Harness.exe");
            }

            FileInfo info = new FileInfo(layout.AppExecutable);
            if (info.Length <= 0)
            {
                throw new WrapperException(4, "DeepSeek Harness.exe 为空文件");
            }

            string asarPath = Path.Combine(layout.AppDirectory, "resources", "app.asar");
            if (!File.Exists(asarPath) || new FileInfo(asarPath).Length <= 0)
            {
                throw new WrapperException(4, "找不到官方应用的 resources/app.asar");
            }

            string runtimePath = Path.Combine(
                layout.AppDirectory,
                "resources",
                "runtime",
                "primary-runtime",
                "runtime.json");
            if (!File.Exists(runtimePath))
            {
                throw new WrapperException(4, "找不到官方应用的 runtime.json");
            }

            RuntimeInfo runtime;
            try
            {
                JavaScriptSerializer serializer = new JavaScriptSerializer();
                runtime = serializer.Deserialize<RuntimeInfo>(File.ReadAllText(runtimePath));
            }
            catch (Exception exception)
            {
                throw new WrapperException(4, "runtime.json 无法解析：" + exception.Message);
            }

            if (runtime == null || runtime.desktopVersion != manifest.baseVersion)
            {
                throw new WrapperException(
                    4,
                    "官方应用版本与安装清单不符：期望 " + manifest.baseVersion +
                    "，实际 " + (runtime == null ? "<空>" : runtime.desktopVersion));
            }

            if (!string.Equals(runtime.platform, "win32", StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(runtime.arch, "x64", StringComparison.OrdinalIgnoreCase))
            {
                throw new WrapperException(
                    4,
                    "官方应用平台不符：期望 win32/x64，实际 " + runtime.platform + "/" + runtime.arch);
            }

            log.Info("官方应用校验通过：desktopVersion=" + runtime.desktopVersion);
        }

        private void WriteInstallState(InstallManifest manifest)
        {
            Directory.CreateDirectory(layout.V15Root);
            string source = Path.Combine(layout.PayloadDirectory, "install-manifest.json");
            string destination = Path.Combine(layout.V15Root, "install-manifest.json");
            File.Copy(source, destination, true);

            VersionInfo version = new VersionInfo();
            version.release = manifest.release;
            version.baseVersion = manifest.baseVersion;
            version.profileDigest = manifest.profileDigest;
            version.installedAt = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
            JsonFiles.Write(Path.Combine(layout.V15Root, "version.json"), version);
            log.Info("已写入安装状态：" + destination);
        }

        private void DisableUpdater()
        {
            string updateFile = Path.Combine(layout.AppDirectory, "resources", "app-update.yml");
            string disabledFile = updateFile + ".disabled";
            try
            {
                if (File.Exists(updateFile))
                {
                    if (File.Exists(disabledFile))
                    {
                        File.Delete(disabledFile);
                    }

                    File.Move(updateFile, disabledFile);
                    log.Info("已重命名 app-update.yml -> app-update.yml.disabled");
                }

                if (File.Exists(updateFile))
                {
                    throw new WrapperException(6, "app-update.yml 仍然存在，无法停用应用内更新");
                }

                if (!File.Exists(disabledFile))
                {
                    throw new WrapperException(6, "找不到 app-update.yml.disabled，无法确认应用内更新已停用");
                }
            }
            catch (WrapperException)
            {
                throw;
            }
            catch (Exception exception)
            {
                throw new WrapperException(6, "无法停用应用内更新：" + exception.Message);
            }
        }

        private void LaunchApplication()
        {
            try
            {
                ProcessStartInfo startInfo = new ProcessStartInfo(layout.AppExecutable);
                startInfo.UseShellExecute = true;
                startInfo.WorkingDirectory = layout.AppDirectory;
                Process.Start(startInfo);
                log.Info("已启动 DSH：" + layout.AppExecutable);
            }
            catch (Exception exception)
            {
                log.Warn("启动 DSH 失败：" + exception.Message);
                throw new WrapperException(
                    9,
                    "DSH v1.5 已安装，但启动失败。请从开始菜单启动；若仍失败，请附日志联系支持。");
            }
        }

        private void Report(string message)
        {
            log.Info(message);
            Action<string> handler = Progress;
            if (handler == null)
            {
                return;
            }

            try
            {
                handler(message);
            }
            catch (Exception exception)
            {
                log.Warn("更新安装界面失败：" + exception.Message);
            }
        }

        private void SafeError(string message)
        {
            if (log != null)
            {
                log.Error(message);
            }
        }
    }
}
