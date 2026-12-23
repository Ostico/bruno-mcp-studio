/**
 * The resolver that hands grpc-js the addresses that were checked.
 *
 * It is created here by grpc-js itself, from its registry. That a call reaches a
 * server through it is covered by the integration suite.
 */
import * as grpc from '@grpc/grpc-js';
import { checkedTarget, registerCheckedAddresses } from '../../../src/bruno/grpc-checked-addresses.js';

const { createResolver } = grpc.experimental;
const nextTick = () => new Promise<void>((resolve) => { process.nextTick(resolve); });

/** `checked:rest` as grpc-js splits it. */
function uri(target: string): grpc.experimental.GrpcUri {
  const colon = target.indexOf(':');
  return { scheme: target.slice(0, colon), path: target.slice(colon + 1) };
}

beforeAll(() => registerCheckedAddresses(grpc));

it('reports every address with its port, both families, in order', async () => {
  const listener = jest.fn();
  const target = checkedTarget(['::1', '127.0.0.1', '2001:db8::2'], '50051');
  createResolver(uri(target), listener, {}).updateResolution();

  expect(listener).not.toHaveBeenCalled();
  await nextTick();
  expect(listener).toHaveBeenCalledTimes(1);
  expect(listener).toHaveBeenCalledWith(
    {
      ok: true,
      value: [
        { addresses: [{ host: '::1', port: 50051 }] },
        { addresses: [{ host: '127.0.0.1', port: 50051 }] },
        { addresses: [{ host: '2001:db8::2', port: 50051 }] },
      ],
    },
    {},
    null,
    '',
  );
});

it('reports once, and again only after it was destroyed', async () => {
  const listener = jest.fn();
  const resolver = createResolver(uri(checkedTarget(['127.0.0.1'], '1')), listener, {});
  resolver.updateResolution();
  resolver.updateResolution();
  await nextTick();
  expect(listener).toHaveBeenCalledTimes(1);

  resolver.destroy();
  resolver.updateResolution();
  await nextTick();
  expect(listener).toHaveBeenCalledTimes(2);
});

it('uses 443 when the target names no port, as grpc-js does', () => {
  expect(checkedTarget(['127.0.0.1', '::1'], '')).toBe('checked:127.0.0.1:443,[::1]:443');
});

it('gives one address as the authority of a list', () => {
  const channel = new grpc.Channel(
    checkedTarget(['::1', '127.0.0.1'], '50051'),
    grpc.credentials.createInsecure(),
    {},
  );
  expect(channel.getTarget()).toBe('checked:[::1]:50051,127.0.0.1:50051');
  channel.close();

  const registered = jest.fn();
  registerCheckedAddresses({ experimental: { registerResolver: registered } });
  const [scheme, resolver] = registered.mock.calls[0];
  expect(scheme).toBe('checked');
  expect(resolver.getDefaultAuthority(uri('checked:[::1]:50051,127.0.0.1:50051'))).toBe('[::1]:50051');
});
