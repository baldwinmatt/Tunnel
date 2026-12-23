import { Duration, Stack } from "aws-cdk-lib";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cloudwatchActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as iam from "aws-cdk-lib/aws-iam";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import { Construct } from "constructs";
import type { DeployConfig } from "./config.ts";

const ALARM_PERIOD = Duration.minutes(5);
/**
 * Lambda's `Errors` and the log-derived abort count are stamped independently, so an abort can land in the
 * next bucket from its error. A longer period makes that boundary case rarer for this alarm only.
 */
const BRIDGE_ERRORS_PERIOD = Duration.minutes(10);
/**
 * The error name the bridge gives a response it aborts after headers (`ResponseAborted` in
 * `lambdas/bridge/src/lambda-sink.ts`). The runtime logs it with `Invoke Error`, and Lambda counts the
 * invocation as an error, so the bridge's errors alarm subtracts these.
 */
const ABORT_ERROR_NAME = "ResponseAborted";
const BUDGET_ALERTS = [
  { notificationType: "ACTUAL", threshold: 50 },
  { notificationType: "ACTUAL", threshold: 100 },
  { notificationType: "FORECASTED", threshold: 100 },
];

export interface GuardrailsProps {
  config: DeployConfig;
  bridge: lambda.Function;
  auth: lambda.Function;
  lifecycle: lambda.Function;
}

/**
 * One SNS topic, one email address: the monthly budget and the Lambda alarms all publish to it.
 * Nothing here acts on its own; every guardrail only notifies.
 */
export class Guardrails extends Construct {
  readonly topic: sns.Topic;

  constructor(scope: Construct, id: string, props: GuardrailsProps) {
    super(scope, id);
    const topic = new sns.Topic(this, "Topic", { displayName: "guardrails", enforceSSL: true });
    this.topic = topic;
    topic.addSubscription(new subscriptions.EmailSubscription(props.config.budgetRecipient));

    this.allowServicesToPublish(topic);
    this.addBudget(topic, props.config.budgetAmountUsd);
    this.addAlarms(topic, props);
    this.addSavedQueries(props.bridge);
  }

  /** A topic policy replaces SNS's default one, so the alarm service must be allowed explicitly. */
  private allowServicesToPublish(topic: sns.Topic): void {
    const { account } = Stack.of(this);
    for (const service of ["budgets.amazonaws.com", "cloudwatch.amazonaws.com"]) {
      topic.addToResourcePolicy(
        new iam.PolicyStatement({
          principals: [new iam.ServicePrincipal(service)],
          actions: ["sns:Publish"],
          resources: [topic.topicArn],
          conditions: { StringEquals: { "aws:SourceAccount": account } },
        }),
      );
    }
  }

  private addBudget(topic: sns.Topic, amountUsd: number): void {
    new budgets.CfnBudget(this, "MonthlyCost", {
      budget: {
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: { amount: amountUsd, unit: "USD" },
        // Credits would hide real spend until they run out.
        costTypes: { includeCredit: false, includeRefund: false },
      },
      notificationsWithSubscribers: BUDGET_ALERTS.map(({ notificationType, threshold }) => ({
        notification: {
          notificationType,
          comparisonOperator: "GREATER_THAN",
          threshold,
          thresholdType: "PERCENTAGE",
        },
        subscribers: [{ subscriptionType: "SNS", address: topic.topicArn }],
      })),
    });
  }

  private addAlarms(topic: sns.Topic, props: GuardrailsProps): void {
    const alarms: Array<[string, cloudwatch.Metric | cloudwatch.MathExpression]> = [
      ["BridgeThrottles", props.bridge.metricThrottles()],
      ["BridgeErrors", this.bridgeErrorsExceptAborts(props.bridge)],
      ["AuthErrors", props.auth.metricErrors()],
      ["LifecycleErrors", props.lifecycle.metricErrors()],
    ];
    for (const [alarmId, metric] of alarms) {
      const alarm = (
        metric instanceof cloudwatch.Metric
          ? metric.with({ period: ALARM_PERIOD, statistic: "Sum" })
          : metric
      ).createAlarm(this, alarmId, {
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        // An idle Lambda emits no datapoints, which is the normal state of a personal Tunnel.
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      alarm.addAlarmAction(new cloudwatchActions.SnsAction(topic));
    }
  }

  /**
   * A response aborted after headers fails the invocation on purpose, so the Visitor sees a broken
   * transfer; that is an expected outcome, not a fault. Crashes (`Runtime.ExitError`, unhandled
   * rejections, init failures) leave no such log line and stay in the count.
   */
  private bridgeErrorsExceptAborts(bridge: lambda.Function): cloudwatch.MathExpression {
    const aborts = new logs.MetricFilter(this, "BridgeAbortedResponses", {
      logGroup: bridge.logGroup,
      filterPattern: logs.FilterPattern.allTerms("Invoke Error", ABORT_ERROR_NAME),
      metricNamespace: "Tunnel/Bridge",
      metricName: "AbortedResponses",
      metricValue: "1",
    });
    return new cloudwatch.MathExpression({
      expression: "errors - FILL(aborts, 0)",
      usingMetrics: {
        errors: bridge.metricErrors({ period: BRIDGE_ERRORS_PERIOD, statistic: "Sum" }),
        aborts: aborts.metric({ period: BRIDGE_ERRORS_PERIOD, statistic: "Sum" }),
      },
      period: BRIDGE_ERRORS_PERIOD,
    });
  }

  private addSavedQueries(bridge: lambda.Function): void {
    // Lambda's default TEXT log format prefixes each line, so the JSON is parsed out of @message.
    const parseLine =
      'parse @message /(?<line>\\{.*\\})/ | fields jsonParse(line) as r | filter r.event = "stream"';
    const streamFields =
      "fields @timestamp, r.requestId, r.tunnel, r.visitor, r.status, r.closeReason, r.durationMs";
    const queries: Array<[string, string]> = [
      [
        "tunnel/bridge-by-tunnel",
        "stats count(*) as streams, sum(r.bytes) as bytes by r.tunnel | sort streams desc",
      ],
      [
        "tunnel/bridge-by-close-reason",
        "stats count(*) as streams by r.closeReason, r.tunnel | sort streams desc",
      ],
      [
        "tunnel/bridge-slow-viewers",
        `filter r.closeReason = "slow_viewer" | ${streamFields} | sort @timestamp desc | limit 100`,
      ],
      [
        "tunnel/bridge-errors",
        `filter r.status >= 500 | ${streamFields} | sort @timestamp desc | limit 100`,
      ],
    ];
    for (const [name, queryString] of queries) {
      new logs.CfnQueryDefinition(this, name.replace(/\W/g, ""), {
        name,
        queryString: `${parseLine} | ${queryString}`,
        logGroupNames: [bridge.logGroup.logGroupName],
      });
    }
  }
}
