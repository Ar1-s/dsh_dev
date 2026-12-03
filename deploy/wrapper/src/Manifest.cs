using System;
using System.Globalization;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace DshInstaller
{
    internal sealed class WrapperException : Exception
    {
        public WrapperException(int exitCode, string message)
            : base(message)
        {
            ExitCode = exitCode;
        }

        public int ExitCode { get; private set; }
    }

    public sealed class InstallerInfo
    {
        public string file;
        public long size;
        public string sha256;
        public string signer;
        public string notAfter;
    }

    public sealed class PluginSource
    {
        public string type;
        public string @ref;
        public string sha256;
    }

    public sealed class PluginInfo
    {
        public string name;
        public string version;
        public PluginSource source;
        public bool enabled;
        public string license;
        public System.Collections.Generic.Dictionary<string, object> engines;
        public double sizeMB;
        public string[] pythonDeps;
    }

    public sealed class InstallManifest
    {
        public int schemaVersion;
        public string release;
        public string baseVersion;
        public InstallerInfo installer;
        public string profileDigest;
        public PluginInfo[] plugins;
        public bool internalOnly;

        public static InstallManifest Load(string payloadDirectory)
        {
            string path = Path.Combine(payloadDirectory, "install-manifest.json");
            if (!File.Exists(path))
            {
                throw new WrapperException(2, "安装包缺少 payload/install-manifest.json");
            }

            InstallManifest manifest;
            try
            {
                JavaScriptSerializer serializer = new JavaScriptSerializer();
                manifest = serializer.Deserialize<InstallManifest>(File.ReadAllText(path, Encoding.UTF8));
            }
            catch (Exception exception)
            {
                throw new WrapperException(2, "install-manifest.json 无法解析：" + exception.Message);
            }

            if (manifest == null)
            {
                throw new WrapperException(2, "install-manifest.json 内容为空");
            }

            manifest.Validate();
            return manifest;
        }

        public void Validate()
        {
            if (schemaVersion != 1)
            {
                throw new WrapperException(2, "install-manifest.json 的 schemaVersion 不是 1");
            }

            if (string.IsNullOrEmpty(release))
            {
                throw new WrapperException(2, "install-manifest.json 缺少 release");
            }

            if (string.IsNullOrEmpty(baseVersion))
            {
                throw new WrapperException(2, "install-manifest.json 缺少 baseVersion");
            }

            if (installer == null)
            {
                throw new WrapperException(2, "install-manifest.json 缺少 installer");
            }

            if (string.IsNullOrEmpty(installer.file))
            {
                throw new WrapperException(2, "install-manifest.json 缺少 installer.file");
            }

            string relative = installer.file.Replace('/', '\\');
            if (Path.IsPathRooted(relative) || relative.IndexOf("..", StringComparison.Ordinal) >= 0)
            {
                throw new WrapperException(2, "installer.file 必须是 official/ 下的相对路径");
            }

            if (!relative.StartsWith("official\\", StringComparison.OrdinalIgnoreCase))
            {
                throw new WrapperException(2, "installer.file 必须位于 official/ 目录");
            }

            if (installer.size <= 0)
            {
                throw new WrapperException(2, "install-manifest.json 的 installer.size 非法");
            }

            if (!IsSha256Hex(installer.sha256))
            {
                throw new WrapperException(2, "install-manifest.json 的 installer.sha256 非法");
            }

            if (string.IsNullOrEmpty(installer.signer))
            {
                throw new WrapperException(2, "install-manifest.json 缺少 installer.signer");
            }

            DateTimeOffset notAfter;
            if (!DateTimeOffset.TryParse(
                installer.notAfter,
                CultureInfo.InvariantCulture,
                DateTimeStyles.None,
                out notAfter))
            {
                throw new WrapperException(2, "install-manifest.json 的 installer.notAfter 非法");
            }

            if (!IsSha256HexWithPrefix(profileDigest))
            {
                throw new WrapperException(2, "install-manifest.json 的 profileDigest 非法");
            }

            if (!internalOnly)
            {
                throw new WrapperException(2, "install-manifest.json 缺少 internalOnly=true");
            }

            ValidatePlugins();
        }

        private void ValidatePlugins()
        {
            if (plugins == null || plugins.Length == 0)
            {
                throw new WrapperException(2, "install-manifest.json 缺少 plugins");
            }

            int enabledFilePlugins = 0;
            foreach (PluginInfo plugin in plugins)
            {
                if (plugin == null)
                {
                    throw new WrapperException(2, "install-manifest.json 的 plugins 包含空项");
                }

                if (string.IsNullOrEmpty(plugin.name))
                {
                    throw new WrapperException(2, "install-manifest.json 的插件项缺少 name");
                }

                if (plugin.name.IndexOf("..", StringComparison.Ordinal) >= 0 || Path.IsPathRooted(plugin.name))
                {
                    throw new WrapperException(2, "插件名不能是越界的路径：" + plugin.name);
                }

                if (string.IsNullOrEmpty(plugin.version))
                {
                    throw new WrapperException(2, "install-manifest.json 的插件 " + plugin.name + " 缺少 version");
                }

                if (plugin.source == null)
                {
                    throw new WrapperException(2, "install-manifest.json 的插件 " + plugin.name + " 缺少 source");
                }

                if (plugin.source.type != "builtin" && plugin.source.type != "file")
                {
                    throw new WrapperException(
                        2,
                        "install-manifest.json 的插件 " + plugin.name + " 的 source.type 非法");
                }

                if (string.IsNullOrEmpty(plugin.source.@ref))
                {
                    throw new WrapperException(2, "install-manifest.json 的插件 " + plugin.name + " 缺少 source.ref");
                }

                if (plugin.source.type == "file")
                {
                    if (!IsSha256Hex(plugin.source.sha256))
                    {
                        throw new WrapperException(
                            2,
                            "install-manifest.json 的插件 " + plugin.name + " 的 source.sha256 非法");
                    }

                    if (plugin.enabled)
                    {
                        enabledFilePlugins++;
                    }
                }
            }

            if (enabledFilePlugins == 0)
            {
                throw new WrapperException(2, "install-manifest.json 中没有启用的文件插件");
            }
        }

        public string InstallerPath(string baseDirectory)
        {
            string relative = installer.file.Replace('/', '\\');
            string full = Path.GetFullPath(Path.Combine(baseDirectory, relative));
            string officialDirectory = Path.GetFullPath(Path.Combine(baseDirectory, "official")) + "\\";
            if (!full.StartsWith(officialDirectory, StringComparison.OrdinalIgnoreCase))
            {
                throw new WrapperException(2, "installer.file 越出了 official/ 目录");
            }

            return full;
        }

        public static bool IsSha256Hex(string value)
        {
            if (value == null || value.Length != 64)
            {
                return false;
            }

            for (int index = 0; index < value.Length; index++)
            {
                char character = value[index];
                bool hex =
                    (character >= '0' && character <= '9') ||
                    (character >= 'a' && character <= 'f') ||
                    (character >= 'A' && character <= 'F');
                if (!hex)
                {
                    return false;
                }
            }

            return true;
        }

        public static bool IsSha256HexWithPrefix(string value)
        {
            return value != null &&
                value.Length == 7 + 64 &&
                value.StartsWith("sha256:", StringComparison.Ordinal) &&
                IsSha256Hex(value.Substring(7));
        }
    }

    public sealed class VersionInfo
    {
        public string release;
        public string baseVersion;
        public string profileDigest;
        public string installedAt;
    }

    public sealed class RuntimeInfo
    {
        public string desktopVersion;
        public string platform;
        public string arch;
    }

    internal static class JsonFiles
    {
        public static void Write(string path, object value)
        {
            string directory = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(directory))
            {
                Directory.CreateDirectory(directory);
            }

            JavaScriptSerializer serializer = new JavaScriptSerializer();
            File.WriteAllText(path, serializer.Serialize(value), new UTF8Encoding(false));
        }
    }
}
