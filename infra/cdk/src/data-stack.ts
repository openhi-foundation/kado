import { TABLE_KEYS } from "@kado/coordinator";
import { Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import {
  AllowedMethods,
  CachePolicy,
  Distribution,
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  Function as EdgeFunction,
  PriceClass,
  SecurityPolicyProtocol,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { S3BucketOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import {
  AttributeType,
  BillingMode,
  StreamViewType,
  Table,
  TableEncryption,
} from "aws-cdk-lib/aws-dynamodb";
import {
  BlockPublicAccess,
  Bucket,
  BucketEncryption,
} from "aws-cdk-lib/aws-s3";
import type { Construct } from "constructs";

export interface DataStackProps extends StackProps {
  /** Days to keep uploaded bundles and artifacts. */
  readonly artifactRetentionDays: number;
}

/** Days QA screenshots stay up; GitHub comments link them until then. */
export const SCREENSHOT_RETENTION_DAYS = 90;

/**
 * State that outlives the application stack. Both resources are retained when
 * the stack is removed; deleting them is a deliberate, separate step.
 */
export class DataStack extends Stack {
  public readonly table: Table;
  public readonly artifacts: Bucket;
  /** QA screenshots, published under qa/<random>/ for GitHub to show. */
  public readonly screenshots: Bucket;
  /** The CloudFront domain that serves them. */
  public readonly screenshotsDomain: string;

  public constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);

    this.table = new Table(this, "Coordinator", {
      partitionKey: {
        name: TABLE_KEYS.partitionKey,
        type: AttributeType.STRING,
      },
      sortKey: { name: TABLE_KEYS.sortKey, type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      stream: StreamViewType.NEW_IMAGE,
      timeToLiveAttribute: TABLE_KEYS.ttl,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      encryption: TableEncryption.AWS_MANAGED,
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    this.table.addGlobalSecondaryIndex({
      indexName: TABLE_KEYS.index,
      partitionKey: {
        name: TABLE_KEYS.indexPartitionKey,
        type: AttributeType.STRING,
      },
      sortKey: { name: TABLE_KEYS.indexSortKey, type: AttributeType.STRING },
    });
    this.table.addGlobalSecondaryIndex({
      indexName: TABLE_KEYS.typeIndex,
      partitionKey: {
        name: TABLE_KEYS.typeAttribute,
        type: AttributeType.STRING,
      },
      sortKey: { name: TABLE_KEYS.partitionKey, type: AttributeType.STRING },
    });

    this.artifacts = new Bucket(this, "Artifacts", {
      versioned: true,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: "expire-artifacts",
          expiration: Duration.days(props.artifactRetentionDays),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
        // Versioning keeps what expiry "deletes"; drop it on the same clock.
        {
          id: "expire-noncurrent-artifacts",
          noncurrentVersionExpiration: Duration.days(
            props.artifactRetentionDays,
          ),
          expiredObjectDeleteMarker: true,
        },
      ],
    });

    // QA screenshots: a private bucket that only CloudFront reads, through
    // origin access control. Each report's images sit under a path nobody
    // can guess (qa/<32 random hex>/), and with no list permission a wrong
    // path is a 403, never a listing. Kept with the data so the bucket
    // policy CloudFront needs lives beside the bucket.
    this.screenshots = new Bucket(this, "Screenshots", {
      versioned: true,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: "expire-screenshots",
          expiration: Duration.days(SCREENSHOT_RETENTION_DAYS),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
        {
          id: "expire-noncurrent-screenshots",
          noncurrentVersionExpiration: Duration.days(SCREENSHOT_RETENTION_DAYS),
          expiredObjectDeleteMarker: true,
        },
      ],
    });
    const origin = S3BucketOrigin.withOriginAccessControl(this.screenshots);
    const behavior = {
      origin,
      viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: AllowedMethods.ALLOW_GET_HEAD,
      cachePolicy: CachePolicy.CACHING_OPTIMIZED,
    };
    // Only qa/* is served; any other path is a 404 before the bucket.
    const notFound = new EdgeFunction(this, "ScreenshotsQaOnly", {
      runtime: FunctionRuntime.JS_2_0,
      code: FunctionCode.fromInline(
        "function handler() { return { statusCode: 404, statusDescription: 'Not Found' }; }",
      ),
    });
    const cdn = new Distribution(this, "ScreenshotsCdn", {
      comment: "Kado QA screenshots",
      priceClass: PriceClass.PRICE_CLASS_100,
      minimumProtocolVersion: SecurityPolicyProtocol.TLS_V1_2_2021,
      defaultBehavior: {
        ...behavior,
        functionAssociations: [
          { function: notFound, eventType: FunctionEventType.VIEWER_REQUEST },
        ],
      },
      additionalBehaviors: { "qa/*": behavior },
    });
    // CloudFront rejects a minimum protocol version alongside the default
    // *.cloudfront.net certificate, so the L2 construct omits it from the
    // template; CloudFront applies TLSv1 there. The prop above takes effect
    // once an alternate domain name with an ACM certificate (us-east-1) is
    // attached.
    this.screenshotsDomain = cdn.distributionDomainName;
  }
}
