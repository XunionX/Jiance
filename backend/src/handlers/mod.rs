// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

use axum::routing::{delete, get, post, put};
use axum::Router;

use crate::AppState;

pub mod browse;
pub mod monitoring;
pub mod dict;
pub mod reset;
pub mod labels;
pub mod library_roots;
pub mod model_manager;
pub mod pages;
pub mod recognition;
pub mod scan;
pub mod settings;
pub mod task;
pub mod translation;
pub mod volumes;

pub fn router(state: AppState) -> Router<AppState> {
    Router::new()
        .route("/browse-directory", get(browse::list_directory))
        .route("/library-roots", get(library_roots::list).post(library_roots::create))
        .route("/library-roots/:id", delete(library_roots::delete))
        .route("/library-roots/scan", post(scan::trigger_scan))
        .route("/volumes/thumbnails/generate", post(volumes::generate_thumbnails))
        .route("/volumes", post(volumes::list))
        .route("/volumes/:id", get(volumes::get))
        .route("/volumes/:id/reindex", post(volumes::reindex))
        .route("/volumes/:id/prev", post(volumes::get_prev_neighbor))
        .route("/volumes/:id/next", post(volumes::get_next_neighbor))
        .route("/volumes/:id/neighbors", post(volumes::get_neighbors))
        .route("/volumes/:id/page-index", post(volumes::get_page_index))
        .route("/volumes/:id/pages", post(pages::get_pages))
        .route("/volumes/:id/pages/:page", get(pages::get_page))
        .route("/recognition", post(recognition::post_recognition))
        .route("/translation", post(translation::post_translation))
        .route("/models", get(model_manager::list))
        .route("/models/:name/download", post(model_manager::download))
        .route("/models/:name", delete(model_manager::delete))
        .route("/volumes/:id/thumbnails/:num", get(pages::get_thumbnail))
        .route("/settings/schema", get(settings::get_schema))
        .route("/settings", get(settings::get_settings).patch(settings::update_settings))
        .route("/tasks/query", post(task::list))
        .route("/tasks/:task_id", get(task::get))
        .route("/label-types", get(dict::label_types))
        .route("/volume-kinds", get(dict::volume_kinds))
        .route("/scan-modes", get(dict::scan_modes))
        .route("/reset", post(reset::reset))
        .route("/labels", get(labels::list).post(labels::create))
        .route("/labels/:id", delete(labels::delete))
        .route("/labels/:id/rename", put(labels::rename))
        .route("/labels/:id/disabled", put(labels::set_disabled))
        .route("/labels/sources", get(labels::sources))
        .route("/labels/recompute", post(labels::recompute))
        .route("/monitoring/page-cache", get(monitoring::page_cache))
        .route("/monitoring/io-cache", get(monitoring::io_cache))
        .with_state(state)
}