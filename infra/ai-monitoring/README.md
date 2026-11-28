# DS2 AI monitoring

This standalone Terraform root creates the DS2-AI dashboard, four CloudWatch alarms, an SNS topic and an email subscription in the selected region. Use a separate state per environment. The mailbox is sensitive and is stored in Terraform state.

**Operator step requiring Jon’s approval.** Review the target account, region, backend for state, plan and subscription recipient with Jon before applying. Configure the approved runtime to forward one raw JSON line per stdout event to CloudWatch Logs in that region. Enable `METRICS_EMF=on` on the backend. Keep scheduled automations enabled on at least one running instance for the daily cohort gauges.

From this directory, an authorized operator runs the following commands with their normal AWS identity. Supply `region` and `alarm_email` at the plan prompts.

```sh
terraform init
terraform plan -out=monitoring.plan
terraform apply monitoring.plan
```

The recipient must confirm the SNS subscription. After traffic and the next 00:10 UTC rollup, check the DS2/AI namespace, the dashboard and alarm history. A quiet or disabled emitter can produce missing data. The alarms treat missing data as non-breaching. Protect the saved plan and state with the same access controls as the deployment backend. See the [operator runbook](../../docs/platform/ai-monitoring-runbook.md).
