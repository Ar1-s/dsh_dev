import { PackError } from "./errors.mjs";

export const RELEASE_VERSION = "1.5.0";
export const PROFILE_NAME = "dsh-v15-desktop";

export const INSTALLER = Object.freeze({
  file: "official/deepseek-harness-0.2.2-rc.5-win-x64.exe",
  size: 299593552,
  sha256:
    "013e28bc8c714749331308386d814108336851914d243aa6bcfd14de1ab30923",
  signer: "CN=Hangzhou DeepSeek Artificial Intelligence Co., Ltd.",
  notAfter: "2027-09-01T16:49:44+08:00",
});

export function installerBaseVersion() {
  const match = /^official\/deepseek-harness-(.+)-win-x64\.exe$/.exec(
    INSTALLER.file,
  );
  if (!match) {
    throw new PackError(
      "installer file is not a supported official installer name: " +
        INSTALLER.file,
    );
  }
  return match[1];
}

export function assertReleaseBaseVersion(baseVersion) {
  const expected = installerBaseVersion();
  if (baseVersion !== expected) {
    throw new PackError(
      "lock baseVersion " +
        baseVersion +
        " does not match installer " +
        INSTALLER.file +
        " (expected " +
        expected +
        ")",
    );
  }
}
