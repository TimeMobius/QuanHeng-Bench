use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// A single model returned by /v1/models
#[derive(Debug, Clone, Serialize, Deserialize)]
#[allow(dead_code)] // fields mirror the upstream payload; not all are displayed
pub struct ModelInfo {
    pub id: String,
    #[serde(default)]
    pub object: Option<String>,
    #[serde(default)]
    pub created: Option<i64>,
    #[serde(default)]
    pub owned_by: Option<String>,
}

#[derive(Debug, Deserialize)]
#[allow(dead_code)]
pub struct ModelsResponse {
    pub data: Vec<ModelInfo>,
    #[serde(default)]
    pub object: Option<String>,
}

/// Chat completion request payload
#[derive(Debug, Serialize)]
pub struct ChatRequest {
    pub model: String,
    pub messages: Vec<ChatMessage>,
    pub max_tokens: u32,
    pub stream: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_options: Option<StreamOptions>,
}

#[derive(Debug, Serialize)]
pub struct StreamOptions {
    pub include_usage: bool,
}

#[derive(Debug, Serialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

/// A streamed chat completion chunk
#[derive(Debug, Deserialize)]
pub struct ChatChunk {
    #[serde(default)]
    pub choices: Vec<ChunkChoice>,
    #[serde(default)]
    pub usage: Option<UsageInfo>,
    /// Some gateways report failures as a 200 SSE frame: `{"error": {...}}`.
    #[serde(default)]
    pub error: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
#[allow(dead_code)]
pub struct ChunkChoice {
    #[serde(default)]
    pub delta: DeltaContent,
    #[serde(default)]
    pub finish_reason: Option<String>,
    #[serde(default)]
    pub index: i64,
}

#[derive(Debug, Deserialize, Default)]
pub struct DeltaContent {
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub reasoning: Option<String>,
    #[serde(default)]
    pub reasoning_content: Option<String>,
    #[allow(dead_code)]
    #[serde(default)]
    pub role: Option<String>,
}

#[derive(Debug, Deserialize)]
#[allow(dead_code)]
pub struct UsageInfo {
    #[serde(default)]
    pub completion_tokens: Option<i64>,
    #[serde(default)]
    pub prompt_tokens: Option<i64>,
    #[serde(default)]
    pub total_tokens: Option<i64>,
}

/// Results for a single request
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct RequestResult {
    pub model: String,
    pub concurrency: usize,
    pub ttft_ms: f64,
    pub output_speed_tps: f64,
    /// 该请求是否有真实的逐 token 节奏（首 token 与末 token 之间有明显间隔）。
    ///
    /// 非流式/一次性返回时解码窗口≈0，算出的"速度"没有意义。之前用
    /// total_duration 兜底，导致同一档里 avg 用加权窗口、分位数用兜底值，
    /// 出现"均值 > 最大值"的自相矛盾。现在改为标记并统一排除。
    pub has_cadence: bool,
    pub tokens_per_second: f64,
    pub total_tokens: i64,
    /// Input tokens of this request: `usage.prompt_tokens` when the server
    /// answered usage, otherwise the character estimate of the prompt.
    pub prompt_tokens: i64,
    /// True when the server returned a usage frame (exact-token caliber).
    pub used_usage: bool,
    /// Measured wall-clock of this single request (send → last byte).
    ///
    /// Kept separate from TTFT + generation: it is the actual observed
    /// duration, used to decide whether `concurrency` requests really ran in
    /// parallel (wave theory vs. real clock).
    pub single_request_ms: f64,
    pub success: bool,
    pub cancelled: bool,
    pub error: Option<String>,
}

impl RequestResult {
    pub fn failure(
        model: &str,
        concurrency: usize,
        ttft_ms: f64,
        error: impl Into<String>,
    ) -> Self {
        RequestResult {
            model: model.to_string(),
            concurrency,
            ttft_ms,
            output_speed_tps: 0.0,
            has_cadence: false,
            tokens_per_second: 0.0,
            total_tokens: 0,
            prompt_tokens: 0,
            used_usage: false,
            single_request_ms: 0.0,
            success: false,
            cancelled: false,
            error: Some(error.into()),
        }
    }

    pub fn cancelled(model: &str, concurrency: usize) -> Self {
        RequestResult {
            model: model.to_string(),
            concurrency,
            ttft_ms: 0.0,
            output_speed_tps: 0.0,
            has_cadence: false,
            tokens_per_second: 0.0,
            total_tokens: 0,
            prompt_tokens: 0,
            used_usage: false,
            single_request_ms: 0.0,
            success: false,
            cancelled: true,
            error: Some("cancelled".to_string()),
        }
    }
}

/// Aggregated results for one model + concurrency level
#[derive(Debug, Clone, Serialize)]
pub struct AggregatedResult {
    pub model: String,
    pub concurrency: usize,
    pub request_count: usize,
    pub error_count: usize,
    pub avg_ttft_ms: f64,
    pub min_ttft_ms: f64,
    pub max_ttft_ms: f64,
    pub p50_ttft_ms: f64,
    pub p95_ttft_ms: f64,
    pub p99_ttft_ms: f64,
    pub avg_output_speed_tps: f64,
    /// Decode 速度分布（与 TTFT 的分位数对称）。
    /// decode 速度是"越高越好"，所以这些是**下沿**指标：p95 越低说明慢请求越多。
    pub min_output_speed_tps: f64,
    pub max_output_speed_tps: f64,
    pub p50_output_speed_tps: f64,
    pub p95_output_speed_tps: f64,
    pub p99_output_speed_tps: f64,
    pub avg_tps: f64,
    pub total_tokens: i64,
    /// Mean input tokens per successful request (usage or estimate).
    pub input_tokens_avg: f64,
    /// Mean output tokens per successful request.
    pub output_tokens_avg: f64,
    /// "usage" when any request in this level received an exact usage frame,
    /// otherwise "estimate" (character-based token heuristic).
    pub token_source: String,
    /// Measured single-request wall clock (mean over successful requests).
    pub single_request_ms: f64,
    /// Requests issued / concurrency: how many sequential waves this level ran.
    pub wave_count: f64,
    /// `total_duration_secs / (wave_count × single_request_ms)`.
    /// ≈1.0 means all `concurrency` requests truly overlapped (the level is not
    /// saturated yet); >1 means requests queued behind each other.
    pub saturation_ratio: f64,
    pub success_rate: f64,
    pub total_duration_secs: f64,
    #[serde(skip)]
    pub error_summary: BTreeMap<String, usize>,
}

/// Daily test summary stored in DB
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DailyTestRecord {
    pub id: i64,
    pub test_date: String,
    pub model: String,
    pub concurrency: usize,
    pub request_count: usize,
    #[serde(default)]
    pub error_count: usize,
    #[serde(default)]
    pub error_summary: BTreeMap<String, usize>,
    pub avg_ttft_ms: f64,
    pub min_ttft_ms: f64,
    pub max_ttft_ms: f64,
    pub p50_ttft_ms: f64,
    pub p95_ttft_ms: f64,
    pub p99_ttft_ms: f64,
    pub avg_output_speed_tps: f64,
    /// Decode 速度分布（与 TTFT 的分位数对称）。
    /// decode 速度是"越高越好"，所以这些是**下沿**指标：p95 越低说明慢请求越多。
    pub min_output_speed_tps: f64,
    pub max_output_speed_tps: f64,
    pub p50_output_speed_tps: f64,
    pub p95_output_speed_tps: f64,
    pub p99_output_speed_tps: f64,
    pub avg_tps: f64,
    pub total_tokens: i64,
    /// Mean input tokens per request (0 for legacy v1 records).
    #[serde(default)]
    pub input_tokens: f64,
    /// Mean output tokens per request (0 for legacy v1 records).
    #[serde(default)]
    pub output_tokens: f64,
    /// "usage" | "estimate" | "unknown" (legacy v1 records cannot be told).
    #[serde(default)]
    pub token_source: String,
    /// Measurement protocol the record was produced under ("1" legacy / "2").
    #[serde(default)]
    pub protocol_version: String,
    /// Whether prefix-cache busting was active for this record.
    #[serde(default)]
    pub cache_bust: bool,
    /// Measured single-request wall clock (ms). 0 for legacy v1 records.
    #[serde(default)]
    pub single_request_ms: f64,
    /// Sequential waves this level ran (`request_count / concurrency`).
    #[serde(default)]
    pub wave_count: f64,
    /// Real clock vs. ideal parallel clock; ≈1 = not saturated, >1 = queued.
    #[serde(default)]
    pub saturation_ratio: f64,
    pub success_rate: f64,
    pub total_duration_secs: f64,
    pub created_at: String,
    #[serde(default)]
    pub created_at_local: String,
}

/// Weighted summary over a set of records.
///
/// All averages are weighted by `request_count`, so a level that produced
/// 64 requests does not weigh the same as one that produced 3.
#[derive(Debug, Clone, Serialize, Default)]
pub struct Summary {
    pub models: usize,
    pub models_tested: usize,
    pub requests: usize,
    pub error_count: usize,
    pub tokens: i64,
    pub avg_ttft_ms: Option<f64>,
    pub p95_ttft_ms: Option<f64>,
    pub avg_output_speed_tps: Option<f64>,
    /// Decode P95（按请求数加权），与 `p95_ttft_ms` 对称。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub p95_output_speed_tps: Option<f64>,
    /// Mean input tokens per request (weighted); None for v1-only data.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<f64>,
    /// Mean output tokens per request (weighted).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<f64>,
    /// Prefill effective throughput = input_tokens / (TTFT / 1000), t/s.
    ///
    /// 与 Decode 速度同量纲，便于在概览里并排比较"预填充"与"解码"两个阶段。
    /// v1 记录没有 input_tokens，这里为 None。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prefill_tps: Option<f64>,
    pub avg_tps: Option<f64>,
    pub success_rate: Option<f64>,
    pub duration_secs: f64,
    pub max_concurrency: usize,
}

impl Summary {
    pub fn from_records(records: &[DailyTestRecord]) -> Self {
        let mut models: Vec<&str> = records.iter().map(|r| r.model.as_str()).collect();
        models.sort_unstable();
        models.dedup();

        // `requests` counts attempts (successes + failures): a run where every
        // request failed must still report success_rate = 0, not NULL.
        let attempts: usize = records
            .iter()
            .map(|r| r.request_count + r.error_count)
            .sum();
        // Latency/throughput only exist for successful requests.
        let successful: usize = records.iter().map(|r| r.request_count).sum();
        let weight_by = |total: usize, pick: fn(&DailyTestRecord) -> f64| -> Option<f64> {
            if total == 0 {
                None
            } else {
                Some(
                    records
                        .iter()
                        .map(|r| pick(r) * r.request_count as f64)
                        .sum::<f64>()
                        / total as f64,
                )
            }
        };

        // ---- 速度类指标按 token 加权（与档位内 / 多轮合并保持同一口径）----
        //
        // 一个模型在 8 个并发档各有一行，简单平均会给 1 并发（样本少）和
        // 128 并发（样本多）相同权重，与本工具"看真实能力"的定位相悖。
        // 这里按各档实际处理的 token 量加权：
        //   TTFT   ← 输入 token
        //   Decode ← 输出 token（解码窗口反推）
        let total_input_tokens: f64 = records
            .iter()
            .map(|r| r.input_tokens.max(1.0) * r.request_count as f64)
            .sum();
        let total_output_tokens: f64 = records.iter().map(|r| r.total_tokens as f64).sum();

        let ttft_by_input = if total_input_tokens > 0.0 {
            Some(
                records
                    .iter()
                    .map(|r| r.avg_ttft_ms * r.input_tokens.max(1.0) * r.request_count as f64)
                    .sum::<f64>()
                    / total_input_tokens,
            )
        } else {
            None
        };

        // Decode 同样各档等权。按输出 token 加权时 c128 独占权重，实测会把
        // 排序弄反：token 加权 qwen35-2b(47.6) > xk-lead(43.7)，
        // 而各档平均 xk-lead(81.0) > qwen35-2b(68.4)。
        let per_level_decode: Vec<f64> = records
            .iter()
            .filter(|r| r.request_count > 0 && r.avg_output_speed_tps > 0.0)
            .map(|r| r.avg_output_speed_tps)
            .collect();
        let decode_by_output = if per_level_decode.is_empty() {
            None
        } else {
            Some(per_level_decode.iter().sum::<f64>() / per_level_decode.len() as f64)
        };

        // 聚合吞吐同样用「各档等权平均」，与 prefill 的汇总口径保持一致。
        //
        // 按总量相除时，请求数多的档（c128）权重压倒性占优，会掩盖低并发的
        // 表现：实测 qwen35-2b 总量相除 899 t/s < xk-lead 1039 t/s，
        // 但按各档平均则是 1453 > 1234 —— 排序直接反转。既然能力评分回答的是
        // 「整体表现」，就应各档等权。
        let per_level_tps: Vec<f64> = records
            .iter()
            .filter(|r| r.request_count > 0 && r.total_duration_secs > 0.0 && r.total_tokens > 0)
            .map(|r| r.total_tokens as f64 / r.total_duration_secs)
            .collect();
        let tps_by_output = if per_level_tps.is_empty() {
            None
        } else {
            Some(per_level_tps.iter().sum::<f64>() / per_level_tps.len() as f64)
        };
        let success_weight = |pick: fn(&DailyTestRecord) -> f64| -> Option<f64> {
            if attempts == 0 {
                None
            } else {
                Some(
                    records
                        .iter()
                        .map(|r| pick(r) * (r.request_count + r.error_count) as f64)
                        .sum::<f64>()
                        / attempts as f64,
                )
            }
        };

        Summary {
            models: models.len(),
            models_tested: models.len(),
            requests: attempts,
            error_count: records.iter().map(|r| r.error_count).sum(),
            tokens: records.iter().map(|r| r.total_tokens).sum(),
            avg_ttft_ms: ttft_by_input,
            p95_ttft_ms: weight_by(successful, |r| r.p95_ttft_ms),
            avg_output_speed_tps: decode_by_output,
            p95_output_speed_tps: weight_by(successful, |r| r.p95_output_speed_tps),
            input_tokens: weight_opt(records, successful, |r| r.input_tokens),
            output_tokens: weight_opt(records, successful, |r| r.output_tokens),
            prefill_tps: prefill_tps_of(records, successful),
            avg_tps: tps_by_output,
            success_rate: success_weight(|r| r.success_rate),
            duration_secs: records
                .iter()
                .map(|r| r.total_duration_secs)
                .sum::<f64>()
                .max(0.0),
            max_concurrency: records.iter().map(|r| r.concurrency).max().unwrap_or(0),
        }
    }
}

/// Weighted mean of an optional per-record metric; None when every record is 0
/// (legacy v1 rows have no token breakdown).
fn weight_opt(
    records: &[DailyTestRecord],
    total: usize,
    pick: fn(&DailyTestRecord) -> f64,
) -> Option<f64> {
    if total == 0 {
        return None;
    }
    let sum: f64 = records
        .iter()
        .map(|r| pick(r) * r.request_count as f64)
        .sum();
    if sum <= 0.0 {
        return None;
    }
    Some(sum / total as f64)
}

/// Prefill effective throughput across records: total input tokens over total
/// time spent waiting for the first token.
///
/// 用"总量相除"而不是"逐条速度取平均"：TTFT 相差悬殊时，后者会被慢的那条
/// 主导，而前者等价于整体预填充带宽。
fn prefill_tps_of(records: &[DailyTestRecord], total: usize) -> Option<f64> {
    if total == 0 {
        return None;
    }
    // 各并发档**等权**平均，而不是按 token 量加权。
    //
    // 按 token 加权会让高并发档独占话语权：c128 有 128 个请求、约 2 万输入
    // token，权重是 c1（10 请求 / 850 token）的 24 倍。结果是「低并发的优势
    // 被稀释、高并发的劣势被放大」——xk-lead 在 c1 比 qwen35-2b 快 10%，
    // 在 c128 慢 58%，加权后总分反而最低，与「整体 prefill 性能」的直觉相悖。
    //
    // 等权平均回答的是「这个模型在各个并发条件下平均表现如何」，
    // 与雷达图/能力评分的语义一致。
    let per_level: Vec<f64> = records
        .iter()
        .filter(|r| r.request_count > 0 && r.input_tokens > 0.0 && r.avg_ttft_ms > 0.0)
        .map(|r| r.input_tokens / (r.avg_ttft_ms / 1000.0))
        .collect();
    if per_level.is_empty() {
        return None;
    }
    Some(per_level.iter().sum::<f64>() / per_level.len() as f64)
}

/// One model as exposed by the dashboard payload.
#[derive(Debug, Clone, Serialize)]
pub struct DashboardModel {
    pub id: String,
    pub icon: String,
    pub tested: bool,
    pub status: String,
    pub has_data: bool,
    pub records: Vec<DailyTestRecord>,
    pub summary: Summary,
}

#[derive(Debug, Clone, Serialize)]
pub struct BestEntry {
    pub model: String,
    pub value: f64,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct BestSummary {
    pub ttft: Option<BestEntry>,
    pub tps: Option<BestEntry>,
    pub output_speed: Option<BestEntry>,
    pub success_rate: Option<BestEntry>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ScheduledView {
    pub hour: u32,
    pub minute: u32,
    pub cron_utc: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConfigView {
    pub base_url: String,
    pub concurrency_levels: Vec<usize>,
    pub requests_per_level: usize,
    pub test_runs: usize,
    pub questions_per_run: usize,
    pub max_tokens: u32,
    /// Effective output budget (`OUTPUT_TOKENS`, else `MAX_TOKENS`).
    pub output_tokens: u32,
    /// Target input length in tokens (0 = question bank as-is).
    pub input_tokens: u32,
    /// "auto" | "on" | "off" — how exact token usage is obtained.
    pub stream_include_usage: String,
    /// Protocol v2 prefix-cache busting active?
    pub cache_bust: bool,
    /// One-off model-level warm-up request count.
    pub warmup_requests: usize,
    /// Measurement protocol implemented by this binary ("2").
    pub protocol_version: String,
    pub request_timeout_secs: u64,
    pub timezone_offset_hours: i32,
    pub scheduled: ScheduledView,
    pub models_cache_secs: u64,
    pub cancel_supported: bool,
    pub version: String,
}

/// Per-model progress while a run is in flight.
#[derive(Debug, Clone, Serialize)]
pub struct ModelProgressView {
    pub name: String,
    pub total: usize,
    pub completed: usize,
    pub status: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct StatusView {
    pub running: bool,
    pub cancel_requested: bool,
    pub message: Option<String>,
    pub progress: Option<f64>,
    pub total_requests: Option<usize>,
    pub completed_requests: Option<usize>,
    pub elapsed_secs: Option<f64>,
    pub started_at: Option<String>,
    pub last_run: Option<String>,
    pub last_run_status: Option<String>,
    pub models: Vec<ModelProgressView>,
}

/// Status for running tests
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TestStatus {
    pub running: bool,
    pub progress: Option<f64>,
    pub total_requests: Option<usize>,
    pub completed_requests: Option<usize>,
    pub message: Option<String>,
    pub last_run: Option<String>,
    pub last_run_status: Option<String>,
    pub started_at: Option<String>,
    pub elapsed_secs: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DashboardResponse {
    pub date: String,
    pub today: String,
    pub dates: Vec<String>,
    pub models: Vec<DashboardModel>,
    pub summary: Summary,
    pub best: BestSummary,
    pub status: StatusView,
    pub config: ConfigView,
    pub run_log: Vec<RunLogEntry>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RunLogEntry {
    pub id: i64,
    pub started_at: String,
    pub finished_at: Option<String>,
    pub duration_secs: Option<f64>,
    pub mode: String,
    pub target: Option<String>,
    pub status: String,
    pub message: Option<String>,
    pub record_count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct TrendPoint {
    pub date: String,
    pub value: Option<f64>,
    pub request_count: usize,
    pub success_rate: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TrendResponse {
    pub model: String,
    pub metric: String,
    pub concurrency: Option<usize>,
    pub points: Vec<TrendPoint>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ModelsView {
    pub models: Vec<ModelInfo>,
    pub fetched_at: String,
    pub cached: bool,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct RunModelRequest {
    pub model: String,
}

#[derive(Debug, Deserialize)]
pub struct DashboardQuery {
    #[serde(default)]
    pub date: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct TrendQuery {
    pub model: String,
    #[serde(default)]
    pub metric: Option<String>,
    #[serde(default)]
    pub concurrency: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct ExportQuery {
    #[serde(default)]
    pub date: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct RunLogQuery {
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct ModelsQuery {
    #[serde(default)]
    pub refresh: Option<String>,
}

/// Return today's date string (YYYY-MM-DD) in the configured timezone.
/// e.g. offset_hours=8 for UTC+8, offset_hours=-5 for UTC-5.
pub fn today_local(offset_hours: i32) -> String {
    local_now(offset_hours)
        .get(0..10)
        .unwrap_or_default()
        .to_string()
}

/// Current local timestamp formatted as `YYYY-MM-DD HH:MM:SS`.
pub fn local_now(offset_hours: i32) -> String {
    let local = chrono::Utc::now() + chrono::Duration::hours(offset_hours as i64);
    local.format("%Y-%m-%d %H:%M:%S").to_string()
}

/// Validate a strictly zero-padded `YYYY-MM-DD` date string.
///
/// chrono would accept `2026-8-27`; because dates are compared as stored
/// strings, a non-padded value would silently match no rows instead of being
/// rejected as bad input.
pub fn is_valid_date(value: &str) -> bool {
    let bytes = value.as_bytes();
    value.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
}

/// Compute the four-level health indicator used across the UI.
pub fn health_status(records: &[DailyTestRecord]) -> &'static str {
    if records.is_empty() {
        return "none";
    }
    if records.iter().all(|r| r.success_rate >= 99.0) {
        "good"
    } else if records.iter().any(|r| r.success_rate < 80.0) {
        "bad"
    } else {
        "warn"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(
        model: &str,
        concurrency: usize,
        request_count: usize,
        error_count: usize,
        ttft: f64,
        tps: f64,
        success_rate: f64,
    ) -> DailyTestRecord {
        record_tokens(
            model,
            concurrency,
            request_count,
            error_count,
            ttft,
            tps,
            success_rate,
            0.0,
            0.0,
            100,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn record_tokens(
        model: &str,
        concurrency: usize,
        request_count: usize,
        error_count: usize,
        ttft: f64,
        tps: f64,
        success_rate: f64,
        input_tokens: f64,
        output_tokens: f64,
        total_tokens: i64,
    ) -> DailyTestRecord {
        DailyTestRecord {
            id: 0,
            test_date: "2026-08-27".to_string(),
            model: model.to_string(),
            concurrency,
            request_count,
            error_count,
            error_summary: BTreeMap::new(),
            avg_ttft_ms: ttft,
            min_ttft_ms: ttft,
            max_ttft_ms: ttft,
            p50_ttft_ms: ttft,
            p95_ttft_ms: ttft,
            p99_ttft_ms: ttft,
            avg_output_speed_tps: tps,
            min_output_speed_tps: tps * 0.8,
            max_output_speed_tps: tps * 1.2,
            p50_output_speed_tps: tps,
            p95_output_speed_tps: tps * 0.85,
            p99_output_speed_tps: tps * 0.8,
            avg_tps: tps,
            total_tokens,
            input_tokens,
            output_tokens,
            token_source: String::new(),
            protocol_version: "1".to_string(),
            cache_bust: false,
            single_request_ms: 0.0,
            wave_count: 0.0,
            saturation_ratio: 0.0,
            success_rate,
            total_duration_secs: 10.0,
            created_at: "2026-08-27 00:00:00".to_string(),
            created_at_local: "2026-08-27 08:00:00".to_string(),
        }
    }

    #[test]
    fn summary_averages_speed_metrics_per_level_not_by_token_volume() {
        // 两档数据，刻意让"各档等权"和"按 token 量加权"得出不同排序：
        //   c1 : 3 请求 × 输入 1000 / 输出 10，TTFT 100ms，decode 10 t/s
        //   c8 : 1 请求 × 输入  100 / 输出 900，TTFT 500ms，decode 30 t/s
        //
        // 各档等权：decode = (10+30)/2 = 20 t/s
        // 按 token 加权：930 / (30/10 + 900/30) ≈ 28.2 t/s  ← 已被否决
        let records = vec![
            record_tokens("m", 1, 3, 1, 100.0, 10.0, 75.0, 1000.0, 10.0, 30),
            record_tokens("m", 8, 1, 0, 500.0, 30.0, 100.0, 100.0, 900.0, 900),
        ];
        let summary = Summary::from_records(&records);

        assert_eq!(summary.requests, 5, "attempts = successes + failures");
        assert_eq!(summary.error_count, 1);
        assert_eq!(summary.tokens, 930, "总输出 token 相加");
        assert!(
            (summary.success_rate.unwrap() - 80.0).abs() < 1e-9,
            "成功率仍按请求数加权"
        );

        // Prefill 各档等权：(1000/0.1 + 100/0.5) / 2 = (10000 + 200) / 2 = 5100
        let expect_prefill = (1000.0 / 0.1 + 100.0 / 0.5) / 2.0;
        assert!(
            (summary.prefill_tps.unwrap() - expect_prefill).abs() < 1e-6,
            "Prefill 应各档等权：期望 {}, 实际 {:?}",
            expect_prefill,
            summary.prefill_tps
        );

        // Decode 各档等权：(10 + 30) / 2 = 20
        assert!(
            (summary.avg_output_speed_tps.unwrap() - 20.0).abs() < 1e-9,
            "Decode 应各档等权 = 20 t/s，实际 {:?}",
            summary.avg_output_speed_tps
        );

        // 聚合吞吐各档等权：两档 total_duration 都是 10s（fixture 固定值），
        // 各自的 total_tokens/duration = 3.0 与 90.0，等权平均 46.5。
        let expect_tps = ((30.0 / 10.0) + (900.0 / 10.0)) / 2.0;
        assert!(
            (summary.avg_tps.unwrap() - expect_tps).abs() < 1e-6,
            "聚合吞吐应各档等权：期望 {}, 实际 {:?}",
            expect_tps,
            summary.avg_tps
        );

        assert_eq!(summary.max_concurrency, 8);
    }

    #[test]
    fn summary_of_a_total_failure_reports_zero_success_rate() {
        let records = vec![record("m", 1, 0, 3, 0.0, 0.0, 0.0)];
        let summary = Summary::from_records(&records);
        assert_eq!(summary.requests, 3);
        assert_eq!(summary.error_count, 3);
        assert_eq!(summary.success_rate, Some(0.0));
        assert_eq!(
            summary.avg_ttft_ms, None,
            "no successful request has a latency"
        );
    }

    #[test]
    fn summary_of_empty_records_is_null_not_nan() {
        let summary = Summary::from_records(&[]);
        assert_eq!(summary.requests, 0);
        assert_eq!(summary.tokens, 0);
        assert!(summary.avg_ttft_ms.is_none());
        assert!(summary.success_rate.is_none());
        assert_eq!(summary.max_concurrency, 0);
    }

    #[test]
    fn health_status_uses_documented_thresholds() {
        assert_eq!(health_status(&[]), "none");
        assert_eq!(
            health_status(&[record("m", 1, 10, 0, 1.0, 1.0, 99.0)]),
            "good"
        );
        assert_eq!(
            health_status(&[record("m", 1, 10, 1, 1.0, 1.0, 95.0)]),
            "warn"
        );
        assert_eq!(
            health_status(&[record("m", 1, 10, 9, 1.0, 1.0, 10.0)]),
            "bad"
        );
    }

    #[test]
    fn date_validation_rejects_malformed_input() {
        assert!(is_valid_date("2026-08-27"));
        assert!(!is_valid_date("2026-8-27"));
        assert!(!is_valid_date("../../etc/passwd"));
        assert!(!is_valid_date(""));
    }
}
