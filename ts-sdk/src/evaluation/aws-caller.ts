/**
 * The production {@link AwsCaller}, over the AWS SDK v3 clients (spec/evaluation/api.md V-65).
 */

import * as dataPlane from '@aws-sdk/client-bedrock-agentcore'
import * as controlPlane from '@aws-sdk/client-bedrock-agentcore-control'
import * as logs from '@aws-sdk/client-cloudwatch-logs'
import type { BedrockAgentCoreClientConfig } from '@aws-sdk/client-bedrock-agentcore'
import type { AwsCredentialIdentityProvider, UserAgent } from '@aws-sdk/types'

import { ENDPOINT_OVERRIDE_ENV, getDataPlaneEndpoint } from '../_utils/endpoints.js'
import { SDK_VERSION } from '../_utils/version.js'
import { CONSTANTS } from './constants.js'
import { EvaluationError } from './errors.js'
import type { AwsCaller, AwsService } from './dependencies.js'

/**
 * Options for {@link AwsSdkCaller}.
 */
export interface AwsSdkCallerOptions {
  /**
   * AWS region. Defaults to `AWS_REGION`, then `us-west-2`.
   */
  region?: string

  /**
   * Credentials for every client. Defaults to the AWS SDK's credential chain.
   */
  credentialsProvider?: AwsCredentialIdentityProvider

  /**
   * Extra configuration passed to every AWS SDK client.
   */
  clientConfig?: Partial<BedrockAgentCoreClientConfig>
}

/**
 * The AWS SDK package of each service, whose `${operation}Command` exports are what {@link AwsSdkCaller} sends.
 */
export const SERVICE_PACKAGES: Record<AwsService, Record<string, unknown>> = { dataPlane, controlPlane, logs }

/**
 * Base class of every error each service's package raises for a service response, modeled or not.
 */
const SERVICE_EXCEPTIONS: Record<AwsService, abstract new (...args: never[]) => Error> = {
  dataPlane: dataPlane.BedrockAgentCoreServiceException,
  controlPlane: controlPlane.BedrockAgentCoreControlServiceException,
  logs: logs.CloudWatchLogsServiceException,
}

interface SdkClient {
  send(command: unknown): Promise<Record<string, unknown>>
}

type CommandClass = new (input: Record<string, unknown>) => unknown

/**
 * Calls AgentCore data-plane, control-plane and CloudWatch Logs operations through one AWS SDK client per service.
 */
export class AwsSdkCaller implements AwsCaller {
  private readonly _clients: Record<AwsService, SdkClient>

  readonly region: string

  /**
   * @param options - Region, credentials and client configuration
   */
  constructor(options: AwsSdkCallerOptions = {}) {
    this.region = options.region ?? process.env.AWS_REGION ?? CONSTANTS.defaultRegion
    const config = {
      region: this.region,
      ...(options.credentialsProvider && { credentials: options.credentialsProvider }),
      ...options.clientConfig,
    }
    this._clients = {
      dataPlane: new dataPlane.BedrockAgentCoreClient({
        ...(process.env[ENDPOINT_OVERRIDE_ENV] && { endpoint: getDataPlaneEndpoint(this.region) }),
        ...config,
      }) as unknown as SdkClient,
      controlPlane: new controlPlane.BedrockAgentCoreControlClient(config) as unknown as SdkClient,
      logs: new logs.CloudWatchLogsClient(config as logs.CloudWatchLogsClientConfig) as unknown as SdkClient,
    }
  }

  /**
   * Sends `${operation}Command` to the service's client.
   *
   * @param service - Which service the operation belongs to
   * @param operation - The service-model operation name, such as `StartBatchEvaluation`
   * @param params - The operation's input
   * @returns The response without `$metadata`
   */
  async call(
    service: AwsService,
    operation: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const Command = SERVICE_PACKAGES[service][`${operation}Command`]
    if (typeof Command !== 'function') {
      throw new EvaluationError('InvalidArgument', `Unknown ${service} operation: ${operation}`)
    }
    let response: Record<string, unknown>
    try {
      response = await this._clients[service].send(new (Command as CommandClass)(params))
    } catch (err) {
      if (err instanceof SERVICE_EXCEPTIONS[service]) {
        throw new EvaluationError('ServiceError', err.message, { code: err.name, cause: err })
      }
      throw err
    }
    const { $metadata: _metadata, ...result } = response
    return result
  }
}

/**
 * The user-agent pairs Evaluation's public clients add: the SDK version, and the integration source when it has
 * any of the allowed characters left after cleaning.
 *
 * @param integrationSource - Name of the integration making the calls
 * @returns `customUserAgent` for the AWS SDK clients
 */
export function evaluationUserAgent(integrationSource?: string): UserAgent {
  const userAgent: UserAgent = [['bedrock-agentcore', SDK_VERSION]]
  const source = integrationSource?.toLowerCase().replace(/[^a-z0-9_-]/g, '') ?? ''
  if (source) userAgent.push(['integration_source', source])
  return userAgent
}
