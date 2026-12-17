// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 识别功能点的版面类型与单元组织：文本区域模型、版面过滤、单元组装与整页语言标记。
//!
//! 能力：
//! - 文本区域与版面类型（有界气泡 / 面板、无界散排、拟声 / 装饰）
//! - 拟声 / 杂项过滤（无界片假名短片、纯符号串）
//! - 单元组织（同气泡 / 同文字块合并、阅读顺序拼接、覆盖形状外扩）
//! - 整页语言标记（按字符脚本统计）

use crate::models::recognition::{TextUnit, UnitDirection};

use super::geometry::{polygon_bounds, polygon_is_vertical};

/// 单元覆盖形状外扩：每侧按该文字区域线宽（字格，取多边形短边）的这个比例外扩。
///
/// 实测依据：sample-01（深底白字黑描边竖排）上覆盖多边形短边约 33–42 像素，而含描边完整字形每侧比多边形
/// 宽约 8–10 像素（≈ 字格 0.2 倍，按多边形短边折合 0.24–0.3 倍）——取 0.3 使白底连描边一起盖住；
/// 外扩量再按「不与相邻单元压盖」钳制。
const UNIT_EXPAND_RATIO: f32 = 0.3;
/// 拟声词 / 装饰字判定：线宽相对页面同方向正文线宽中位数的倍数下限。
/// 取值偏保守：正文行偶尔加粗不至于被丢弃，大字拟声词的线宽通常数倍于正文。
const DECORATION_THICKNESS_RATIO: f32 = 2.5;
/// 拟声词 / 装饰字判定（文本层面，仅无界文字）：片假名占比下限（相对文字字符数，标点与空白不计）。
/// 依据：漫画里无界、纯片假名的短串通常是音效（如「当キーン」）；正文行多为汉字假名混排。
const ONOMATOPOEIA_KATAKANA_RATIO: f32 = 0.6;
/// 拟声词 / 装饰字判定（文本层面，仅无界文字）：文字字符数上限。
/// 上限保证长句不受影响（对白长句即便片假名多也不判拟声）。
const ONOMATOPOEIA_MAX_CHARS: usize = 8;
/// 单元内相邻区域文本之间的拼接分隔符（空串表示不加分隔）。
/// 口径见 `build_unit`：日文跨行跨列本就连写，只在实测译文更优时才加分隔。
const UNIT_JOIN_SEPARATOR: &str = " ";

/// 整页语言标记：判为日文所需的假名最少字数。
const LANGUAGE_KANA_MIN: usize = 2;

/// 一页中的一个文字区域（识别侧内部形态：不进接口）：近似多边形、原文、段分组标记与版面类型。
#[derive(Debug, Clone)]
pub(super) struct TextRegion {
    /// 近似多边形顶点，图片像素坐标 `[x, y]`。
    pub(super) polygon: Vec<[f32; 2]>,
    /// 区域原文（逐区域识别后填充）。
    pub(super) text: String,
    /// 文字块分组标记（同一块文字的各行 / 列同号，1 起）。
    pub(super) block: usize,
    /// 所属有界区域序号（`BoundedAreas` 下标）；无界文字为 `None`。
    pub(super) bounded: Option<usize>,
    /// 版面类型（决定组织成单元的方式）。
    pub(super) kind: RegionKind,
}

/// 区域的版面类型（识别侧内部，决定如何组织成单元；不进接口）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RegionKind {
    /// 有界气泡：被闭合亮区（轮廓近椭圆）包住的对白文字。
    Bubble,
    /// 有界的旁白 / 面板框：被闭合亮区（轮廓近矩形）包住的文字。
    Panel,
    /// 无边框散排文字：不在闭合亮区内。
    Floating,
    /// 拟声词 / 装饰字：字号显著大于页面正文的无界文字，不成单元。
    Decoration,
}

/// 判定区域版面类型：位于有界亮区内 → 气泡 / 面板（按亮区形状区分）；
/// 无界且线宽显著大于页面同方向正文线宽中位数 → 拟声词 / 装饰字；其余为无界散排文字。
pub(super) fn kind_for(
    bounded: Option<usize>,
    round: bool,
    thickness: f32,
    median_thickness: f32,
) -> RegionKind {
    if bounded.is_some() {
        return if round {
            RegionKind::Bubble
        } else {
            RegionKind::Panel
        };
    }
    if median_thickness > 0.0 && thickness >= DECORATION_THICKNESS_RATIO * median_thickness {
        return RegionKind::Decoration;
    }
    RegionKind::Floating
}

/// 按日文阅读顺序排序区域：竖排从右到左、同列从上到下；横排从上到下、同行从左到右。
fn reading_order(regions: &mut [TextRegion], direction: UnitDirection) {
    regions.sort_by(|a, b| {
        let (a_bounds, b_bounds) = (polygon_bounds(&a.polygon), polygon_bounds(&b.polygon));
        let ordering = match direction {
            UnitDirection::Vertical => b_bounds[2].partial_cmp(&a_bounds[2]),
            UnitDirection::Horizontal => a_bounds[1].partial_cmp(&b_bounds[1]),
        };
        ordering
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(
                match direction {
                    UnitDirection::Vertical => a_bounds[1].partial_cmp(&b_bounds[1]),
                    UnitDirection::Horizontal => a_bounds[0].partial_cmp(&b_bounds[0]),
                }
                .unwrap_or(std::cmp::Ordering::Equal),
            )
    });
}

/// 文本层面的版面过滤（识别之后）：剔除无界的拟声词 / 装饰字与纯符号杂项。
///
/// 口径与局限：
/// - 无界（不在气泡 / 旁白框内）且片假名占比不低于 `ONOMATOPOEIA_KATAKANA_RATIO`、文字字符数不超过
///   `ONOMATOPOEIA_MAX_CHARS` 的短串判为拟声词 / 装饰字（如「当キーン」）：与正文字号接近的音效靠线宽
///   分不出来，改按「无界 + 片假名为主短片」判；带引号 / 括号的短串（如「『メルティ・キッス』」）按
///   被引用的名称 / 台词看待，不判拟声；
/// - 整串没有文字字符（只有标点 / 符号）的判为杂项（如孤立的「?」）、不成单元，无论有无界——这类串
///   没有可翻译内容（译文即原样），代价是「气泡里只有一个符号」的对白也不被覆盖（原文照常显示）；
/// - 局限：无界、无引号且片假名为主的一行短文（如招牌上的「ゴブリン」）会被误判为拟声词；有界
///   （气泡 / 旁白框内）一律不判拟声，字数上限把误伤面收在「画面上的孤立短串」。
pub(super) fn drop_misc_regions(regions: Vec<TextRegion>) -> Vec<TextRegion> {
    regions
        .into_iter()
        .filter(|region| !is_misc_region(region))
        .collect()
}

/// 该区域是否应作为拟声 / 装饰 / 符号杂项剔除（口径见 `drop_misc_regions`）。
fn is_misc_region(region: &TextRegion) -> bool {
    let characters: Vec<char> = region
        .text
        .chars()
        .filter(|character| character.is_alphanumeric())
        .collect();
    if characters.is_empty() {
        // 纯符号串（如孤立的「?」）：没有任何可翻译内容（译文即原样），无论有无界都不成单元。
        // 依据：training-sample 上唯一实例是画在画面上的情绪标记（不在对白气泡内、手绘框也未标）；
        // 代价是「气泡里只有一个符号」的对白同样不被覆盖——原文照常显示，不丢信息。
        return !region.text.trim().is_empty();
    }
    if region.bounded.is_some() {
        return false;
    }
    if region.text.chars().any(is_quote) {
        // 带引号 / 括号的短串按名称、台词看待（拟声词在漫画里通常不加引号）
        return false;
    }
    characters.len() <= ONOMATOPOEIA_MAX_CHARS
        && katakana_ratio(&region.text) >= ONOMATOPOEIA_KATAKANA_RATIO
}

/// 引号 / 括号类字符：出现即视为「被引用的文本」而非拟声词。
fn is_quote(character: char) -> bool {
    matches!(
        character,
        '「' | '」' | '『' | '』' | '（' | '）' | '(' | ')' | '［' | '］' | '[' | ']' | '【' | '】'
            | '〈' | '〉' | '《' | '》' | '“' | '”' | '‘' | '’'
    )
}

/// 文本的片假名占比：只统计文字字符（标点 / 空白不计）；无文字字符时为 0。
fn katakana_ratio(text: &str) -> f32 {
    let characters: Vec<char> = text
        .chars()
        .filter(|character| character.is_alphanumeric())
        .collect();
    if characters.is_empty() {
        return 0.0;
    }
    let katakana = characters
        .iter()
        .filter(|character| is_katakana(**character))
        .count();
    katakana as f32 / characters.len() as f32
}

/// 片假名判定（含长音符「ー」与重复符号「ヽヾ」）。
fn is_katakana(character: char) -> bool {
    let code = character as u32;
    (0x30A1..=0x30FA).contains(&code) || (0x30FC..=0x30FE).contains(&code)
}

/// 由同一单元内的区域组装单元：方向取组内多数，文本按该方向的阅读顺序拼接（相邻区域之间按
/// `UNIT_JOIN_SEPARATOR` 分隔）；覆盖形状取组内各区域**自身的多边形**（按阅读顺序一一对应，
/// 即原来的各列 / 各行）——气泡的「有界」只用于归组，不参与覆盖形状。
fn build_unit(mut regions: Vec<TextRegion>) -> TextUnit {
    let vertical = regions.iter().filter(|r| polygon_is_vertical(&r.polygon)).count() * 2
        >= regions.len();
    let direction = if vertical {
        UnitDirection::Vertical
    } else {
        UnitDirection::Horizontal
    };
    reading_order(&mut regions, direction);
    let polygons = regions
        .iter()
        .map(|region| region.polygon.clone())
        .collect();
    let text = regions
        .iter()
        .map(|region| region.text.as_str())
        .collect::<Vec<_>>()
        .join(UNIT_JOIN_SEPARATOR);
    TextUnit {
        polygons,
        direction,
        text,
    }
}

/// 把区域组织成单元：
/// - 同一有界亮区（气泡 / 旁白框）内的全部行 / 列合成一个单元（「有界」只决定归组，不参与覆盖形状）；
/// - 无界文字按**文字块**归组（同一块内的行 / 列一个单元）；
/// - 两条路径的覆盖形状同规则：取组内**各区域自身的多边形**（按阅读顺序一一对应，即原来的各列 / 各行）；
/// - 拟声词 / 装饰字与纯符号串不成单元（本函数前已剔除）。
pub(super) fn assemble_units(regions: Vec<TextRegion>) -> Vec<TextUnit> {
    let mut bounded_groups: Vec<(usize, Vec<TextRegion>)> = Vec::new();
    let mut floating_groups: Vec<(usize, Vec<TextRegion>)> = Vec::new();
    for region in regions {
        match (region.kind, region.bounded) {
            (RegionKind::Decoration, _) => {}
            (RegionKind::Bubble | RegionKind::Panel, Some(area)) => {
                match bounded_groups.iter_mut().find(|(index, _)| *index == area) {
                    Some((_, group)) => group.push(region),
                    None => bounded_groups.push((area, vec![region])),
                }
            }
            _ => match floating_groups.iter_mut().find(|(mark, _)| *mark == region.block) {
                Some((_, group)) => group.push(region),
                None => floating_groups.push((region.block, vec![region])),
            },
        }
    }
    let mut units: Vec<TextUnit> = Vec::new();
    for (_, group) in bounded_groups {
        units.push(build_unit(group));
    }
    for (_, group) in floating_groups {
        units.push(build_unit(group));
    }
    units
}

/// 覆盖形状外扩：每个多边形按各自短边（文字区域线宽 / 字格）的 `UNIT_EXPAND_RATIO` 向四侧外扩，
/// 使覆盖连字形描边一起盖住；外扩量再按「与相邻单元间隙的一半」钳制，保证**单元之间不互相压盖**。
///
/// 口径与局限：
/// - 外扩量按多边形短边比例估算，字格与描边同比例时贴合；短边极小时（单字框）按短边算仍偏保守；
/// - 相邻单元间隙小于两倍外扩量时退化为各扩一半（宁可少盖一点描边，也不压到相邻单元的覆盖）；
/// - 同一单元内部的各列允许外扩后相接（白底本就连成一片），此处只钳制跨单元压盖。
pub(super) fn expand_unit_polygons(units: &mut [TextUnit]) {
    let originals: Vec<Vec<[f32; 4]>> = units
        .iter()
        .map(|unit| {
            unit.polygons
                .iter()
                .map(|polygon| polygon_bounds(polygon))
                .collect()
        })
        .collect();
    for (index, unit) in units.iter_mut().enumerate() {
        for polygon in unit.polygons.iter_mut() {
            let bounds = polygon_bounds(polygon);
            let size = (bounds[2] - bounds[0]).min(bounds[3] - bounds[1]).max(1.0);
            let mut expand = UNIT_EXPAND_RATIO * size;
            for (other, polygons) in originals.iter().enumerate() {
                if other == index {
                    continue;
                }
                for other_bounds in polygons {
                    // 纵向有交叠才可能左右压盖：外扩不超过间隙的一半
                    if bounds[3] > other_bounds[1] && bounds[1] < other_bounds[3] {
                        if other_bounds[0] >= bounds[2] {
                            expand = expand.min((other_bounds[0] - bounds[2]) * 0.5);
                        } else if other_bounds[2] <= bounds[0] {
                            expand = expand.min((bounds[0] - other_bounds[2]) * 0.5);
                        }
                    }
                    // 横向有交叠才可能上下压盖
                    if bounds[2] > other_bounds[0] && bounds[0] < other_bounds[2] {
                        if other_bounds[1] >= bounds[3] {
                            expand = expand.min((other_bounds[1] - bounds[3]) * 0.5);
                        } else if other_bounds[3] <= bounds[1] {
                            expand = expand.min((bounds[1] - other_bounds[3]) * 0.5);
                        }
                    }
                }
            }
            let expand = expand.max(0.0);
            *polygon = vec![
                [bounds[0] - expand, bounds[1] - expand],
                [bounds[2] + expand, bounds[1] - expand],
                [bounds[2] + expand, bounds[3] + expand],
                [bounds[0] - expand, bounds[3] + expand],
            ];
        }
    }
}

/// 整页语言标记（粗粒度，仅标记、不做任何自动决策）：统计全部已识别文本的字符脚本。
///
/// 口径与局限：
/// - 含假名（≥ `LANGUAGE_KANA_MIN` 字）→ `ja`（日文）；
/// - 否则含汉字 → `zh`（中文；局限：纯汉字的日文会落在此类）；
/// - 否则含拉丁字母 → `latin`；
/// - 否则 → `unknown`。
pub(super) fn page_language(regions: &[TextRegion]) -> String {
    let mut kana = 0usize;
    let mut han = 0usize;
    let mut latin = 0usize;
    for region in regions {
        for character in region.text.chars() {
            if is_kana(character) {
                kana += 1;
            } else if is_han(character) {
                han += 1;
            } else if character.is_ascii_alphabetic() {
                latin += 1;
            }
        }
    }
    if kana >= LANGUAGE_KANA_MIN {
        "ja".to_string()
    } else if han > 0 {
        "zh".to_string()
    } else if latin > 0 {
        "latin".to_string()
    } else {
        "unknown".to_string()
    }
}

/// 是否日文假名（平假名 / 片假名）。
fn is_kana(character: char) -> bool {
    matches!(character as u32, 0x3041..=0x309F | 0x30A1..=0x30FF)
}

/// 是否汉字（CJK 统一表意文字）。
fn is_han(character: char) -> bool {
    matches!(character as u32, 0x4E00..=0x9FFF)
}

#[cfg(test)]
mod kind_for {
    use super::*;

    /// 正常：类型判定——有界按亮区形状分气泡 / 面板；无界按线宽倍数判拟声 / 装饰；其余散排。
    #[test]
    fn kind_for_classifies_bounded_round_and_decoration() {
        assert_eq!(kind_for(Some(0), true, 10.0, 10.0), RegionKind::Bubble);
        assert_eq!(kind_for(Some(0), false, 10.0, 10.0), RegionKind::Panel);
        assert_eq!(kind_for(None, false, 25.0, 10.0), RegionKind::Decoration);
        assert_eq!(kind_for(None, false, 24.9, 10.0), RegionKind::Floating);
        assert_eq!(
            kind_for(None, false, 100.0, 0.0),
            RegionKind::Floating,
            "无同方向中位数时不判拟声 / 装饰"
        );
    }
}

#[cfg(test)]
mod is_misc_region {
    use super::*;
    use crate::services::recognition::test_support::{region_at, with_kind};

    /// 正常：文本层面的拟声 / 杂项过滤——无界片假名短片与无界纯符号串不成单元，有界的有对白保留。
    #[test]
    fn misc_regions_drop_bounded_exempt() {
        // 无界 + 片假名为主 + 短 → 剔除（与正文字号接近的拟声词）
        let onomatopoeia = with_kind(
            region_at(0.0, 0.0, 10.0, 10.0, "当キーン"),
            RegionKind::Floating,
            None,
        );
        assert!(is_misc_region(&onomatopoeia));
        // 无界 + 片假名为主但带引号（被引用的名称）→ 保留
        let quoted = with_kind(
            region_at(0.0, 0.0, 10.0, 10.0, "『メルティ・キッス』"),
            RegionKind::Floating,
            None,
        );
        assert!(!is_misc_region(&quoted), "带引号的短串不判拟声");
        // 无界 + 片假名为主但过长（对白长句）→ 保留
        let long_katakana = with_kind(
            region_at(0.0, 0.0, 10.0, 10.0, "ミチオ様こちらをお持ちいただけますか"),
            RegionKind::Floating,
            None,
        );
        assert!(!is_misc_region(&long_katakana), "长句不判拟声");
        // 有界 + 片假名为主短片（气泡里的专有名词）→ 保留
        let bounded = with_kind(
            region_at(0.0, 0.0, 10.0, 10.0, "『メルティ・キッス』"),
            RegionKind::Bubble,
            Some(0),
        );
        assert!(!is_misc_region(&bounded), "有界区域一律保留");
        // 无界 + 汉字短词（标注文字）→ 保留
        let kanji = with_kind(
            region_at(0.0, 0.0, 10.0, 10.0, "柱"),
            RegionKind::Floating,
            None,
        );
        assert!(!is_misc_region(&kanji), "汉字短词不判拟声");
        // 无界 + 纯符号（孤立的 ?）→ 剔除
        let symbol = with_kind(
            region_at(0.0, 0.0, 10.0, 10.0, "?"),
            RegionKind::Floating,
            None,
        );
        assert!(is_misc_region(&symbol));
        // 有界 + 纯符号（气泡里的 ?）→ 同样剔除（纯符号无内容可翻译，译文即原样）
        let bounded_symbol = with_kind(
            region_at(0.0, 0.0, 10.0, 10.0, "?"),
            RegionKind::Bubble,
            Some(0),
        );
        assert!(is_misc_region(&bounded_symbol), "纯符号串不成单元");
        // 空 / 纯空白原文不算杂项（保留既有行为）
        let blank = with_kind(
            region_at(0.0, 0.0, 10.0, 10.0, ""),
            RegionKind::Floating,
            None,
        );
        assert!(!is_misc_region(&blank));
    }
}

#[cfg(test)]
mod drop_misc_regions {
    use super::*;
    use crate::services::recognition::test_support::{region_at, with_kind};

    /// 正常：过滤函数整体生效——剔除无界拟声与无界符号，保留其余。
    #[test]
    fn drop_misc_regions_keeps_dialogue() {
        let regions = vec![
            region_at(0.0, 0.0, 10.0, 10.0, "当キーン"),
            with_kind(
                region_at(0.0, 0.0, 10.0, 10.0, "?"),
                RegionKind::Floating,
                None,
            ),
            with_kind(
                region_at(0.0, 0.0, 10.0, 10.0, "凛々しき女聖騎士だ。"),
                RegionKind::Panel,
                Some(0),
            ),
        ];
        let kept = drop_misc_regions(regions);
        assert_eq!(kept.len(), 1, "只剩对白");
        assert_eq!(kept[0].text, "凛々しき女聖騎士だ。");
    }
}

#[cfg(test)]
mod katakana_ratio {
    use super::*;

    /// 正常：片假名占比只统计文字字符（标点 / 空白不计），长音符算片假名。
    #[test]
    fn katakana_ratio_ignores_punctuation() {
        assert_eq!(katakana_ratio("カタカナ"), 1.0);
        assert_eq!(katakana_ratio("「カタ、カナ」"), 1.0);
        assert_eq!(katakana_ratio("漢字"), 0.0);
        assert_eq!(katakana_ratio("せーのっ"), 0.25);
        assert_eq!(katakana_ratio(""), 0.0);
    }
}

#[cfg(test)]
mod assemble_units {
    use super::*;
    use crate::services::recognition::test_support::{region_at, with_kind};

    /// 正常：同一有界亮区且同段的区域合并为一个单元；竖排从右到左拼接；散排各自成单元；装饰不成单元。
    #[test]
    fn assemble_units_merges_bounded_columns_in_reading_order() {
        let regions = vec![
            with_kind(
                region_at(60.0, 10.0, 80.0, 100.0, "右列"),
                RegionKind::Bubble,
                Some(0),
            ),
            with_kind(
                region_at(20.0, 10.0, 40.0, 100.0, "左列"),
                RegionKind::Bubble,
                Some(0),
            ),
            region_at(10.0, 150.0, 90.0, 170.0, "散排"),
            with_kind(
                region_at(5.0, 180.0, 95.0, 199.0, "拟声"),
                RegionKind::Decoration,
                None,
            ),
        ];
        let units = assemble_units(regions);
        assert_eq!(units.len(), 2, "有界组一个单元 + 散排一个单元；装饰不成单元");
        assert_eq!(
            units[0].text, "右列 左列",
            "竖排应按从右到左拼接（相邻区域间带分隔符）"
        );
        assert_eq!(units[0].direction, UnitDirection::Vertical);
        assert_eq!(
            units[0].polygons.len(),
            2,
            "覆盖形状取组内各区域自身多边形（不再是气泡轮廓 / 合并矩形）"
        );
        assert_eq!(
            units[0].polygons[0],
            vec![[60.0, 10.0], [80.0, 10.0], [80.0, 100.0], [60.0, 100.0]],
            "按阅读顺序（竖排右列在前）"
        );
        assert_eq!(units[1].text, "散排");
        assert_eq!(
            units[1].polygons.len(),
            1,
            "无界单列单元覆盖形状取自身一个多边形"
        );
        assert_eq!(
            units[1].polygons[0],
            vec![[10.0, 150.0], [90.0, 150.0], [90.0, 170.0], [10.0, 170.0]]
        );
    }

    /// 正常：同一气泡（有界亮区）内的全部列合成一个单元——即使各列的块标记不同（不再按块标记切分）。
    #[test]
    fn assemble_units_merges_all_columns_of_one_bubble() {
        let mut first = with_kind(
            region_at(10.0, 10.0, 30.0, 60.0, "第一段"),
            RegionKind::Panel,
            Some(0),
        );
        first.block = 1;
        let mut second = with_kind(
            region_at(40.0, 10.0, 60.0, 60.0, "第二段"),
            RegionKind::Panel,
            Some(0),
        );
        second.block = 2;
        let units = assemble_units(vec![first, second]);
        assert_eq!(units.len(), 1, "同一气泡内的多列应合成一个单元");
        assert_eq!(units[0].text, "第二段 第一段", "竖排按从右到左拼接");
        assert_eq!(
            units[0].polygons.len(),
            2,
            "覆盖形状取各列自身多边形（不再用气泡轮廓）"
        );
        assert_eq!(
            units[0].polygons[0],
            vec![[40.0, 10.0], [60.0, 10.0], [60.0, 60.0], [40.0, 60.0]],
            "覆盖多边形按阅读顺序一一对应（竖排右列在前）"
        );
    }

    /// 正常：无界文字按文字块归组——同块的多列合成一个单元，不同块各成一个单元。
    #[test]
    fn assemble_units_groups_unbounded_by_block() {
        let mut first = region_at(10.0, 10.0, 30.0, 60.0, "块一左");
        first.block = 7;
        let mut second = region_at(40.0, 10.0, 60.0, 60.0, "块一右");
        second.block = 7;
        let mut third = region_at(200.0, 10.0, 220.0, 60.0, "块二");
        third.block = 8;
        let units = assemble_units(vec![first, second, third]);
        assert_eq!(units.len(), 2, "同块一个单元、跨块各自成单元");
        assert_eq!(units[0].text, "块一右 块一左");
        assert_eq!(units[1].text, "块二");
        assert_eq!(
            units[0].polygons.len(),
            2,
            "无气泡文字块的覆盖形状取块内各列自身的多边形"
        );
        assert_eq!(
            units[0].polygons[0],
            vec![[40.0, 10.0], [60.0, 10.0], [60.0, 60.0], [40.0, 60.0]],
            "覆盖多边形按阅读顺序一一对应（竖排右列在前）"
        );
        assert_eq!(units[1].polygons.len(), 1, "单列单元取自身一个多边形");
    }

    /// 正常：有界单元（气泡 / 旁白框）的覆盖形状同样取组内各区域自身的多边形——气泡「有界」只用于归组。
    #[test]
    fn assemble_units_uses_region_polygons_for_bounded_group() {
        let left = with_kind(
            region_at(20.0, 20.0, 50.0, 70.0, "气泡左"),
            RegionKind::Bubble,
            Some(0),
        );
        let right = with_kind(
            region_at(60.0, 20.0, 90.0, 70.0, "气泡右"),
            RegionKind::Bubble,
            Some(0),
        );
        let units = assemble_units(vec![left, right]);
        assert_eq!(units.len(), 1, "同一气泡仍合成一个单元");
        assert_eq!(units[0].polygons.len(), 2, "覆盖形状为组内各区域自身多边形");
        assert_eq!(
            units[0].polygons[0],
            vec![[60.0, 20.0], [90.0, 20.0], [90.0, 70.0], [60.0, 70.0]],
            "按阅读顺序（竖排右列在前）"
        );
        assert_eq!(
            units[0].polygons[1],
            vec![[20.0, 20.0], [50.0, 20.0], [50.0, 70.0], [20.0, 70.0]]
        );
    }
}

#[cfg(test)]
mod expand_unit_polygons {
    use super::*;
    use crate::services::recognition::test_support::unit_with;

    /// 正常：覆盖形状按短边比例（0.2 倍）向四侧外扩，用于盖住字形描边。
    #[test]
    fn expand_unit_polygons_expands_by_ratio() {
        let mut units = vec![unit_with(
            vec![[100.0, 100.0], [140.0, 100.0], [140.0, 400.0], [100.0, 400.0]],
            "单列",
        )];
        expand_unit_polygons(&mut units);
        let bounds = polygon_bounds(&units[0].polygons[0]);
        // 短边 40 → 外扩 12（0.3 倍）
        assert_eq!(bounds, [88.0, 88.0, 152.0, 412.0]);
    }

    /// 正常：相邻单元间隙小于外扩量时按间隙一半钳制，外扩后单元之间不压盖。
    #[test]
    fn expand_unit_polygons_clamps_to_neighbor_gap() {
        let mut units = vec![
            unit_with(vec![[0.0, 0.0], [40.0, 0.0], [40.0, 200.0], [0.0, 200.0]], "左"),
            // 与左侧单元纵向交叠、横向间隙 4 → 各扩 2（小于 0.2×40 = 8）
            unit_with(vec![[44.0, 0.0], [84.0, 0.0], [84.0, 200.0], [44.0, 200.0]], "右"),
        ];
        expand_unit_polygons(&mut units);
        let left = polygon_bounds(&units[0].polygons[0]);
        let right = polygon_bounds(&units[1].polygons[0]);
        assert_eq!(left[2], 42.0, "左单元右侧外扩应钳到间隙的一半");
        assert_eq!(right[0], 42.0, "右单元左侧外扩同样钳到一半");
        assert!(left[2] <= right[0], "外扩后两个单元不得压盖");
    }

    /// 正常：间隙足够时按比例外扩，不触及相邻单元。
    #[test]
    fn expand_unit_polygons_keeps_gap_when_room() {
        let mut units = vec![
            unit_with(vec![[0.0, 0.0], [40.0, 0.0], [40.0, 200.0], [0.0, 200.0]], "左"),
            unit_with(vec![[100.0, 0.0], [140.0, 0.0], [140.0, 200.0], [100.0, 200.0]], "右"),
        ];
        expand_unit_polygons(&mut units);
        let left = polygon_bounds(&units[0].polygons[0]);
        assert_eq!(left[2], 52.0, "间隙足够时应按 0.3×短边外扩");
        assert!(left[2] < 100.0, "不得触及相邻单元");
    }
}

#[cfg(test)]
mod reading_order {
    use super::*;
    use crate::services::recognition::test_support::region_at;

    /// 正常：竖排排序从右到左、同列从上到下；横排排序从上到下、同行从左到右。
    #[test]
    fn reading_order_follows_japanese_columns_and_lines() {
        let mut vertical = vec![
            region_at(20.0, 60.0, 40.0, 100.0, "左下"),
            region_at(60.0, 10.0, 80.0, 100.0, "右上"),
            region_at(20.0, 10.0, 40.0, 50.0, "左上"),
        ];
        reading_order(&mut vertical, UnitDirection::Vertical);
        let texts: Vec<&str> = vertical.iter().map(|region| region.text.as_str()).collect();
        assert_eq!(texts, vec!["右上", "左上", "左下"], "竖排：右列先、同列自上而下");

        let mut horizontal = vec![
            region_at(50.0, 10.0, 90.0, 30.0, "上行右"),
            region_at(10.0, 40.0, 90.0, 60.0, "下行"),
            region_at(10.0, 10.0, 40.0, 30.0, "上行左"),
        ];
        reading_order(&mut horizontal, UnitDirection::Horizontal);
        let texts: Vec<&str> = horizontal.iter().map(|region| region.text.as_str()).collect();
        assert_eq!(texts, vec!["上行左", "上行右", "下行"], "横排：上行先、同行自左而右");
    }
}

#[cfg(test)]
mod build_unit {
    use super::*;
    use crate::services::recognition::test_support::region_at;

    /// 正常：单元方向取组内多数；横排组按行拼接。
    #[test]
    fn build_unit_takes_majority_direction() {
        let unit = build_unit(vec![
            region_at(10.0, 10.0, 90.0, 30.0, "第一行"),
            region_at(10.0, 40.0, 90.0, 60.0, "第二行"),
        ]);
        assert_eq!(unit.direction, UnitDirection::Horizontal);
        assert_eq!(unit.text, "第一行 第二行");
    }
}

#[cfg(test)]
mod page_language {
    use super::*;
    use crate::services::recognition::test_support::region_with_text;

    /// 正常：整页语言标记按字符脚本统计——含假名判为日文。
    #[test]
    fn page_language_detects_japanese() {
        let regions = vec![
            region_with_text("こんにちは、世界。"),
            region_with_text("買取価格"),
        ];
        assert_eq!(page_language(&regions), "ja");
    }

    /// 正常（边界）：无假名时按汉字 / 拉丁 / 其他分别标记。
    #[test]
    fn page_language_falls_back_by_script() {
        assert_eq!(page_language(&[region_with_text("购买价格")]), "zh");
        assert_eq!(page_language(&[region_with_text("Price List")]), "latin");
        assert_eq!(page_language(&[region_with_text("123 ......")]), "unknown");
        assert_eq!(page_language(&[]), "unknown");
    }
}
