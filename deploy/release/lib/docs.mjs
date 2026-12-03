import { PackError } from "../../pack/lib/errors.mjs";

const MIT_TEXT = [
  "Permission is hereby granted, free of charge, to any person obtaining a copy",
  "of this software and associated documentation files (the \"Software\"), to deal",
  "in the Software without restriction, including without limitation the rights",
  "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell",
  "copies of the Software, and to permit persons to whom the Software is",
  "furnished to do so, subject to the following conditions:",
  "",
  "The above copyright notice and this permission notice shall be included in all",
  "copies or substantial portions of the Software.",
  "",
  "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR",
  "IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,",
  "FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE",
  "AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER",
  "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,",
  "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE",
  "SOFTWARE.",
].join("\n");

export const WRAPPER_FILE = "安装 DSH v1.5.exe";
export const NOTICE_FILE = "NOTICE.txt";
export const README_FILE = "README-安装说明.txt";
export const VERSION_FILE = "version.json";
export const SUMS_FILE = "sha256sums.txt";

export const SUPPORT_SCRIPTS = ["check-install.ps1", "restore-profile.ps1"];

const THIRD_PARTY = [
  ["Electron", "MIT", "Electron contributors / GitHub Inc."],
  ["Chromium", "BSD-3-Clause 及第三方许可", "The Chromium Authors"],
  ["Node.js", "MIT", "Node.js contributors"],
  ["pnpm", "MIT", "pnpm contributors"],
  ["Python", "PSF-2.0", "Python Software Foundation"],
  ["LibreOffice", "MPL-2.0", "The Document Foundation"],
  ["Anthropic Claude Agent SDK", "MIT", "Anthropic, PBC"],
  ["openpyxl", "MIT", "openpyxl contributors"],
  ["Pillow", "HPND", "Pillow contributors"],
];

export function unofficialSentence(company) {
  const name = String(company || "").trim();
  if (!name) throw new PackError("company name is required in the unofficial notice");
  if (/[\r\n]/.test(name)) {
    throw new PackError("company name must not contain line breaks");
  }
  return "本安装器由 " + name + " 为内部使用制作，不是 DeepSeek 官方发行。";
}

export function renderNotice({ release, baseVersion, installer, company }) {
  const lines = [
    "DSH v" + release + " 桌面发行说明（NOTICE）",
    "========================================",
    "",
    "发行版本: " + release,
    "官方基础版本: DeepSeek Harness " + baseVersion,
    "",
    unofficialSentence(company),
    "",
    "一、DeepSeek Harness",
    "--------------------",
    "DeepSeek Harness（简称 DSH）以 MIT 许可证发布。",
    "",
    "Copyright (c) 2026 DeepSeek",
    "",
    MIT_TEXT,
    "",
    "二、官方安装器与官方应用",
    "------------------------",
    "官方安装器文件: " + installer.file,
    "大小: " + installer.size + " 字节",
    "SHA-256: " + installer.sha256.toLowerCase(),
    "签名者: " + installer.signer,
    "证书有效期至: " + installer.notAfter,
    "",
    "本发行包内的官方安装器及安装后的 DeepSeek Harness 应用文件来自 DeepSeek",
    "官方发行，未做二进制修改。本安装器只在其外部增加启动器、配置覆盖层、",
    "许可与支持脚本；官方安装器自身的签名校验由启动器在安装前执行。",
    "",
    "三、第三方组件",
    "--------------",
    "官方应用与运行时包含以下第三方组件。完整许可文本随官方安装内容一同",
    "安装到应用目录，可查看 LICENSE.electron.txt、LICENSES.chromium.html，",
    "以及 resources/runtime/primary-runtime/dependencies 下的许可文件。",
    "",
  ];
  for (const [name, license, holder] of THIRD_PARTY) {
    lines.push("- " + name + " — " + license + " — " + holder);
  }
  lines.push(
    "",
    "四、内部激光工艺插件",
    "--------------------",
    "插件 @local/dsh-laser-report（版本见 payload/plugins.lock.json）标记为",
    "UNLICENSED，仅限公司内部使用，不随本安装器对外分发。该插件依赖的",
    "Python 包 openpyxl（MIT）与 Pillow（HPND）由官方运行时提供。",
    "",
    "五、发行与支持",
    "--------------",
    "本发行包由公司内部发布流程构建。启动器版本与发行版本记录在",
    "version.json 中；构建产物哈希记录在 sha256sums.txt 中。",
    "DSH 与 DeepSeek 是 DeepSeek 的商标。本发行包不是 DeepSeek 官方发行，",
    "DeepSeek 不为本发行包提供支持。",
    "",
    "如需支持，请将 check-install.ps1 的输出和安装日志提供给公司 IT 支持。",
    "",
  );
  return lines.join("\n");
}

export function renderReadme({ release, baseVersion, installer, company }) {
  const lines = [
    "DSH v" + release + " Windows 桌面版安装说明（内部）",
    "================================================",
    "",
    "发行版本: " + release,
    "官方基础版本: DeepSeek Harness " + baseVersion,
    unofficialSentence(company),
    "",
    "一、包内容",
    "----------",
    "  " + WRAPPER_FILE + "   内部安装器（启动器）",
    "  official/                 DeepSeek 官方安装器，未修改",
    "  payload/                  配置覆盖层与插件清单",
    "  NOTICE.txt                许可与第三方组件说明",
    "  README-安装说明.txt       本文件",
    "  version.json              发行版本与安装元数据",
    "  sha256sums.txt            全部文件的 SHA-256 校验值",
    "  check-install.ps1         只读安装自检脚本",
    "  restore-profile.ps1       仅恢复配置备份的脚本",
    "",
    "请保持目录结构完整，不要只复制单个文件。",
    "",
    "二、系统要求",
    "------------",
    "  - Windows 10 22H2 或 Windows 11，x64",
    "  - 普通用户即可安装，不需要管理员权限",
    "  - 安装前请确认磁盘空间充足（官方应用与运行时体积较大）",
    "  - 不需要预装 Node.js、Python 或 pnpm，官方运行时自带",
    "",
    "三、安装前校验",
    "--------------",
    "在本目录打开 PowerShell，逐行核对哈希：",
    "",
    "  Get-Content .\\sha256sums.txt | ForEach-Object {",
    "    $hash, $path = $_ -split '\\s+', 2",
    "    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLower() -ne $hash) {",
    "      Write-Error ('校验失败: ' + $path)",
    "    }",
    "  }",
    "",
    "任何一行校验失败都不要运行安装器，请重新获取发行包。",
    "Windows 或公司终端防护可能弹出提示；请先核对文件哈希与来源，",
    "不要通过关闭防护软件来绕过提示。如被策略拦截，请联系 IT。",
    "",
    "四、安装",
    "--------",
    "1. 双击运行“" + WRAPPER_FILE + "”。",
    "2. 启动器先校验官方安装器的 SHA-256 与 Authenticode 签名，再以静默方式",
    "   运行官方安装器；若静默安装失败，会回退到官方图形安装界面。",
    "3. 安装完成后，启动器会写入配置覆盖层、关闭应用内自动更新、创建桌面与",
    "   开始菜单快捷方式，并启动 DeepSeek Harness。",
    "4. 不需要手动复制 payload，也不要手动修改安装目录中的文件。",
    "",
    "五、日志、备份与状态",
    "--------------------",
    "  - 安装日志: %LOCALAPPDATA%\\DSH-v1.5\\logs\\install-<时间>.log",
    "    最多保留 10 份。",
    "  - 配置备份: %LOCALAPPDATA%\\DSH-v1.5\\backup\\profile-<时间>\\",
    "    只包含配置文件与内部插件，不含凭据、会话、工作区或附件；最多保留 5 份。",
    "  - 安装状态: %LOCALAPPDATA%\\DSH-v1.5\\version.json",
    "  - 应用安装目录: %LOCALAPPDATA%\\Programs\\DeepSeek Harness",
    "",
    "六、手动升级",
    "------------",
    "1. 完全退出 DeepSeek Harness。",
    "2. 取得新的完整发行目录，按第三节重新校验哈希。",
    "3. 运行新目录中的“" + WRAPPER_FILE + "”。",
    "4. 启动器会先备份当前配置，再安装新版本并替换受管配置块。",
    "5. 不要单独替换 app.asar、官方安装器或 payload 中的单个文件。",
    "",
    "应用内自动更新已由启动器关闭；升级必须使用完整发行目录手动执行。",
    "",
    "七、卸载",
    "--------",
    "在 Windows“设置 → 应用”中找到 DeepSeek Harness，运行官方卸载程序。",
    "卸载不会删除 %USERPROFILE%\\.dsh 中的用户数据。",
    "",
    "八、用户数据与保留",
    "------------------",
    "%USERPROFILE%\\.dsh 包含凭据、会话、工作区与附件等用户数据。",
    "安装、升级、配置备份与自检脚本都不会读取、备份或删除这些数据；",
    "卸载也不会自动删除。清理用户数据必须按公司数据政策单独处理，",
    "并且不要直接删除整个 .dsh 目录。",
    "",
    "九、支持脚本",
    "------------",
    "只读自检（不修改任何文件）：",
    "",
    "  powershell -NoProfile -ExecutionPolicy Bypass -File .\\check-install.ps1",
    "",
    "检查应用版本、自动更新是否已关闭、配置覆盖层的 5 个受管插件、",
    "内部激光插件目录、Python 依赖，以及 version.json。任一项失败时退出码非 0。",
    "如果配置文件被公司透明加密软件（如绿盾）加密，脚本会用应用自带 Node 只读",
    "读取，不需要关闭防护软件。将完整输出和最新安装日志一起提供给 IT。",
    "",
    "列出配置备份（不修改任何文件）：",
    "",
    "  powershell -NoProfile -ExecutionPolicy Bypass -File .\\restore-profile.ps1 -List",
    "",
    "恢复指定备份（应用必须已退出）：",
    "",
    "  powershell -NoProfile -ExecutionPolicy Bypass -File .\\restore-profile.ps1 -Backup profile-<时间>",
    "",
    "恢复脚本只覆盖 profile 的配置文件与内部激光插件，不接触凭据、会话、",
    "工作区或附件，也不会删除 .dsh 目录。",
    "",
    "十、故障排查",
    "------------",
    "  - 安装失败：查看 %LOCALAPPDATA%\\DSH-v1.5\\logs 下最新的安装日志。",
    "  - 应用无法启动：先运行 check-install.ps1，再提供最新日志。",
    "  - 配置异常：用 restore-profile.ps1 -List 选择安装前的备份恢复。",
    "  - 安装日志与自检输出可能包含本机路径，对外提交前请先脱敏。",
    "",
    "十一、许可",
    "----------",
    "DeepSeek Harness 以 MIT 许可证发布；第三方组件许可见 NOTICE.txt。",
    "内部激光插件为 UNLICENSED，仅限公司内部使用。",
    "",
  ];
  return lines.join("\n");
}

export function buildVersionJson({
  release,
  baseVersion,
  profileDigest,
  installer,
  wrapperSha256,
}) {
  return (
    JSON.stringify(
      {
        schemaVersion: 1,
        release,
        baseVersion,
        profileDigest,
        installer: {
          file: installer.file,
          size: installer.size,
          sha256: installer.sha256.toLowerCase(),
        },
        wrapper: {
          file: WRAPPER_FILE,
          sha256: wrapperSha256,
        },
      },
      null,
      2,
    ) + "\n"
  );
}
