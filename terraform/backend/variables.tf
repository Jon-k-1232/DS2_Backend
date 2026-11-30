variable "aws_region" {
  type    = string
  default = "us-west-2"
}

variable "vpc_id" {
  type    = string
  default = "vpc-04f4c4cf527f99b9a"
}

variable "private_subnet_ids" {
  type = list(string)
  default = [
    "subnet-0acc9b809e7808b43",
    "subnet-0e30e764faaeca235"
  ]
}

variable "assets_bucket_name" {
  type        = string
  default     = "ds2-561979538576"
}

variable "alert_email" {
  type    = string
  default = "jon.kimmel@bearabyte.com"
}

variable "route53_zone_name" {
  type    = string
  default = "kimmeloffice.com"
}

variable "alb_record_name" {
  type    = string
  default = "ds2"
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.micro"
}

variable "db_allocated_storage" {
  type    = number
  default = 20
}

variable "db_max_allocated_storage" {
  type    = number
  default = 100
}

variable "db_multi_az" {
  type    = bool
  default = false
}

variable "db_backup_retention" {
  type    = number
  default = 2
}

variable "db_skip_final_snapshot" {
  type    = bool
  default = true
}

variable "db_allowed_cidrs" {
  type = list(string)
  default = [
    "192.168.0.0/24",
    "192.168.6.0/24",
    "192.168.7.0/26",
    "192.168.10.0/26",
    "192.168.12.0/26",
    "192.168.40.0/24",
    "192.168.168.0/24",
    "173.31.0.0/20"
  ]
}

variable "db_username" {
  type        = string
  description = "Master username for RDS database"
  sensitive   = true
}

variable "db_password" {
  type        = string
  description = "Master password for RDS database"
  sensitive   = true
}

variable "db_final_snapshot_identifier" {
  type        = string
  description = "Final snapshot identifier when destroying the database"
  default     = null
}

# Application secrets
variable "api_token" {
  type        = string
  description = "API token for authentication"
  sensitive   = true
}

variable "s3_access_key_id" {
  type        = string
  description = "AWS S3 access key ID"
  sensitive   = true
}

variable "s3_secret_access_key" {
  type        = string
  description = "AWS S3 secret access key"
  sensitive   = true
}

variable "enable_auto_shutdown" {
  type        = bool
  description = "Enable automatic shutdown from 11pm-6am PST to save costs"
  default     = false
}

variable "node_env" {
  type        = string
  description = "Node environment (development/production)"
  default     = "production"
}

variable "use_app_db_login" {
  type        = bool
  description = "Use the application database login for backend tasks. When false, use the shared RDS master login."
  default     = false
}

variable "internal_customer_ids" {
  type        = string
  description = "Comma-separated list of internal customer IDs"
  default     = "5,6"
}

variable "billing_timezone" {
  type        = string
  description = "IANA time zone used for billing"
  default     = "America/Phoenix"
}

variable "metrics_emf" {
  type        = string
  description = "Controls CloudWatch Embedded Metric Format logging for the backend"
  default     = "on"
}

variable "reply_to_email" {
  type        = string
  description = "Reply-To address for emails the backend sends via SES (the firm mailbox in Google Workspace)"
  default     = "shared.services@jimkimmel.com"
}

variable "from_email" {
  type        = string
  description = "Email address for sending notifications via SES"
  default     = "NetworkNotifications@kimmelOffice.com"
}

variable "s3_bucket_name" {
  type        = string
  description = "S3 bucket name for assets"
}

variable "s3_endpoint" {
  type        = string
  description = "S3 VPC endpoint URL"
}

variable "s3_region" {
  type        = string
  description = "S3 bucket region"
  default     = "us-west-2"
}

variable "backend_image_version" {
  type        = string
  description = "Docker image version tag for backend"
  default     = "v1.0.0"
}

variable "frontend_image_version" {
  type        = string
  description = "Docker image version tag for frontend"
  default     = "v1.0.0"
}

variable "nginx_image_version" {
  type        = string
  description = "Docker image version tag for nginx"
  default     = "v1.0.0"
}

# ----------------------------------------------------------------------------
# Time-tracker AI pipeline (Phase 1 cutover)
# ----------------------------------------------------------------------------
variable "bedrock_region" {
  type        = string
  description = "AWS region for Bedrock InvokeModel calls"
  default     = "us-west-2"
}

variable "local_llm_url" {
  type        = string
  description = "Base URL of the office on-prem LLM gateway, reached from the VPC over the site-to-site VPN. Its bearer token is the ds2-prod-local-llm-token secret."
  default     = "https://llm.hermes.bearabyte.com"
}

variable "llm_log_bucket" {
  type        = string
  description = "S3 bucket name for LLM audit logs (one record per Bedrock InvokeModel call). Matches the bucket created by terraform/s3/prod/main.tf."
  default     = "ds2-561979538576-llm-logs"
}

variable "time_tracker_ai_feature_flag" {
  type        = string
  description = "Time-tracker AI rollout flag. Allowed: off | test | on"
  default     = "off"
  validation {
    condition     = contains(["off", "test", "on"], var.time_tracker_ai_feature_flag)
    error_message = "time_tracker_ai_feature_flag must be one of: off, test, on"
  }
}

variable "time_tracker_ai_test_account_ids" {
  type        = string
  description = "Comma-separated list of account_ids allowed to run the AI pipeline when feature flag is 'test'"
  default     = ""
}

variable "time_tracker_judge" {
  type        = string
  description = "The cross-lab judge reviews every AI tracker proposal. Shadow records verdicts only. Enforce holds disagreements for human review."
  default     = "shadow"
  validation {
    condition     = contains(["off", "shadow", "enforce"], var.time_tracker_judge)
    error_message = "time_tracker_judge must be one of: off, shadow, enforce"
  }
}

variable "auto_insert_confidence_threshold" {
  type        = string
  description = "Combined-confidence threshold (0..1) at or above which a row is auto-inserted into customer_transactions"
  default     = "0.85"
}

# ----------------------------------------------------------------------------
# Google Workspace auth + CORS (2026-09-22: added — task def env had drifted
# from what src/endpoints/auth/auth-service.js and src/app.js actually read,
# so a from-scratch apply would have silently broken Google sign-in and CORS)
# ----------------------------------------------------------------------------
variable "google_client_id" {
  type        = string
  description = "Google OAuth 2.0 client ID (audience for ID-token verification in auth-service.js). Not secret — it is embedded in the frontend's OAuth flow — but no real value is safe to default here; supply per-environment via *.auto.tfvars."
}

variable "google_workspace_domain" {
  type        = string
  description = "Google Workspace hosted-domain restriction for sign-in (auth-service.js rejects any ID token whose hd claim doesn't match)."
  default     = "jimkimmel.com"
}

variable "cors_origin" {
  type        = string
  description = "Comma-separated list of allowed CORS origins (src/app.js). Should include the deployed frontend URL; keep in sync with FRONT_END_URL_PROD (alb_record_name.route53_zone_name)."
  default     = "https://ds2.kimmeloffice.com"
}
