# `@kado/infra`

AWS CDK application that deploys Kado into your AWS account across three stacks:

- **`kado-data`:** DynamoDB table, S3 artifacts bucket, and CloudFront-backed QA screenshots bucket.
- **`kado-app`:** API Gateway, Lambda functions, SQS queues, Secrets Manager secrets, and CloudWatch alarms.
- **`kado-worker`:** Optional VPC, ECS Fargate worker cluster, EFS, Squid egress proxy, and Route 53 DNS Firewall.

## Development

```bash
bun run test
bun run build
```

See [docs/self-hosting.md](../../docs/self-hosting.md) for deployment prerequisites and context flags.
