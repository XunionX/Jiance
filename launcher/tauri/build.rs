//! 桌面壳构建脚本。按目标平台门控：Linux 宿主原生构建（纯逻辑单元测试）跳过
//! tauri-build；交叉到 Windows 时正常执行。桌面前端产物经两段式 dist 打包产出
//! `launcher/tauri/dist-desktop`（第二段以 root 相对缩略图 URL 重产出，空串
//! `VITE_THUMBNAIL_BASE_URL` 构建参数），供壳 RustEmbed 内嵌使用。
fn main() {
    // 构建脚本本体按宿主平台编译，须以 Cargo 按目标平台注入的 CARGO_CFG_WINDOWS 门控
    if std::env::var("CARGO_CFG_WINDOWS").is_ok() {
        tauri_build::build()
    }
}
