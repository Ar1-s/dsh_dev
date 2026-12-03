using System;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;

namespace DshInstaller
{
    internal static class Verification
    {
        public static string Sha256File(string path)
        {
            using (SHA256 sha = SHA256.Create())
            {
                using (FileStream stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
                {
                    byte[] hash = sha.ComputeHash(stream);
                    StringBuilder builder = new StringBuilder(hash.Length * 2);
                    for (int index = 0; index < hash.Length; index++)
                    {
                        builder.Append(hash[index].ToString("x2", CultureInfo.InvariantCulture));
                    }

                    return builder.ToString();
                }
            }
        }

        public static void VerifyInstaller(string path, InstallManifest manifest, InstallLog log, bool testMode)
        {
            if (!File.Exists(path))
            {
                throw new WrapperException(2, "找不到官方安装器：" + path);
            }

            FileInfo info = new FileInfo(path);
            if (info.Length != manifest.installer.size)
            {
                throw new WrapperException(
                    2,
                    "官方安装器大小不符：期望 " + manifest.installer.size.ToString(CultureInfo.InvariantCulture) +
                    " 字节，实际 " + info.Length.ToString(CultureInfo.InvariantCulture) + " 字节");
            }

            string actual = Sha256File(path);
            if (!string.Equals(actual, manifest.installer.sha256, StringComparison.OrdinalIgnoreCase))
            {
                throw new WrapperException(2, "官方安装器 SHA-256 校验失败");
            }

            log.Info("官方安装器大小与 SHA-256 校验通过");
            if (testMode)
            {
#if DSH_WRAPPER_TEST
                if (string.Equals(
                    Environment.GetEnvironmentVariable("DSH_TEST_VERIFY_SIGNATURE"),
                    "1",
                    StringComparison.Ordinal))
                {
                    log.Warn("测试模式：按要求执行 Authenticode 校验");
                    VerifyAuthenticode(path, manifest, log);
                    return;
                }
#endif
                log.Warn("测试模式：跳过 Authenticode 数字签名校验");
                return;
            }

            VerifyAuthenticode(path, manifest, log);
        }

        private static void VerifyAuthenticode(string path, InstallManifest manifest, InstallLog log)
        {
            int status = VerifyTrust(path);
            if (status != 0)
            {
                throw new WrapperException(
                    2,
                    "官方安装器数字签名无效（WinVerifyTrust 0x" + status.ToString("X8", CultureInfo.InvariantCulture) + "）");
            }

            X509Certificate2 certificate;
            try
            {
                certificate = new X509Certificate2(X509Certificate.CreateFromSignedFile(path));
            }
            catch (CryptographicException exception)
            {
                throw new WrapperException(2, "无法读取官方安装器的签名证书：" + exception.Message);
            }

            string expected = NormalizeCommonName(manifest.installer.signer);
            string actual = NormalizeCommonName(certificate.Subject);
            if (!string.Equals(expected, actual, StringComparison.OrdinalIgnoreCase))
            {
                throw new WrapperException(
                    2,
                    "官方安装器签发者不符：期望 " + expected + "，实际 " + actual);
            }

            DateTime certNotAfter = certificate.NotAfter.ToUniversalTime();
            if (DateTime.UtcNow > certNotAfter)
            {
                throw new WrapperException(2, "官方安装器签名证书已过期");
            }

            DateTimeOffset expectedNotAfter;
            if (DateTimeOffset.TryParse(
                manifest.installer.notAfter,
                CultureInfo.InvariantCulture,
                DateTimeStyles.None,
                out expectedNotAfter))
            {
                double seconds = Math.Abs((certNotAfter - expectedNotAfter.UtcDateTime).TotalSeconds);
                if (seconds > 60)
                {
                    throw new WrapperException(2, "官方安装器签名证书有效期与安装清单不符");
                }
            }

            log.Info("官方安装器 Authenticode 校验通过，签发者：" + certificate.Subject);
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WinTrustFileInfo
        {
            public int cbStruct;
            public IntPtr pcwszFilePath;
            public IntPtr hFile;
            public IntPtr pgKnownSubject;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WinTrustData
        {
            public int cbStruct;
            public IntPtr pPolicyCallbackData;
            public IntPtr pSIPClientData;
            public int dwUIChoice;
            public int fdwRevocationChecks;
            public int dwUnionChoice;
            public IntPtr pFile;
            public int dwStateAction;
            public IntPtr hWVTStateData;
            public IntPtr pwszURLReference;
            public int dwProvFlags;
            public int dwUIContext;
            public IntPtr pSignatureSettings;
        }

        [DllImport("wintrust.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern int WinVerifyTrust(
            IntPtr hwnd,
            [MarshalAs(UnmanagedType.LPStruct)] Guid actionId,
            ref WinTrustData data);

        private static int VerifyTrust(string path)
        {
            Guid action = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
            IntPtr pathPointer = IntPtr.Zero;
            IntPtr fileInfoPointer = IntPtr.Zero;
            WinTrustData data = new WinTrustData();
            try
            {
                pathPointer = Marshal.StringToHGlobalUni(path);
                WinTrustFileInfo fileInfo = new WinTrustFileInfo();
                fileInfo.cbStruct = Marshal.SizeOf(typeof(WinTrustFileInfo));
                fileInfo.pcwszFilePath = pathPointer;
                fileInfo.hFile = IntPtr.Zero;
                fileInfo.pgKnownSubject = IntPtr.Zero;

                fileInfoPointer = Marshal.AllocHGlobal(fileInfo.cbStruct);
                Marshal.StructureToPtr(fileInfo, fileInfoPointer, false);

                data.cbStruct = Marshal.SizeOf(typeof(WinTrustData));
                data.pPolicyCallbackData = IntPtr.Zero;
                data.pSIPClientData = IntPtr.Zero;
                data.dwUIChoice = 2;
                data.fdwRevocationChecks = 0;
                data.dwUnionChoice = 1;
                data.pFile = fileInfoPointer;
                data.dwStateAction = 1;
                data.hWVTStateData = IntPtr.Zero;
                data.pwszURLReference = IntPtr.Zero;
                data.dwProvFlags = 0x00001000;
                data.dwUIContext = 0;
                data.pSignatureSettings = IntPtr.Zero;

                int result = WinVerifyTrust(IntPtr.Zero, action, ref data);
                data.dwStateAction = 2;
                WinVerifyTrust(IntPtr.Zero, action, ref data);
                return result;
            }
            finally
            {
                if (fileInfoPointer != IntPtr.Zero)
                {
                    Marshal.DestroyStructure(fileInfoPointer, typeof(WinTrustFileInfo));
                    Marshal.FreeHGlobal(fileInfoPointer);
                }

                if (pathPointer != IntPtr.Zero)
                {
                    Marshal.FreeHGlobal(pathPointer);
                }
            }
        }

        public static string NormalizeCommonName(string distinguishedName)
        {
            if (distinguishedName == null)
            {
                return string.Empty;
            }

            string value = distinguishedName.Trim();
            int index = value.IndexOf("CN=", StringComparison.OrdinalIgnoreCase);
            if (index < 0)
            {
                return CollapseWhitespace(value).ToLowerInvariant();
            }

            string rest = value.Substring(index + 3);
            string commonName;
            if (rest.Length > 0 && rest[0] == '"')
            {
                StringBuilder builder = new StringBuilder();
                for (int position = 1; position < rest.Length; position++)
                {
                    char character = rest[position];
                    if (character == '\\' && position + 1 < rest.Length)
                    {
                        builder.Append(rest[position + 1]);
                        position++;
                        continue;
                    }

                    if (character == '"')
                    {
                        break;
                    }

                    builder.Append(character);
                }

                commonName = builder.ToString();
            }
            else
            {
                StringBuilder builder = new StringBuilder();
                for (int position = 0; position < rest.Length; position++)
                {
                    char character = rest[position];
                    if (character == '\\' && position + 1 < rest.Length)
                    {
                        builder.Append(rest[position + 1]);
                        position++;
                        continue;
                    }

                    if (character == ',' && StartsNewRdn(rest, position + 1))
                    {
                        break;
                    }

                    builder.Append(character);
                }

                commonName = builder.ToString();
            }

            return CollapseWhitespace(commonName).ToLowerInvariant();
        }

        private static bool StartsNewRdn(string text, int start)
        {
            int position = start;
            while (position < text.Length && char.IsWhiteSpace(text[position]))
            {
                position++;
            }

            int keyStart = position;
            while (position < text.Length &&
                (char.IsLetterOrDigit(text[position]) || text[position] == '.'))
            {
                position++;
            }

            if (position == keyStart || position >= text.Length || text[position] != '=')
            {
                return false;
            }

            return true;
        }

        private static string CollapseWhitespace(string value)
        {
            StringBuilder builder = new StringBuilder(value.Length);
            bool pendingSpace = false;
            for (int index = 0; index < value.Length; index++)
            {
                char character = value[index];
                if (char.IsWhiteSpace(character))
                {
                    if (builder.Length > 0)
                    {
                        pendingSpace = true;
                    }

                    continue;
                }

                if (pendingSpace)
                {
                    builder.Append(' ');
                    pendingSpace = false;
                }

                builder.Append(character);
            }

            return builder.ToString().Trim();
        }
    }
}
