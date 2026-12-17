// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 桌面壳存储接管的纯逻辑模块：数据目录路径解析、localStorage 快照文件的读取 /
//! 编解码 / 原子落盘、index.html 的存储接管脚本生成与注入。不依赖平台专属设施，
//! 可在任意平台编译与单元测试；Windows 运行时接线见 win_impl.rs。
//!
//! 能力：
//! - 快照落盘：`<数据目录>/frontend-storage/local-storage.json` 承载全部 localStorage
//!   键值；写入为原子落盘（先写唯一命名临时文件再 rename），并发安全
//! - 快照读取：文件不存在或解析失败时以空快照启动；损坏文件改名保留现场
//! - 存储接管脚本：基于当前磁盘快照生成并在 index.html 顶部注入，替换原生 localStorage
//!
//! 契约：快照写入失败返回 [`std::io::Error`] 上交调用方处理，不静默。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};
use log::{error, warn};

/// 应用名：桌面发布构建不注入 `JIANCE_APP_NAME`，恒为 "jiance"。
const APP_NAME: &str = "jiance";

/// 快照文件相对数据目录的子目录名。
pub const STORAGE_DIR_NAME: &str = "frontend-storage";

/// 快照文件名：单个 JSON 文件承载全部 localStorage 键值。
pub const SNAPSHOT_FILE_NAME: &str = "local-storage.json";

/// 注入脚本的标识串（错误覆盖层文案与控制台报错均携带，便于定位）。
/// 字面量内嵌于注入脚本模板与单元测试中，非测试检查构建无代码引用。
#[allow(dead_code)]
pub const STORAGE_SHIM_MARKER: &str = "__JIANCE_STORAGE_TAKEOVER__";

/// `/__internal/storage` 请求体大小上限（16MB；进度 map 可能增长，给足余量）。
/// 仅协议处理器（Windows 专属）引用，非 Windows 测试构建不引用而标注 dead_code 豁免。
#[allow(dead_code)]
pub const STORAGE_BODY_LIMIT: usize = 16 * 1024 * 1024;

/// 壳默认数据目录 = 系统数据目录 + 应用名（Linux 下 `~/.local/share/jiance`
/// 形态）。桌面发布构建不注入 `JIANCE_APP_NAME`，应用名恒为 [`APP_NAME`]。
pub fn default_data_dir() -> PathBuf {
    directories::ProjectDirs::from("", "", APP_NAME)
        .expect("Failed to determine project directories")
        .data_dir()
        .to_path_buf()
}

/// 前端存储子目录：`<数据目录>/frontend-storage/`
pub fn storage_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(STORAGE_DIR_NAME)
}

/// 快照文件路径：`<数据目录>/frontend-storage/local-storage.json`
pub fn snapshot_path(data_dir: &Path) -> PathBuf {
    storage_dir(data_dir).join(SNAPSHOT_FILE_NAME)
}

/// 启动时确保前端存储子目录存在。
/// 失败由调用方显式报错终止启动，不做静默回退。
pub fn ensure_storage_dir(data_dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(storage_dir(data_dir))
}

/// 把快照 JSON 值还原为 localStorage 字符串形态：字符串原样使用，
/// 其余原生 JSON 值序列化为紧凑字符串。
pub fn snapshot_value_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// 把 localStorage 字符串编码为快照 JSON 值：可 `JSON.parse` 则存原生 JSON
/// 形态，否则以字符串形态存。
pub fn string_to_snapshot_value(s: &str) -> Value {
    serde_json::from_str(s).unwrap_or_else(|_| Value::String(s.to_string()))
}

fn snapshot_to_json(snapshot: &BTreeMap<String, String>) -> Value {
    let mut obj = Map::new();
    for (k, v) in snapshot {
        obj.insert(k.clone(), string_to_snapshot_value(v));
    }
    Value::Object(obj)
}

/// 读快照 → 内存中的 localStorage 键值表（BTreeMap 保证稳定顺序）。
/// 文件不存在或读取 IO 错误 → 以空快照启动（IO 错误打印告警）；解析失败 →
/// 原文件改名保留为 `.corrupt-<毫秒时间戳>` 后以空快照启动（保留现场，不被坏文件锁死）。
pub fn read_snapshot(path: &Path) -> BTreeMap<String, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => match serde_json::from_str::<Map<String, Value>>(&text) {
            Ok(map) => map
                .iter()
                .map(|(k, v)| (k.clone(), snapshot_value_to_string(v)))
                .collect(),
            Err(e) => {
                warn!(
                    "存储快照解析失败（{}），保留原文件为 .corrupt-* 后以空快照启动: {e}",
                    path.display()
                );
                quarantine_corrupt(path);
                BTreeMap::new()
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
        Err(e) => {
            warn!("读取存储快照失败（{}），以空快照启动: {e}", path.display());
            BTreeMap::new()
        }
    }
}

/// 把损坏的快照文件改名保留：`local-storage.json.corrupt-<毫秒时间戳>`，
/// 目标已存在时追加 `-<序号>` 重试。
fn quarantine_corrupt(path: &Path) {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let file_name = match path.file_name().and_then(|n| n.to_str()) {
        Some(n) => n.to_string(),
        None => return,
    };
    for suffix in [0u32, 1, 2, 3] {
        let dest_name = if suffix == 0 {
            format!("{file_name}.corrupt-{ts}")
        } else {
            format!("{file_name}.corrupt-{ts}-{suffix}")
        };
        let dest = path.with_file_name(dest_name);
        if dest.exists() {
            continue;
        }
        if std::fs::rename(path, &dest).is_ok() {
            return;
        }
    }
    error!("无法保留损坏快照文件 {}", path.display());
}

/// 快照落盘临时文件的进程内序号：每次生成临时名原子递增，同进程内的并发
/// 落盘各持独立临时文件（u64 宽度进程生命周期内不回绕）。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 快照落盘的唯一临时路径：`<名>.json.tmp-<pid>-<序号>`。pid 区分多进程，
/// 原子递增序号区分同进程内每一次写入——共享临时名会让并发 rename 互相踩踏
/// （前一次 rename 已把临时文件改名走，后一次 rename 因目标不存在而失败）。
fn next_tmp_path(path: &Path) -> PathBuf {
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    path.with_extension(format!("json.tmp-{}-{seq}", std::process::id()))
}

/// 全量快照原子落盘：先写同目录唯一命名临时文件再 rename 到目标，避免半写损坏。
/// 父目录不存在时自动创建（对齐启动时 ensure_storage_dir 的兜底）。
/// 文件内容为 pretty-print JSON（第一级 key = localStorage 键名）。
/// 并发安全：临时名经 pid + 进程内序号保证每次写唯一，多线程同时落盘同一目标
/// 时全部成功，最终内容为其中一次写入的完整快照（rename 原子替换、后写者胜出）。
pub fn write_snapshot(path: &Path, snapshot: &BTreeMap<String, String>) -> std::io::Result<()> {
    let pretty = serde_json::to_string_pretty(&snapshot_to_json(snapshot))
        .expect("snapshot serialization cannot fail");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = next_tmp_path(path);
    std::fs::write(&tmp, pretty.as_bytes())?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

/// 注入脚本模板。`__SNAPSHOT_JSON__` 由 [`build_storage_script`] 在响应期替换为
/// 当前磁盘快照（已做内联安全转义）。快照值解码与脚本内 `enc()` 编码对称：
/// 字符串原样入内存、对象经 `JSON.stringify` 还原为字符串形态——与壳侧编解码
/// [`string_to_snapshot_value`] / [`snapshot_value_to_string`] 互逆，不得退化为 `[object Object]`。
const SHIM_TEMPLATE: &str = r#"<script>(function(){
'use strict';
var MARK='__JIANCE_STORAGE_TAKEOVER__';
var SNAPSHOT=__SNAPSHOT_JSON__;
function fail(msg){
  try{console.error(MARK,msg);}catch(_e){}
  try{
    var d=document.createElement('div');
    d.setAttribute('data-jiance-storage-error','1');
    d.style.cssText='position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483647;background:#141414;color:#f2f2f2;padding:40px;font:14px/1.7 ui-monospace,monospace;white-space:pre-wrap;overflow:auto;';
    d.textContent='简册桌面版存储初始化失败：'+msg+'\n\n'
      +'前端存储（localStorage）无法被应用接管，应用已停止加载以避免数据写入不可持久化的位置。\n'
      +'请截图本页面并联系开发者。\n\n['+MARK+']';
    (document.body||document.documentElement).appendChild(d);
    try{window.stop();}catch(_e2){}
  }catch(_e3){}
  throw new Error(MARK+': '+msg);
}
var mem=new Map();
Object.keys(SNAPSHOT).forEach(function(k){
  var v=SNAPSHOT[k];
  mem.set(k,(typeof v==='string')?v:JSON.stringify(v));
});
function enc(s){
  try{return JSON.parse(s);}catch(_e){return s;}
}
function persist(){
  var obj={};
  mem.forEach(function(v,k){obj[k]=enc(v);});
  fetch('/__internal/storage',{
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify(obj)
  }).catch(function(e){console.warn(MARK,'persist failed:',e);});
}
function schedulePersist(){
  Promise.resolve().then(persist);
}
var shim={
  getItem:function(k){k=String(k);return mem.has(k)?mem.get(k):null;},
  setItem:function(k,v){k=String(k);v=String(v);mem.set(k,v);schedulePersist();},
  removeItem:function(k){k=String(k);mem.delete(k);schedulePersist();},
  key:function(i){
    i=Number(i);
    if(!Number.isInteger(i)||i<0)return null;
    var n=0,r=null;
    mem.forEach(function(_v,k){if(n++===i)r=k;});
    return r;
  },
  clear:function(){mem.clear();schedulePersist();}
};
try{
  Object.defineProperty(shim,'length',{get:function(){return mem.size;}});
}catch(_e){}
try{
  Object.defineProperty(window,'localStorage',{
    value:shim,writable:false,configurable:false,enumerable:true
  });
}catch(e){
  fail('replace window.localStorage failed: '+(e&&e.message?e.message:e));
}
if(window.localStorage!==shim){
  fail('self-check failed: window.localStorage !== shim');
}
})();</script>"#;

/// 基于当前磁盘快照生成注入脚本内容。
///
/// 快照以 JS 对象字面量（即 JSON 文本）内联；`<` 转义为 `\u003c` 防止
/// 快照字符串中出现 `</script>` 提前闭合标签（U+2028/U+2029 一并转义）。
pub fn build_storage_script(snapshot: &BTreeMap<String, String>) -> String {
    let json = serde_json::to_string(&snapshot_to_json(snapshot))
        .expect("snapshot serialization cannot fail");
    let safe_json = escape_for_inline_script(&json);
    SHIM_TEMPLATE.replace("__SNAPSHOT_JSON__", &safe_json)
}

/// 在 index.html 的 `<head>` 顶部注入接管脚本（含 SPA 回退返回的 index.html；
/// 静态资源命中不走此函数）。找不到 `<head>` 标签时整体前置。
pub fn inject_storage_script(html: &str, snapshot: &BTreeMap<String, String>) -> String {
    let script = build_storage_script(snapshot);
    let insert_at = html
        .find("<head")
        .and_then(|start| html[start..].find('>').map(|rel| start + rel + 1))
        .unwrap_or(0);
    let mut out = String::with_capacity(html.len() + script.len());
    out.push_str(&html[..insert_at]);
    out.push_str(&script);
    out.push_str(&html[insert_at..]);
    out
}

/// 内联脚本安全转义：`<` → `\u003c`、U+2028/U+2029 → `\u2028`/`\u2029`。
fn escape_for_inline_script(json: &str) -> String {
    let mut out = String::with_capacity(json.len());
    for c in json.chars() {
        match c {
            '<' => out.push_str("\\u003c"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            _ => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_json_value_keeps_native_form() {
        // 可 JSON.parse 的值 → 原生 JSON 形态落盘，读回归还等价字符串
        let mut snap = BTreeMap::new();
        snap.insert(
            "jiance-settings".to_string(),
            r#"{"state":{"values":{"gallery.page_size":"24"}},"version":0}"#.to_string(),
        );
        snap.insert(
            "jiance-progress".to_string(),
            r#"{"12":{"lastPage":3,"finished":false}}"#.to_string(),
        );

        let encoded = snapshot_to_json(&snap);
        let enc_map = encoded.as_object().unwrap();
        assert!(enc_map["jiance-settings"].is_object());
        assert_eq!(
            enc_map["jiance-progress"]["12"]["lastPage"],
            serde_json::json!(3)
        );

        let decoded: BTreeMap<String, String> = encoded
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), snapshot_value_to_string(v)))
            .collect();
        assert_eq!(decoded, snap);
    }

    #[test]
    fn roundtrip_non_json_string_stays_string() {
        // 不可 JSON.parse 的字符串（含空串）→ 以字符串形态落盘，读回逐字节一致
        let mut snap = BTreeMap::new();
        snap.insert("plain".to_string(), "not json {".to_string());
        snap.insert("empty".to_string(), String::new());
        snap.insert("flag".to_string(), "1".to_string());

        let encoded = snapshot_to_json(&snap);
        let enc_map = encoded.as_object().unwrap();
        assert_eq!(enc_map["plain"], serde_json::json!("not json {"));
        assert_eq!(enc_map["empty"], serde_json::json!(""));
        // 数字样字符串按 JSON 数值存储，读回还原为字符串形式
        assert_eq!(enc_map["flag"], serde_json::json!(1));

        let flag_back = snapshot_value_to_string(&enc_map["flag"]);
        assert_eq!(flag_back, "1");
        let plain_back = snapshot_value_to_string(&enc_map["plain"]);
        assert_eq!(plain_back, "not json {");
    }

    #[test]
    fn scalar_values_roundtrip() {
        for (raw, stored, back) in [
            ("null", serde_json::json!(null), "null"),
            ("true", serde_json::json!(true), "true"),
            ("42", serde_json::json!(42), "42"),
            (
                "[1,2]",
                serde_json::json!([1, 2]),
                "[1,2]",
            ),
        ] {
            let v = string_to_snapshot_value(raw);
            assert_eq!(v, stored, "encoding of {raw:?}");
            assert_eq!(snapshot_value_to_string(&v), back, "decoding of {raw:?}");
        }
    }

    #[test]
    fn tmp_names_unique_across_successive_calls() {
        // 只构造路径、不触文件系统：临时名由 next_tmp_path 纯字符串派生
        let path = snapshot_path(Path::new("data"));
        let mut seen = std::collections::HashSet::new();
        for _ in 0..256 {
            assert!(
                seen.insert(next_tmp_path(&path)),
                "临时名必须每次写唯一"
            );
        }
        // 命名形态：<名>.tmp-<pid>-<序号>（SNAPSHOT_FILE_NAME 自带 .json 后缀，
        // with_extension 在其 stem 上追加，序号为十进制数字、不依赖起点值）
        let sample = next_tmp_path(&path)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_string();
        let suffix = sample
            .strip_prefix(&format!("{SNAPSHOT_FILE_NAME}.tmp-"))
            .expect("临时名应为 <名>.tmp-<pid>-<序号> 形态");
        let digits = suffix
            .split_once('-')
            .map(|(pid_part, seq)| {
                assert_eq!(pid_part, std::process::id().to_string(), "应携带 pid 段");
                seq
            })
            .expect("应为 <pid>-<seq> 双段后缀");
        assert!(!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()));
    }

    #[test]
    fn injected_script_contains_marker_and_snapshot_data_before_head_content() {
        let html = "<!doctype html><html lang=\"en\"><head><meta charset=\"UTF-8\" />"
            .to_string()
            + "<title>简册</title></head><body></body></html>";
        let mut snap = BTreeMap::new();
        snap.insert(
            "jiance-progress".to_string(),
            r#"{"vol":{"lastPage":5}}"#.to_string(),
        );

        let out = inject_storage_script(&html, &snap);
        assert!(out.contains(STORAGE_SHIM_MARKER));
        assert!(out.contains("defineProperty(window,'localStorage'"));
        // 快照数据以内联对象形态出现（引号经 JSON 序列化）
        assert!(out.contains(r#"{"vol":{"lastPage":5}}"#));
        // 注入点在 <head> 之后、原有 head 内容之前
        let head_meta = out.find("<meta charset").unwrap();
        let marker_pos = out.find(STORAGE_SHIM_MARKER).unwrap();
        assert!(marker_pos < head_meta, "脚本必须位于 head 顶部");
    }

    #[test]
    fn injected_script_escapes_script_closing_sequences() {
        let html = "<html><head></head><body></body></html>";
        let mut snap = BTreeMap::new();
        snap.insert("evil".to_string(), "</script><script>alert(1)</script>".to_string());

        let out = inject_storage_script(html, &snap);
        // 快照内的 </script> 必须被转义，不得提前闭合注入脚本标签
        assert!(out.contains("\\u003c/script"));
    }

    #[test]
    fn inject_without_head_tag_prepends() {
        let html = "<div>no head here</div>".to_string();
        let out = inject_storage_script(&html, &BTreeMap::new());
        assert!(out.starts_with("<script>"));
        assert!(out.ends_with(html.as_str()));
    }

    #[test]
    fn empty_snapshot_still_injects_working_shim() {
        let html = "<html><head></head><body></body></html>";
        let out = inject_storage_script(html, &BTreeMap::new());
        assert!(out.contains("var SNAPSHOT={}"));
        assert!(out.contains("self-check"));
    }

    #[test]
    fn shim_decodes_snapshot_values_symmetrically() {
        let script = build_storage_script(&BTreeMap::new());
        // 对称解码：字符串原样入内存，对象/其他类型经 JSON.stringify 还原为
        // localStorage 字符串形态（与 persist 的 enc 编码互逆）
        assert!(script.contains("(typeof v==='string')?v:JSON.stringify(v)"));
        assert!(
            !script.contains("String(SNAPSHOT"),
            "不得再出现 String 强转（会把对象值退化为 \"[object Object]\"）"
        );
    }

    #[test]
    fn object_valued_snapshot_injects_object_form_for_stringify_decode() {
        let html = "<html><head></head><body></body></html>";
        let mut snap = BTreeMap::new();
        snap.insert(
            "jiance-settings".to_string(),
            r#"{"state":{"values":{"a":"1"}},"version":0}"#.to_string(),
        );
        let out = inject_storage_script(html, &snap);
        // 快照以内联对象形态出现，配合模板中的 stringify 解码还原出原始字符串
        assert!(out.contains(r#""jiance-settings":{"state""#));
        assert!(out.contains("(typeof v==='string')?v:JSON.stringify(v)"));
    }
}
