# Jiance — Mihon 客户端扩展

面向 Mihon 0.20／0.21 的 Android 扩展工程，使用 TachiyomiX 1.6 接口。

当前已接入热门/浏览、搜索和最近更新卷列表，以及卷详情、标签、整卷章节和页阅读；章节下载使用同一页列表，已完成真机验证。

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

插件采用独立产品版本 `1.6.1`，与主程序版本错开，仅在插件代码变化时手动更新 `JIANCE_MIHON_VERSION`；后端单独更新不改变插件版本。Mihon API 1.6 仅用于兼容元数据，不参与产品版本。TachiyomiX 实现由 Mihon 宿主提供，不打入 APK。Manifest 声明 `tachiyomi.extension` 与上述元数据，没有启动 Activity。

## 构建

构建使用 Docker 镜像 `docker.io/beevelop/android:v2026.03.1`。镜像内置 JDK 17、Android SDK 36 与 Build Tools 36.0.0，宿主机无需安装 Android SDK。Android/AndroidX 依赖走 Google 镜像，官方仓库保留兜底；普通 Maven 依赖（含 `com.google.*`）走 public/Maven Central；JitPack 依赖按 group 路由。

首次构建前手动拉取镜像；构建脚本不会自动拉取：

```sh
docker pull docker.io/beevelop/android:v2026.03.1
```

在任务工作区根目录执行：

```sh
make package mihon
```

该命令只构建 Mihon，不会编译或打包主程序；Mihon 构建先运行单元测试，再构建 debug APK。Gradle 缓存、Gradle 发行包、Android 许可证与 debug 签名持久化在任务工作区的 `.agent-workspace/mihon-build/`：

| 目录 | 用途 |
|---|---|
| `gradle/` | Gradle 用户目录、依赖与 Wrapper 发行包缓存 |
| `sdk-licenses/` | Android SDK 许可证；挂载到 `/opt/android/licenses`，构建前由 `sdkmanager --licenses` 写入 |
| `android/` | `ANDROID_USER_HOME`，仅持久化 debug 签名 |

源码目录挂载为容器工作目录。构建成功后，脚本在任务工作区根目录创建 `release/mihon/`，将 debug APK 复制为：

```text
release/mihon/jiance-mihon-<plugin-version>-debug.apk
```

`<plugin-version>` 取自 `JIANCE_MIHON_VERSION`；当前版本为 `1.6.1`。

镜像缺失时脚本会给出拉取提示并退出。debug 签名仅用于本地安装验证，不用于正式发布。

## 目录

| 路径 | 职责 |
|---|---|
| `src/main/` | Manifest、资源、Jiance Source 与 SourceFactory |
| `gradle/` | 版本目录与 Gradle Wrapper |
| `build.sh` | Podman 隔离构建入口 |
| `build/` | 本地构建产物，不入库 |

工程产物与本地签名由 `.gitignore` 隔离。
