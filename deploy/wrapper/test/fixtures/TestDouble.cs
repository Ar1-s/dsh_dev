using System;
using System.IO;
using System.Reflection;
using System.Text;

internal static class TestDouble
{
    private static int Main(string[] args)
    {
        string exe = Assembly.GetExecutingAssembly().Location;
        string dir = Path.GetDirectoryName(exe);
        string name = Path.GetFileName(exe);

        if (string.Equals(name, "DeepSeek Harness.exe", StringComparison.OrdinalIgnoreCase))
        {
            if (Environment.GetEnvironmentVariable("DSH_TEST_STANDIN_HOLD") == "1")
            {
                File.AppendAllText(
                    Path.Combine(dir, "app-hold.log"),
                    DateTime.UtcNow.ToString("o") + "|" +
                        System.Diagnostics.Process.GetCurrentProcess().Id + "\n",
                    new UTF8Encoding(false));
                System.Threading.Thread.Sleep(120000);
                return 0;
            }

            File.AppendAllText(
                Path.Combine(dir, "app-launched.log"),
                DateTime.UtcNow.ToString("o") + "|" + Environment.CurrentDirectory + "|" + string.Join(" ", args) + "\n",
                new UTF8Encoding(false));
            return 0;
        }

        File.AppendAllText(
            Path.Combine(dir, "standin.log"),
            string.Join(" ", args) + "\n",
            new UTF8Encoding(false));

        bool silent = args.Length > 0 && string.Equals(args[0], "/S", StringComparison.OrdinalIgnoreCase);
        string mode = Environment.GetEnvironmentVariable("DSH_TEST_STANDIN_MODE") ?? "ok";

        if (silent && (mode == "silent-fail" || mode == "silent-fail-cancel"))
        {
            return 1;
        }
        if (!silent && mode == "silent-fail-cancel")
        {
            return 2;
        }

        string app = Path.GetFullPath(Path.Combine(dir, "..", "..", "app"));
        Directory.CreateDirectory(app);
        string appPath = Path.Combine(app, "DeepSeek Harness.exe");
        if (Environment.GetEnvironmentVariable("DSH_TEST_STANDIN_INVALID_EXE") == "1")
        {
            File.WriteAllText(appPath, "not a valid executable\n", new UTF8Encoding(false));
        }
        else
        {
            File.Copy(exe, appPath, true);
        }

        string resources = Path.Combine(app, "resources");
        Directory.CreateDirectory(resources);
        if (Environment.GetEnvironmentVariable("DSH_TEST_STANDIN_NO_ASAR") != "1")
        {
            File.WriteAllText(
                Path.Combine(resources, "app.asar"),
                "test double app.asar\n",
                new UTF8Encoding(false));
        }

        File.WriteAllText(
            Path.Combine(resources, "app-update.yml"),
            "provider: generic\nurl: https://example.invalid/feed/\n",
            new UTF8Encoding(false));

        string runtime = Path.Combine(resources, "runtime", "primary-runtime");
        Directory.CreateDirectory(runtime);
        File.WriteAllText(
            Path.Combine(runtime, "runtime.json"),
            "{\"desktopVersion\":\"0.2.2-rc.5\",\"platform\":\"win32\",\"arch\":\"x64\",\"node\":\"24.21.0\"}\n",
            new UTF8Encoding(false));

        if (Environment.GetEnvironmentVariable("DSH_TEST_STANDIN_DISABLED_DIR") == "1")
        {
            Directory.CreateDirectory(Path.Combine(resources, "app-update.yml.disabled"));
        }

        return 0;
    }
}
