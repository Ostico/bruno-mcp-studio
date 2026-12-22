import type { RootChain } from './collection-roots.js';
import type { YamlAuth, YamlRequest } from './types.js';

/**
 * The auth block a request ends up with, `inherit` followed to the root that
 * answers it. Undefined when there is none, and for a bare mode with no
 * configuration of its own.
 *
 * Whichever block is the request's target declares its auth: a gRPC or WebSocket
 * request has no http block, and reading only that one would miss theirs.
 */
export function effectiveAuth(
  yaml: YamlRequest,
  rootChain?: RootChain,
): Exclude<YamlAuth, 'inherit'> | undefined {
  const declared = yaml.http?.auth ?? yaml.grpc?.auth ?? yaml.websocket?.auth;
  const mode = typeof declared === 'string' ? declared : declared?.type;
  const effective = mode === 'inherit' ? rootChain?.auth : declared;
  return typeof effective === 'object' ? effective : undefined;
}
