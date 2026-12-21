/**
 * AgentCore Gateway tool naming: the gateway exposes each target tool as `${target_name}___${tool_name}`
 * (three underscores), and passes that prefixed name to Lambda targets.
 * https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-tool-naming.html
 */
export const GATEWAY_TOOL_DELIMITER = "___";

/** `target___get_customer_history` -> `get_customer_history`; an unprefixed name is returned unchanged. */
export const stripGatewayPrefix = (name: string): string => {
  const i = name.indexOf(GATEWAY_TOOL_DELIMITER);
  return i < 0 ? name : name.slice(i + GATEWAY_TOOL_DELIMITER.length);
};

/** True if `name` is `tool` itself or `tool` behind any gateway target prefix. */
export const matchesTool = (name: string, tool: string): boolean => stripGatewayPrefix(name) === tool;
