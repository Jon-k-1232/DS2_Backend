locals {
  widgets = [
    { title = "Tracker auto-posts", metric = "ai.autoPosted", dims = "", stat = "Sum" },
    { title = "Tracker holds by reason", metric = "ai.held", dims = ",reason", stat = "Sum" },
    { title = "Reviewer edits by field", metric = "ai.corrected", dims = ",field", stat = "Sum" },
    { title = "Judge verdicts by mode", metric = "judge.verdict", dims = ",verdict,mode", stat = "Sum" },
    { title = "Bedrock errors by model", metric = "bedrock.error", dims = ",model", stat = "Sum" },
    { title = "Bedrock latency p50 (ms)", metric = "bedrock.latencyMs", dims = ",model", stat = "p50" },
    { title = "Bedrock latency p95 (ms)", metric = "bedrock.latencyMs", dims = ",model", stat = "p95" },
    { title = "Known Bedrock cost by model (USD)", metric = "bedrock.costUsd", dims = ",model", stat = "Sum" }
  ]
}

resource "aws_cloudwatch_dashboard" "monitoring" {
  dashboard_name = "DS2-AI"
  dashboard_body = jsonencode({
    start = "-P7D"
    widgets = concat([
      for index, widget in local.widgets : {
        type   = "metric"
        x      = index % 2 * 12
        y      = floor(index / 2) * 6
        width  = 12
        height = 6
        properties = {
          title   = widget.title
          view    = "timeSeries"
          region  = var.region
          period  = 3600
          metrics = [[{
            expression = "SEARCH('{DS2/AI${widget.dims}} MetricName=\"${widget.metric}\"', '${widget.stat}', 3600)"
            id         = "m1"
          }]]
        }
      }
    ], [{
      type = "metric", x = 0, y = 24, width = 24, height = 6
      properties = {
        title = "Daily posting cohorts (%)", region = var.region, view = "timeSeries", period = local.day
        metrics = [
          [local.namespace, "ai.dailyAutoPostPct", { stat = "Average" }],
          [local.namespace, "ai.previousWeekAutoPostPct", { stat = "Average" }],
          [local.namespace, "ai.dailyCorrectionPct", { stat = "Maximum" }]
        ]
      }
    }])
  })
}
