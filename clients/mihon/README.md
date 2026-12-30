# Jiance — Mihon 客户端扩展

面向 Mihon 0.20／0.21 的 Android 扩展工程，使用 TachiyomiX 1.6 接口。

当前已接入热门/浏览、搜索和最近更新卷列表，以及卷详情、标签、整卷章节和页阅读；章节下载使用同一页列表；压缩缓存未就绪时按间隔重试探测至就绪后继续；服务器地址编辑对话框支持扫描发现局域网内的 Jiance 后端并回填候选地址。

## 工程契约

| 项 | 取值 |
|---|---|
| 包名／namespace | `eu.kanade.tachiyomi.extension.all.jiance` |
| 语言 | `all` |
| 扩展名 | `Jiance` |
| Source versionId | `1` |
| 最近更新入口 | 支持 |
| 内容分级 | `0`（Safe） |
| 产品版本 | `clients/mihon/gradle.properties` 的 `JIANCE_MIHON_VERSION`（唯一来源） |
| versionName | `JIANCE_MIHON_VERSION` |
| versionCode | 插件版本 semver 计算：`major * 1_000_000 + minor * 1_000 + patch` |
| Mihon API | `1.6`（仅兼容元数据） |
| minSdk／compileSdk／targetSdk | `26`／`36`／`36` |
| JDK | `17` |
| Gradle Wrapper | `9.9.2` |
| Android Gradle Plugin | `9.5.2` |
| Kotlin | `2.4.21` |
| 扩展 API | `compileOnly("com.github.mihonapp:tachiyomix:1.6.0")` |

插件采用独立产品版本 `1.6.2`，与主程序版本错开，仅在插件代码变化时手动更新 `JIANCE_MIHON_VERSION`；后端单独更新不改变插件版本。Mihon API 1.6 仅用于兼容元数据，不参与产品版本。TachiyomiX 实现由 Mihon 宿主提供，不打入 APK。Manifest 声明 `tachiyomi.extension` 与上述元数据，没有启动 Activity。

## 构建

构建使用 Docker 镜像 `docker.io/beevelop/android:v2026.03.1`。镜像内置 JDK 17、Android SDK 36 与 Build Tools 36.0.0，宿主机无需安装 Android SDK。Android/AndroidX 依赖走 Google 镜像，官方仓库保留兜底；普通 Maven 依赖（含 `com.google.*`）走 public/Maven Central；JitPack 依赖按 group 路由。

首次构建前手动拉取镜像；构建脚本不会自动拉取：

```sh
docker pull docker.io/beevelop/android:v2026.03.1
```

在任务工作区根目录执行，按模式区分：

| 模式 | 命令 | 签名 | 产物 |
|---|---|---|---|
| 本地开发（默认） | `make package mihon` | Android debug 签名，无需凭据 | `clients/mihon/build/outputs/apk/debug/jiance-mihon-debug.apk` |
| 正式发版 | `make package mihon MIHON_BUILD=release` | release keystore | `release/mihon/jiance-mihon-<插件版本>.apk` |

两种模式都只构建 Mihon（不编译或打包主程序），先运行单元测试再构建对应 APK。Gradle 缓存、Gradle 发行包与 Android 许可证持久化在任务工作区的 `.agent-workspace/mihon-build/`：

| 目录 | 用途 |
|---|---|
| `gradle/` | Gradle 用户目录、依赖与 Wrapper 发行包缓存 |
| `sdk-licenses/` | Android SDK 许可证；挂载到 `/opt/android/licenses`，构建前由 `sdkmanager --licenses` 写入 |
| `android/` | `ANDROID_USER_HOME` |

源码目录挂载为容器工作目录；release 模式另将 `MIHON_KEYSTORE_PATH` 指向的 keystore 文件只读挂载到容器 `/keystore.jks`。`<插件版本>` 取自 `JIANCE_MIHON_VERSION`；当前版本为 `1.6.2`。

release 签名凭据从仓库根 `.env` 读取（Makefile 仅在 `MIHON_BUILD=release` 时导入并导出给构建脚本），也可经进程环境传入：

| 变量 | 含义 |
|---|---|
| `MIHON_KEYSTORE_PATH` | keystore 文件路径，本地填宿主机绝对路径 |
| `MIHON_KEYSTORE_PASSWORD` | keystore 密码 |
| `MIHON_KEY_ALIAS` | 密钥别名 |
| `MIHON_KEY_PASSWORD` | 密钥密码 |

keystore 文件不入库（仓库根 `.gitignore` 已忽略 `*.jks` / `*.keystore`，仓库任意位置均不跟踪），首次构建前在本地生成：

```sh
keytool -genkeypair -keystore /path/to/jiance-mihon-release.jks -alias jiance-mihon -keyalg RSA -keysize 2048 -validity 10000
```

命令会提示设置 keystore 密码（对应 `MIHON_KEYSTORE_PASSWORD`）与密钥密码（对应 `MIHON_KEY_PASSWORD`）；`-alias` 的值对应 `MIHON_KEY_ALIAS`。

release 模式下缺少任一变量或 keystore 文件不存在时，脚本打印缺失的变量名或路径并退出，不产出 APK。构建成功后脚本在任务工作区根目录创建 `release/mihon/` 并复制 APK。

镜像缺失时脚本会给出拉取提示并退出。

## 发布

Mihon 扩展走独立发布链路：推送 tag `mihon-v<版本>` 触发 `.github/workflows/mihon-release.yml`，构建正式签名 APK 并发布为 GitHub Release。tag 版本必须等于 `JIANCE_MIHON_VERSION`，格式不符或两者不一致时 workflow 失败、不发布。主程序 `v*` 发布不包含 APK。Release 标题与 tag 名一致，正文不自动生成，发版后在 GitHub Release 页面补充填写。

发布凭据由 GitHub Secrets 提供：

| Secret | 含义 |
|---|---|
| `MIHON_KEYSTORE_BASE64` | release keystore 文件的 base64（`base64 -w0 <keystore 路径>`） |
| `MIHON_KEYSTORE_PASSWORD` | keystore 密码 |
| `MIHON_KEY_ALIAS` | 密钥别名 |
| `MIHON_KEY_PASSWORD` | 密钥密码 |

发布的 Release 不标 latest（`--latest=false`），不顶掉主程序的 latest。

## 目录

| 路径 | 职责 |
|---|---|
| `src/main/` | Manifest、资源、Jiance Source 与 SourceFactory |
| `gradle/` | 版本目录与 Gradle Wrapper |
| `build.sh` | Docker 隔离构建入口（默认 debug，`release` 参数构建签名包） |
| `build/` | 本地构建产物，不入库 |

工程产物与本地签名由 `.gitignore` 隔离。
