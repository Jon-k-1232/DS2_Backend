#########
# IAM user and access for DS2 bucket
#########
resource "aws_iam_user" "ds2_bucket_user" {
  name = var.iam_user_name

  tags = {
    Purpose     = "DS2 S3 bucket access"
    Environment = "dev"
    ManagedBy   = "Terraform"
  }
}

data "aws_iam_policy_document" "ds2_bucket_access" {
  statement {
    sid    = "AllowBucketList"
    effect = "Allow"
    actions = [
      "s3:ListBucket",
      "s3:GetBucketLocation"
    ]
    resources = [
      aws_s3_bucket.app_bucket.arn,
      aws_s3_bucket.llm_logs.arn,
    ]
  }

  statement {
    sid    = "AllowObjectCrud"
    effect = "Allow"
    actions = [
      "s3:GetObject",
      "s3:GetObjectVersion",
      "s3:PutObject",
      "s3:DeleteObject",
      "s3:DeleteObjectVersion"
    ]
    resources = [
      "${aws_s3_bucket.app_bucket.arn}/*",
      "${aws_s3_bucket.llm_logs.arn}/*",
    ]
  }
}

resource "aws_iam_policy" "ds2_bucket_access" {
  name        = "${var.iam_user_name}-policy"
  description = "Access to DS2 bucket ${local.bucket_name}"
  policy      = data.aws_iam_policy_document.ds2_bucket_access.json
}

resource "aws_iam_user_policy_attachment" "ds2_bucket_access" {
  user       = aws_iam_user.ds2_bucket_user.name
  policy_arn = aws_iam_policy.ds2_bucket_access.arn
}

resource "aws_iam_access_key" "ds2_bucket_user_key" {
  user = aws_iam_user.ds2_bucket_user.name
}

#########
# Time-tracker AI pipeline grants on the IAM user (mirrors prod).
# Lets `ds2-dev-bucket-user`'s keys (the ones in .env.dev) actually
# call Bedrock + Comprehend during local-dev regression testing.
#########

variable "bedrock_region" {
  description = "Region for Bedrock InvokeModel calls. Must match BEDROCK_REGION in the backend env."
  type        = string
  default     = "us-west-2"
}

data "aws_caller_identity" "current" {}

data "aws_iam_policy_document" "ds2_user_bedrock_comprehend" {
  statement {
    sid    = "BedrockInvokeClaude"
    effect = "Allow"
    actions = [
      "bedrock:InvokeModel",
      "bedrock:InvokeModelWithResponseStream",
    ]
    resources = [
      # Cross-region inference profiles (us.*) fan out to us-east-1, us-east-2, us-west-2.
      # Foundation-model ARNs are AWS-owned (no account ID); allow all regions.
      "arn:aws:bedrock:*::foundation-model/anthropic.claude-*",
      "arn:aws:bedrock:*::foundation-model/openai.gpt-6*",
      # Inference profiles are scoped to this account and region.
      "arn:aws:bedrock:${var.bedrock_region}:${data.aws_caller_identity.current.account_id}:inference-profile/us.anthropic.claude-*",
      "arn:aws:bedrock:${var.bedrock_region}:${data.aws_caller_identity.current.account_id}:inference-profile/us.openai.gpt-6*"
    ]
  }

  statement {
    sid    = "ComprehendDetectPii"
    effect = "Allow"
    actions = [
      "comprehend:DetectPiiEntities",
      "comprehend:ContainsPiiEntities",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "ds2_user_bedrock_comprehend" {
  name        = "${var.iam_user_name}-bedrock-comprehend"
  description = "Bedrock InvokeModel + Comprehend DetectPiiEntities for ${var.iam_user_name}"
  policy      = data.aws_iam_policy_document.ds2_user_bedrock_comprehend.json
}

resource "aws_iam_user_policy_attachment" "ds2_user_bedrock_comprehend" {
  user       = aws_iam_user.ds2_bucket_user.name
  policy_arn = aws_iam_policy.ds2_user_bedrock_comprehend.arn
}
