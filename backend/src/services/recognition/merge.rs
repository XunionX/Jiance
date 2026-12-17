// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 识别功能点的检出框归并段：同线归并、包含去重、重叠消解、注音并入与文字块分组。
//!
//! 能力：
//! - 同线归并（碎片并回文字线）与注音小字框并入主行
//! - 包含去重与残余重叠消解（保证各框互不重叠）
//! - 文字块分组标记与同方向线宽中位数统计

use super::geometry::{
    box_area, box_length, box_thickness, intersection_area, is_vertical, perp_axis, perpendicular_gap,
    text_axis, text_overlap, union_box, TextBox,
};

/// 同线归并（碎片 → 文字线）时，垂直于文字方向的重叠比下限（相对较细者线宽）：
/// 低于此值说明两者不在同一条文字线的宽度范围内，不并。
const DETECTION_FRAGMENT_ALIGN_OVERLAP: f32 = 0.5;
/// 同线归并时，沿文字方向的间隙上限（相对较细者线宽）：
/// 长列被切成单字 / 窄条时相邻碎片沿文字方向间隙小，据此并回整条文字线。
/// 取值偏小：文字框已按外扩比例放大、线宽含外扩体量，阈值过大会把相距较远的两段并成一条。
const DETECTION_FRAGMENT_GAP_RATIO: f32 = 0.2;
/// 文字框被更大框基本包含的重叠面积占比阈值（超过即视为重复框丢弃）。
const DETECTION_BOX_CONTAIN_RATIO: f32 = 0.9;

/// 注音（振り仮名）判定：候选线宽上限（相对主行线宽）。
const FURIGANA_SIZE_RATIO: f32 = 0.65;
/// 注音判定：候选线宽上限（相对本页同方向行线宽中位数）：防把普通小行误判为注音。
const FURIGANA_MEDIAN_RATIO: f32 = 0.6;
/// 注音判定：与主行的垂直间隙上限（相对主行线宽）。
const FURIGANA_GAP_RATIO: f32 = 0.5;
/// 注音判定：沿文字方向与主行的重叠下限（相对候选长度）。
const FURIGANA_OVERLAP_RATIO: f32 = 0.5;

/// 文字块分组：同方向相邻行的垂直间隙上限（相对较细者线宽）。
/// 取值比「同一气泡内相邻列」的间距宽得多：只有间距明显突变（文字成块断开）才切块。
const BLOCK_GAP_RATIO: f32 = 3.0;
/// 文字块分组：沿文字方向的重叠下限（相对较短者长度）。
const BLOCK_OVERLAP_RATIO: f32 = 0.3;

/// 归并检出框：先同线归并碎片，再按包含关系去重、消解残余重叠。
pub(super) fn merge_regions(boxes: Vec<TextBox>) -> Vec<TextBox> {
    let (vertical, horizontal) = split_orientation(boxes);
    let mut merged = merge_fragments(vertical, true);
    merged.extend(merge_fragments(horizontal, false));
    separate_overlaps(remove_contained_blocks(merged))
}

/// 注音（振り仮名）并入：识别「小字号 + 紧贴主行 + 同方向」的注音小字框并从区域列表移除
/// （主行框与 OCR 不变）；找不到可归属主行的小字框不作注音处理（可能是独立小字，保留）。
///
/// 判据全部为几何量：
/// - 同方向：候选与主行同为竖排或同为横排；
/// - 小字号：候选线宽 ≤ `FURIGANA_SIZE_RATIO` × 主行线宽，且 ≤ `FURIGANA_MEDIAN_RATIO` ×
///   本页同方向行的线宽中位数（注音约为正文一半字号；中位数约束防止把普通小行误判为注音）；
/// - 紧贴主行：与主行的垂直间隙 ≤ `FURIGANA_GAP_RATIO` × 主行线宽；
/// - 注音侧：竖排候选在主行右侧、横排候选在主行上方（日文注音惯例）；
/// - 覆盖：沿文字方向与主行的重叠 ≥ `FURIGANA_OVERLAP_RATIO` × 候选长度。
pub(super) fn absorb_furigana(blocks: Vec<TextBox>) -> Vec<TextBox> {
    let vertical_median = orientation_median_thickness(&blocks, true);
    let horizontal_median = orientation_median_thickness(&blocks, false);
    let mut absorbed = vec![false; blocks.len()];
    for (index, small) in blocks.iter().enumerate() {
        let vertical = is_vertical(small);
        let median = if vertical {
            vertical_median
        } else {
            horizontal_median
        };
        if median <= 0.0 || box_thickness(small) > FURIGANA_MEDIAN_RATIO * median {
            continue;
        }
        let attached = blocks.iter().enumerate().any(|(other_index, main)| {
            other_index != index && is_furigana_of(small, main, vertical)
        });
        if attached {
            absorbed[index] = true;
        }
    }
    blocks
        .into_iter()
        .zip(absorbed)
        .filter_map(|(block, absorbed)| (!absorbed).then_some(block))
        .collect()
}

/// 候选是否为主行的注音小字（判据见 `absorb_furigana`）。
fn is_furigana_of(small: &TextBox, main: &TextBox, vertical: bool) -> bool {
    if is_vertical(main) != vertical || box_thickness(small) > FURIGANA_SIZE_RATIO * box_thickness(main)
    {
        return false;
    }
    let gap = perpendicular_gap(small, main, vertical);
    if gap < 0.0 || gap > FURIGANA_GAP_RATIO * box_thickness(main) {
        return false;
    }
    // 注音侧：竖排取右、横排取上
    if vertical {
        if small.xmin < main.xmin {
            return false;
        }
    } else if small.ymin > main.ymin {
        return false;
    }
    text_overlap(small, main, vertical) >= FURIGANA_OVERLAP_RATIO * box_length(small)
}

/// 同方向行的线宽中位数（该方向无行时为 0）。
pub(super) fn orientation_median_thickness(blocks: &[TextBox], vertical: bool) -> f32 {
    let mut values: Vec<f32> = blocks
        .iter()
        .filter(|block| is_vertical(block) == vertical)
        .map(box_thickness)
        .collect();
    if values.is_empty() {
        return 0.0;
    }
    values.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let middle = values.len() / 2;
    if values.len() % 2 == 1 {
        values[middle]
    } else {
        (values[middle - 1] + values[middle]) / 2.0
    }
}

/// 文字块分组标记：把几何邻近的行并为一组，逐框返回块号（1 起，按组内最上 / 最右位置排序，近似阅读顺序）。
///
/// 并组判据（同方向）：垂直间隙 ≤ `BLOCK_GAP_RATIO` × 较细者线宽，且沿文字方向重叠 ≥
/// `BLOCK_OVERLAP_RATIO` × 较短者长度——同一块文字的多行 / 多列间距远小于跨块间距，
/// 间距突变处（明显大于线宽倍数）才切成两块。
pub(super) fn block_marks(blocks: &[TextBox]) -> Vec<usize> {
    let mut parent: Vec<usize> = (0..blocks.len()).collect();
    for first in 0..blocks.len() {
        for second in (first + 1)..blocks.len() {
            let (a, b) = (&blocks[first], &blocks[second]);
            let vertical = is_vertical(a);
            if is_vertical(b) != vertical {
                continue;
            }
            if perpendicular_gap(a, b, vertical)
                > BLOCK_GAP_RATIO * box_thickness(a).min(box_thickness(b))
            {
                continue;
            }
            if text_overlap(a, b, vertical)
                < BLOCK_OVERLAP_RATIO * box_length(a).min(box_length(b))
            {
                continue;
            }
            union(&mut parent, first, second);
        }
    }
    // 按组内最上 / 最右位置排序分配块号
    let mut groups: Vec<Vec<usize>> = Vec::new();
    let mut group_of: Vec<Option<usize>> = vec![None; blocks.len()];
    for index in 0..blocks.len() {
        let root = find(&mut parent, index);
        match group_of[root] {
            Some(group) => groups[group].push(index),
            None => {
                group_of[root] = Some(groups.len());
                groups.push(vec![index]);
            }
        }
    }
    groups.sort_by(|a, b| {
        let key = |group: &Vec<usize>| {
            let top = group
                .iter()
                .map(|&index| blocks[index].ymin)
                .fold(f32::INFINITY, f32::min);
            let right = group
                .iter()
                .map(|&index| blocks[index].xmax)
                .fold(f32::NEG_INFINITY, f32::max);
            (top, -right)
        };
        let (a_top, a_right) = key(a);
        let (b_top, b_right) = key(b);
        a_top
            .partial_cmp(&b_top)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a_right.partial_cmp(&b_right).unwrap_or(std::cmp::Ordering::Equal))
    });
    let mut marks = vec![0usize; blocks.len()];
    for (group_index, group) in groups.iter().enumerate() {
        for &index in group {
            marks[index] = group_index + 1;
        }
    }
    marks
}

/// 并查集查找（带路径压缩）。
fn find(parent: &mut [usize], mut index: usize) -> usize {
    while parent[index] != index {
        parent[index] = parent[parent[index]];
        index = parent[index];
    }
    index
}

/// 并查集合并。
fn union(parent: &mut [usize], first: usize, second: usize) {
    let (first_root, second_root) = (find(parent, first), find(parent, second));
    if first_root != second_root {
        parent[second_root] = first_root;
    }
}

/// 按文字方向把文字框分为竖排（`高 >= 宽`）与横排两组。
fn split_orientation(boxes: Vec<TextBox>) -> (Vec<TextBox>, Vec<TextBox>) {
    let mut vertical: Vec<TextBox> = Vec::new();
    let mut horizontal: Vec<TextBox> = Vec::new();
    for block in boxes {
        if block.ymax - block.ymin >= block.xmax - block.xmin {
            vertical.push(block);
        } else {
            horizontal.push(block);
        }
    }
    (vertical, horizontal)
}

/// 同线归并：把沿文字方向相邻、垂直于文字方向高度对齐的碎片并成一条文字线。
///
/// 长列被检测切成单字或窄条时，相邻碎片垂直于文字方向高度对齐（重叠比高）、沿文字方向间隙小，
/// 据此并回整条文字线；与**所有已开文字线**比较而非仅比排序相邻者，避免断链。
fn merge_fragments(mut boxes: Vec<TextBox>, vertical: bool) -> Vec<TextBox> {
    boxes.sort_by(|a, b| {
        text_axis(a, vertical)
            .0
            .partial_cmp(&text_axis(b, vertical).0)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut out: Vec<TextBox> = Vec::new();
    for block in boxes {
        let mut current = block;
        loop {
            let mut merged = false;
            let mut remaining: Vec<TextBox> = Vec::with_capacity(out.len());
            for opened in out.drain(..) {
                if same_text_line(&current, &opened, vertical) {
                    current = union_box(&current, &opened);
                    merged = true;
                } else {
                    remaining.push(opened);
                }
            }
            out = remaining;
            if !merged {
                break;
            }
        }
        out.push(current);
    }
    out
}

/// 两个文字框是否属于同一条文字线：沿文字方向互不重叠、垂直于文字方向高度对齐，且沿文字方向间隙
/// 不超过线厚比例。
///
/// 同一条文字线的碎片沿文字方向并排（横排）或上下相接（竖排），因此要求沿文字方向**不重叠**——
/// 沿文字方向重叠的是同一位置上的重复检测或相邻行，不属于碎片，交由包含去重与消重叠处理。
fn same_text_line(a: &TextBox, b: &TextBox, vertical: bool) -> bool {
    let (a_text, b_text) = (text_axis(a, vertical), text_axis(b, vertical));
    let text_overlap = (a_text.1.min(b_text.1) - a_text.0.max(b_text.0)).max(0.0);
    if text_overlap > 0.0 {
        return false;
    }
    let (a_perp, b_perp) = (perp_axis(a, vertical), perp_axis(b, vertical));
    let overlap = (a_perp.1.min(b_perp.1) - a_perp.0.max(b_perp.0)).max(0.0);
    let min_thickness = (a_perp.1 - a_perp.0).min(b_perp.1 - b_perp.0);
    if min_thickness <= 0.0 || overlap / min_thickness < DETECTION_FRAGMENT_ALIGN_OVERLAP {
        return false;
    }
    let gap = (a_text.0.max(b_text.0) - a_text.1.min(b_text.1)).max(0.0);
    gap <= DETECTION_FRAGMENT_GAP_RATIO * min_thickness
}

/// 去掉被更大文字框基本包含（重叠面积占本框面积超过阈值）的框，避免重复覆盖。
fn remove_contained_blocks(mut blocks: Vec<TextBox>) -> Vec<TextBox> {
    blocks.sort_by(|a, b| {
        box_area(b)
            .partial_cmp(&box_area(a))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut kept: Vec<TextBox> = Vec::new();
    for block in blocks {
        let area = box_area(&block);
        let contained = kept.iter().any(|other| {
            area > 0.0 && intersection_area(other, &block) / area > DETECTION_BOX_CONTAIN_RATIO
        });
        if !contained {
            kept.push(block);
        }
    }
    kept
}

/// 消解文字框之间的重叠：按面积降序保留，逐框与已保留框消解——重叠占较小框面积过半则丢弃该框，
/// 否则沿重叠较短的轴把该框裁剪到与已保留框不相交。保证最终各框互不重叠。
/// 只裁剪后加入的较小框，已保留的较大框（主区域）不动。
fn separate_overlaps(mut blocks: Vec<TextBox>) -> Vec<TextBox> {
    blocks.sort_by(|a, b| {
        box_area(b)
            .partial_cmp(&box_area(a))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut kept: Vec<TextBox> = Vec::new();
    for mut block in blocks {
        let mut drop = false;
        for other in &kept {
            let overlap_x = (other.xmax.min(block.xmax) - other.xmin.max(block.xmin)).max(0.0);
            let overlap_y = (other.ymax.min(block.ymax) - other.ymin.max(block.ymin)).max(0.0);
            if overlap_x <= 0.0 || overlap_y <= 0.0 {
                continue;
            }
            let smaller = box_area(&block).min(box_area(other));
            if overlap_x * overlap_y > 0.5 * smaller {
                drop = true;
                break;
            }
            if overlap_x <= overlap_y {
                if block.xmin < other.xmin {
                    block.xmax = other.xmin;
                } else {
                    block.xmin = other.xmax;
                }
            } else if block.ymin < other.ymin {
                block.ymax = other.ymin;
            } else {
                block.ymin = other.ymax;
            }
            if block.xmax <= block.xmin || block.ymax <= block.ymin {
                drop = true;
                break;
            }
        }
        if !drop {
            kept.push(block);
        }
    }
    kept
}

#[cfg(test)]
mod merge_regions {
    use super::*;
    use crate::services::recognition::test_support::block;

    /// 正常：归并把同线碎片并回、丢弃被包含的重复框。
    #[test]
    fn merge_regions_joins_fragments_and_drops_contained() {
        let merged = merge_regions(vec![
            block(100.0, 0.0, 140.0, 100.0),
            block(100.0, 105.0, 140.0, 205.0),
            block(110.0, 10.0, 130.0, 40.0),
        ]);
        assert_eq!(merged.len(), 1, "碎片应并回、被包含的重复框应丢弃");
        assert_eq!(merged[0].ymin, 0.0);
        assert_eq!(merged[0].ymax, 205.0);
    }
}

#[cfg(test)]
mod merge_fragments {
    use super::*;
    use crate::services::recognition::test_support::block;

    /// 正常：同一条竖排文字线被切成的上下两段碎片并回一条文字线。
    #[test]
    fn merge_fragments_joins_stacked_vertical_fragments() {
        let merged = merge_fragments(
            vec![
                block(100.0, 0.0, 140.0, 100.0),
                block(100.0, 105.0, 140.0, 205.0),
            ],
            true,
        );
        assert_eq!(merged.len(), 1, "同列相邻碎片应并成一条文字线");
        assert_eq!(merged[0].ymin, 0.0);
        assert_eq!(merged[0].ymax, 205.0);
    }

    /// 异常（边界）：同一列但纵向相距过远的碎片不并，避免把断开的文字段串起来。
    #[test]
    fn merge_fragments_keeps_distant_vertical_fragments_separate() {
        let merged = merge_fragments(
            vec![
                block(100.0, 0.0, 140.0, 100.0),
                block(100.0, 400.0, 140.0, 500.0),
            ],
            true,
        );
        assert_eq!(merged.len(), 2, "纵向相距过远不应并成一条文字线");
    }

    /// 异常（边界）：沿文字方向重叠的两块是重复检测 / 相邻行而非碎片，不并入同一条文字线。
    #[test]
    fn merge_fragments_does_not_join_overlapping_pieces() {
        let merged = merge_fragments(
            vec![
                block(100.0, 0.0, 140.0, 200.0),
                block(100.0, 50.0, 140.0, 250.0),
            ],
            true,
        );
        assert_eq!(merged.len(), 2, "沿文字方向重叠不作为碎片归并");
    }
}

#[cfg(test)]
mod separate_overlaps {
    use super::*;
    use crate::services::recognition::test_support::block;

    /// 正常：部分重叠的两个块沿重叠较短的轴裁剪后互不重叠（均保留）。
    #[test]
    fn separate_overlaps_trims_partial_overlap() {
        let kept = separate_overlaps(vec![
            block(0.0, 0.0, 100.0, 100.0),
            block(50.0, 0.0, 150.0, 100.0),
        ]);
        assert_eq!(kept.len(), 2, "部分重叠的块应保留、裁剪而非丢弃");
        let overlap_x =
            (kept[0].xmax.min(kept[1].xmax) - kept[0].xmin.max(kept[1].xmin)).max(0.0);
        let overlap_y =
            (kept[0].ymax.min(kept[1].ymax) - kept[0].ymin.max(kept[1].ymin)).max(0.0);
        assert!(
            overlap_x <= 0.0 || overlap_y <= 0.0,
            "裁剪后两块应不相交, got x={overlap_x} y={overlap_y}"
        );
    }

    /// 异常（边界）：被更大块覆盖过半的块在消解重叠时被丢弃。
    #[test]
    fn separate_overlaps_drops_mostly_covered_block() {
        let kept = separate_overlaps(vec![
            block(0.0, 0.0, 100.0, 100.0),
            block(0.0, 0.0, 100.0, 60.0),
        ]);
        assert_eq!(kept.len(), 1, "覆盖过半的块应被丢弃");
    }
}

#[cfg(test)]
mod absorb_furigana {
    use super::*;
    use crate::services::recognition::test_support::block;

    /// 正常：竖排主行右侧的小字号注音框被并入（从列表移除），主行保留。
    #[test]
    fn absorb_furigana_removes_side_ruby() {
        // 三条主行（线宽 40）+ 一条注音（线宽 15）紧贴其中一条主行右侧
        let blocks = vec![
            block(100.0, 100.0, 140.0, 500.0),
            block(300.0, 100.0, 340.0, 500.0),
            block(500.0, 100.0, 540.0, 500.0),
            block(150.0, 200.0, 165.0, 320.0),
        ];
        let kept = absorb_furigana(blocks);
        assert_eq!(kept.len(), 3, "注音小字框应并入主行、不单列成区");
        assert!(!kept.iter().any(|b| b.xmin == 150.0), "注音框不应保留");
    }

    /// 异常（边界）：无邻近主行、或在主行非注音侧的小字框保留为独立区域。
    #[test]
    fn absorb_furigana_keeps_unattached_small_box() {
        // 远离任何主行的小字框：保留
        let blocks = vec![
            block(100.0, 100.0, 140.0, 500.0),
            block(300.0, 100.0, 340.0, 500.0),
            block(500.0, 100.0, 540.0, 500.0),
            block(600.0, 700.0, 615.0, 800.0),
        ];
        assert_eq!(
            absorb_furigana(blocks).len(),
            4,
            "无主行可归属的小字框应保留"
        );
        // 在主行左侧（竖排非注音侧）的小字框：保留
        let blocks = vec![
            block(100.0, 100.0, 140.0, 500.0),
            block(300.0, 100.0, 340.0, 500.0),
            block(500.0, 100.0, 540.0, 500.0),
            block(75.0, 200.0, 90.0, 320.0),
        ];
        assert_eq!(absorb_furigana(blocks).len(), 4, "非注音侧的小字框应保留");
    }

    /// 异常（边界）：横排小字框在主行上方才视为注音；下方的小行不并。
    #[test]
    fn absorb_furigana_requires_ruby_side() {
        let above = vec![
            block(100.0, 300.0, 600.0, 340.0),
            block(700.0, 300.0, 1200.0, 340.0),
            block(1300.0, 300.0, 1800.0, 340.0),
            block(150.0, 270.0, 400.0, 285.0),
        ];
        assert_eq!(absorb_furigana(above).len(), 3, "横排注音在主行上方应并入");
        let below = vec![
            block(100.0, 300.0, 600.0, 340.0),
            block(700.0, 300.0, 1200.0, 340.0),
            block(1300.0, 300.0, 1800.0, 340.0),
            block(150.0, 350.0, 400.0, 365.0),
        ];
        assert_eq!(absorb_furigana(below).len(), 4, "主行下方的小行不并");
    }
}

#[cfg(test)]
mod block_marks {
    use super::*;
    use crate::services::recognition::test_support::block;

    /// 正常：块归组的间距阈值明显宽于同一气泡内的列间距——间距约两倍线宽的两列仍归同一个块。
    #[test]
    fn block_marks_keep_columns_within_coarse_gap() {
        let blocks = vec![
            block(100.0, 100.0, 140.0, 500.0),
            // 间距 ≈ 1.6× 线宽（40）：同一气泡内的列距量级，应归同一个块
            block(204.0, 100.0, 244.0, 500.0),
            // 间距 ≈ 6× 线宽：间距突变，另起一块
            block(480.0, 100.0, 520.0, 500.0),
        ];
        let marks = block_marks(&blocks);
        assert_eq!(marks[0], marks[1], "间距不大的两列应归同一个块");
        assert_ne!(marks[0], marks[2], "间距突变处应切成两块");
    }

    /// 正常：几何邻近的行分到同一块，间距大的行分到不同块。
    #[test]
    fn block_marks_group_adjacent_lines() {
        let blocks = vec![
            block(100.0, 100.0, 140.0, 500.0),
            block(160.0, 100.0, 200.0, 500.0),
            block(600.0, 100.0, 640.0, 500.0),
        ];
        let marks = block_marks(&blocks);
        assert_eq!(marks.len(), 3);
        assert_eq!(marks[0], marks[1], "邻近两行应同段");
        assert_ne!(marks[0], marks[2], "间距大的行应不同段");
    }

    /// 异常（边界）：间隙小但沿文字方向不重叠的行不同段。
    #[test]
    fn block_marks_separate_without_text_overlap() {
        let blocks = vec![
            block(100.0, 100.0, 140.0, 300.0),
            block(160.0, 400.0, 200.0, 600.0),
        ];
        let marks = block_marks(&blocks);
        assert_ne!(marks[0], marks[1], "沿文字方向不重叠的行不应同段");
    }
}
