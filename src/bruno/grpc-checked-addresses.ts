/**
 * The target of a gRPC channel, as the addresses that were already checked.
 *
 * Given a name, grpc-js looks it up again when it connects, and it has no option
 * to hand it a lookup, so an answer that changed in between would go unchecked.
 * Its own `ipv4:` and `ipv6:` targets take addresses, but one family each, and
 * `localhost` is often ::1 first with a server that listens on 127.0.0.1 only.
 * So this registers a scheme of its own, whose resolver returns the list as it
 * is, both families included, and never looks anything up.
 */
import { isIPv6 } from 'node:net';
import type { experimental } from '@grpc/grpc-js';

const SCHEME = 'checked';

/** What grpc-js connects to when a target names no port. */
const DEFAULT_PORT = '443';

/** Build the target. `port` is empty when the author wrote none. */
export function checkedTarget(addresses: string[], port: string): string {
  const list = addresses.map((address) => (
    `${isIPv6(address) ? `[${address}]` : address}:${port || DEFAULT_PORT}`
  ));
  return `${SCHEME}:${list.join(',')}`;
}

/** `[::1]:443` to its host and port. Reads only what `checkedTarget` wrote. */
function toEndpoint(entry: string): experimental.Endpoint {
  const colon = entry.lastIndexOf(':');
  const host = entry.slice(0, colon).replace(/^\[|\]$/g, '');
  return { addresses: [{ host, port: Number(entry.slice(colon + 1)) }] };
}

class CheckedAddressResolver implements experimental.Resolver {
  private readonly endpoints: experimental.Endpoint[];
  private reported = false;

  constructor(
    target: experimental.GrpcUri,
    private readonly listener: experimental.ResolverListener,
  ) {
    this.endpoints = target.path.split(',').map(toEndpoint);
  }

  // The list never changes, so it is reported once. The listener must not be
  // called from inside this method; that is the contract of a resolver.
  updateResolution(): void {
    if (this.reported) return;
    this.reported = true;
    process.nextTick(() => this.listener({ ok: true, value: this.endpoints }, {}, null, ''));
  }

  destroy(): void {
    this.reported = false;
  }

  /** One address, since grpc-js reads a TLS name from it when nothing else sets one. */
  static getDefaultAuthority(target: experimental.GrpcUri): string {
    return target.path.split(',')[0];
  }
}

/** Teach grpc-js the scheme. Doing it again replaces the entry with itself. */
export function registerCheckedAddresses(
  grpc: { experimental: Pick<typeof experimental, 'registerResolver'> },
): void {
  grpc.experimental.registerResolver(SCHEME, CheckedAddressResolver);
}
