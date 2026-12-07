using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("帝尔乾坤")]
[assembly: AssemblyProduct("帝尔乾坤 portable launcher")]
[assembly: AssemblyDescription("Portable launcher for the branded DSH desktop bundle")]
[assembly: AssemblyVersion("1.6.0.0")]
[assembly: AssemblyFileVersion("1.6.0.0")]

namespace DshPortableLauncher
{
    internal static class Program
    {
        private const string AppExeName = "DeepSeek Harness.exe";
        private const string LogName = "launcher.log";
        private const string MutexPrefix = "DSH-Portable-Launcher-";

        private static string rootDir;
        private static bool testMode;
        private static bool headless;
        private static string logPath;

        [STAThread]
        private static int Main(string[] args)
        {
            string testExe = null;
            string testRoot = null;
            foreach (string arg in args)
            {
                if (arg == "--test-mode")
                {
                    testMode = true;
                }
                else if (arg.StartsWith("--test-exe="))
                {
                    testExe = arg.Substring("--test-exe=".Length);
                }
                else if (arg.StartsWith("--root="))
                {
                    testRoot = arg.Substring("--root=".Length);
                }
            }
            headless = Environment.GetEnvironmentVariable("DSH_LAUNCHER_HEADLESS") == "1";
            string exePath = Assembly.GetExecutingAssembly().Location;
            rootDir = testRoot != null
                ? Path.GetFullPath(testRoot)
                : Path.GetDirectoryName(exePath);
            string tempDir = Path.Combine(rootDir, "temp");
            logPath = Path.Combine(tempDir, LogName);
            try
            {
                Directory.CreateDirectory(tempDir);
            }
            catch (Exception)
            {
                // Logging is best-effort; a read-only root must not kill the launch.
            }
            try
            {
                return Run(testExe);
            }
            catch (Exception ex)
            {
                Log("fatal " + ex.ToString());
                if (!testMode)
                {
                    Ui(ex.Message, true);
                }
                return 2;
            }
        }

        private static int Run(string testExe)
        {
            string appDir = Path.Combine(rootDir, "app");
            string realExe = Path.Combine(appDir, AppExeName);
            string appExe = realExe;
            if (testExe != null)
            {
                if (!testMode)
                {
                    Log("refused --test-exe without --test-mode");
                }
                else
                {
                    appExe = testExe;
                }
            }
            if (!File.Exists(appExe))
            {
                Log("missing target " + appExe);
                if (testMode)
                {
                    return 1;
                }
                Ui("Cannot find: " + appExe, true);
                return 1;
            }

            string homeDir = Path.Combine(rootDir, "home");
            string dshHome = Path.Combine(homeDir, ".dsh");
            string appData = Path.Combine(homeDir, "AppData");
            string roaming = Path.Combine(appData, "Roaming");
            string local = Path.Combine(appData, "Local");
            string userData = Path.Combine(rootDir, "user-data");
            string tempDir = Path.Combine(rootDir, "temp");
            string workDir = Path.Combine(rootDir, "work");
            Ensure(homeDir);
            Ensure(dshHome);
            Ensure(appData);
            Ensure(roaming);
            Ensure(local);
            Ensure(userData);
            Ensure(tempDir);
            Ensure(workDir);

            SetEnv("DSH_HOME", dshHome);
            SetEnv("APPDATA", roaming);
            SetEnv("LOCALAPPDATA", local);
            SetEnv("USERPROFILE", homeDir);
            SetEnv("HOME", homeDir);
            SetEnv("TEMP", tempDir);
            SetEnv("TMP", tempDir);
            SetEnv("DSH_PORTABLE_ROOT", rootDir);
            string pathNow = Environment.GetEnvironmentVariable("PATH");
            SetEnv("PATH", Path.Combine(appDir, "resources", "runtime", "bin") + ";" + (pathNow == null ? "" : pathNow));
            string[] inherited = new string[]
            {
                "ELECTRON_RUN_AS_NODE",
                "ELECTRON_NO_ATTACH_CONSOLE",
                "DSH_INSTALL_DIR",
                "DSH_NODE_EXECUTABLE",
                "DSH_PROFILE",
                "DSH_PROFILE_DIR",
                "DSH_SESSION_ID",
                "DSH_SHELL",
                "DSH_WEB_URL"
            };
            foreach (string name in inherited)
            {
                SetEnv(name, null);
            }

            Mutex mutex = null;
            if (!testMode)
            {
                bool createdNew;
                mutex = new Mutex(true, MutexPrefix + RootHash(rootDir), out createdNew);
                if (!createdNew)
                {
                    Log("already running");
                    Ui("帝尔乾坤 已在运行。", false);
                    return 0;
                }
            }

            string extra = ReadExtraArgs(Path.Combine(rootDir, "launch.ini"));
            string arguments = "--user-data-dir=\"" + userData + "\"";
            if (extra.Length > 0)
            {
                arguments = arguments + " " + extra;
            }
            Log("start " + appExe + " " + arguments);

            ProcessStartInfo psi = new ProcessStartInfo();
            string ext = Path.GetExtension(appExe).ToLowerInvariant();
            if (testMode && (ext == ".bat" || ext == ".cmd"))
            {
                psi.FileName = "cmd.exe";
                psi.Arguments = "/s /c \"\"" + appExe + "\" " + arguments + "\"";
            }
            else
            {
                psi.FileName = appExe;
                psi.Arguments = arguments;
            }
            psi.WorkingDirectory = Directory.Exists(appDir) ? appDir : rootDir;
            psi.UseShellExecute = false;
            Process proc = Process.Start(psi);
            Log("pid " + proc.Id.ToString());
            if (testMode)
            {
                if (!proc.WaitForExit(30000))
                {
                    Log("timeout waiting for test target");
                    try { proc.Kill(); } catch (Exception) { }
                    return 1;
                }
                Log("exit " + proc.ExitCode.ToString());
            }
            else
            {
                proc.WaitForExit();
                Log("exit " + proc.ExitCode.ToString());
            }
            if (mutex != null)
            {
                mutex.ReleaseMutex();
                mutex.Dispose();
            }
            return 0;
        }

        private static void Ui(string message, bool error)
        {
            if (headless)
            {
                Log("ui " + message);
                return;
            }
            MessageBox.Show(message, "帝尔乾坤", MessageBoxButtons.OK, error ? MessageBoxIcon.Error : MessageBoxIcon.Information);
        }

        private static void Ensure(string path)
        {
            Directory.CreateDirectory(path);
        }

        private static void SetEnv(string name, string value)
        {
            Environment.SetEnvironmentVariable(name, value);
        }

        private static string ReadExtraArgs(string iniPath)
        {
            if (!File.Exists(iniPath))
            {
                return "";
            }
            foreach (string raw in File.ReadAllLines(iniPath, Encoding.UTF8))
            {
                string line = raw.Trim();
                if (line.Length == 0 || line.StartsWith(";") || line.StartsWith("#"))
                {
                    continue;
                }
                int eq = line.IndexOf('=');
                if (eq <= 0)
                {
                    continue;
                }
                string key = line.Substring(0, eq).Trim();
                if (string.Compare(key, "ExtraArgs", StringComparison.OrdinalIgnoreCase) == 0)
                {
                    return line.Substring(eq + 1).Trim();
                }
            }
            return "";
        }

        private static string RootHash(string root)
        {
            SHA1 sha = SHA1.Create();
            byte[] digest = sha.ComputeHash(Encoding.UTF8.GetBytes(root.ToLowerInvariant()));
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < 8; i++)
            {
                sb.Append(digest[i].ToString("x2"));
            }
            return sb.ToString();
        }

        private static void Log(string message)
        {
            try
            {
                File.AppendAllText(
                    logPath,
                    DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + message + Environment.NewLine,
                    Encoding.UTF8);
            }
            catch (Exception)
            {
                // Best-effort log.
            }
        }
    }
}
