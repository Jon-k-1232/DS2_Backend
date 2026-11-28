terraform {
  required_version = ">= 1.3"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.0, < 7.0"
    }
  }
}

variable "region" {
  type        = string
  description = "AWS region receiving DS2 backend EMF logs."
}

variable "alarm_email" {
  type        = string
  sensitive   = true
  description = "Operator mailbox for the confirmed SNS subscription."
}

provider "aws" {
  region = var.region
}

resource "aws_sns_topic" "monitoring" {
  name = "ds2-ai-monitoring"
}

resource "aws_sns_topic_subscription" "operator" {
  topic_arn = aws_sns_topic.monitoring.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

locals {
  namespace = "DS2/AI"
  day       = 86400
  actions   = [aws_sns_topic.monitoring.arn]
}

resource "aws_cloudwatch_metric_alarm" "disagreement" {
  alarm_name          = "ds2-ai-judge-disagreement"
  alarm_description   = "More than 15% of available daily verdicts disagree across shadow and enforce modes."
  comparison_operator = "GreaterThanThreshold"
  threshold           = 15
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions

  metric_query {
    id          = "rate"
    expression  = "IF((FILL(a,0)+FILL(d,0)+FILL(u,0))>0,100*FILL(d,0)/(FILL(a,0)+FILL(d,0)+FILL(u,0)))"
    label       = "Disagreement (%)"
    return_data = true
  }

  dynamic "metric_query" {
    for_each = { a = "agree", d = "disagree", u = "unsure" }
    content {
      id          = metric_query.key
      return_data = false
      metric {
        namespace   = local.namespace
        metric_name = "judge.verdict"
        dimensions  = { verdict = metric_query.value }
        period      = local.day
        stat        = "Sum"
      }
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "bedrock_errors" {
  alarm_name          = "ds2-ai-bedrock-errors"
  alarm_description   = "At least five Bedrock calls ended in error within ten minutes."
  namespace           = local.namespace
  metric_name         = "bedrock.error"
  statistic           = "Sum"
  period              = 600
  threshold           = 5
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
}

resource "aws_cloudwatch_metric_alarm" "auto_post_drop" {
  alarm_name          = "ds2-ai-auto-post-rate-drop"
  alarm_description   = "The completed UTC day's auto-post rate fell more than 30% relative to the previous seven calendar days."
  comparison_operator = "GreaterThanThreshold"
  threshold           = 30
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions

  metric_query {
    id          = "drop"
    expression  = "IF(baseline>0,100*(baseline-current)/baseline)"
    label       = "Relative auto-post rate drop (%)"
    return_data = true
  }
  dynamic "metric_query" {
    for_each = { current = "ai.dailyAutoPostPct", baseline = "ai.previousWeekAutoPostPct" }
    content {
      id          = metric_query.key
      return_data = false
      metric {
        namespace   = local.namespace
        metric_name = metric_query.value
        period      = local.day
        stat        = "Average"
      }
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "correction_rate" {
  alarm_name          = "ds2-ai-posting-cohort-correction-rate"
  alarm_description   = "More than 10% of distinct auto-posted rows in a daily posting cohort have reviewer corrections."
  namespace           = local.namespace
  metric_name         = "ai.dailyCorrectionPct"
  statistic           = "Maximum"
  period              = local.day
  threshold           = 10
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
}
