/**
 * AWS Signature v4: the credential is a signature over the request itself.
 *
 * That makes it the last thing to happen before a send. The method, the URL, every
 * header and the exact bytes of the body are signed, so a cookie or a script's
 * change that came later would make the server refuse it. For the same reason a
 * signature is good for one send: each redirect needs its own.
 */
import aws4 from 'aws4';
import type { YamlAuth } from './types.js';

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  /** Empty when the file leaves it out: the host then names it, as `sqs.eu-west-1.amazonaws.com` does. */
  service: string;
  region: string;
}

/** The credentials an `awsv4` block holds, or undefined when it has none to sign with. */
export function awsCredentials(
  auth: Exclude<YamlAuth, 'inherit'>,
  subst: (value: string) => string,
  warnings: string[],
): AwsCredentials | undefined {
  const unusable: string[] = [];
  // No AWS value holds a line break or a space at either end, so one there came
  // with a paste. One inside would make fetch quote the whole header in its error.
  const field = (name: string): string => {
    const value = subst(String(auth[name] ?? '')).trim();
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(value)) unusable.push(name);
    return value;
  };
  const credentials: AwsCredentials = {
    accessKeyId: field('accessKeyId'),
    secretAccessKey: field('secretAccessKey'),
    sessionToken: field('sessionToken'),
    service: field('service'),
    region: field('region'),
  };
  const usable = credentials.accessKeyId !== '' && credentials.secretAccessKey !== '';
  // A collection is a file somebody else may have written, and a profile holds the
  // keys of whoever runs it.
  if (field('profileName') !== '') {
    warnings.push(
      'awsv4 auth names an AWS profile, and this server does not read the AWS configuration of the machine. '
        + (usable ? 'The keys in the file were used.' : 'Set accessKeyId and secretAccessKey from run-level variables.'),
    );
  }
  if (unusable.length > 0) {
    warnings.push(`awsv4 auth has a line break or control character in ${unusable.join(', ')}; the request was sent without a signature`);
    return undefined;
  }
  if (!usable) {
    warnings.push('awsv4 auth has no accessKeyId or no secretAccessKey; the request was sent without a signature');
    return undefined;
  }
  return credentials;
}

/** Says when neither the file nor the host tells which service or region the signature is for. */
export function awsScopeWarnings(url: string, credentials: AwsCredentials): string[] {
  const { hostname } = new URL(url);
  const { service } = new aws4.RequestSigner({ host: hostname, service: credentials.service }, credentials);
  const warnings: string[] = [];
  if (service === '') {
    warnings.push('awsv4 auth has no service and the host does not name one, so the server will refuse the signature');
  }
  // An amazonaws.com host with no region in it is a global service, signed as us-east-1.
  if (credentials.region === '' && !/\.amazonaws\.com(\.cn)?$/.test(hostname)) {
    warnings.push('awsv4 auth has no region and the host does not name one; the request was signed for us-east-1');
  }
  return warnings;
}

/**
 * The URL with every character escaped that aws4 would escape on its own.
 *
 * A URL may carry `[`, `]` or `|` as they are. aws4 escapes them only in what it
 * signs, and spoils an escaped `%2F` as it does, so the server would see another
 * request than the one signed. Escaped here, they are signed and sent alike.
 */
function signableUrl(url: string): string {
  const { origin, pathname, search } = new URL(url);
  return origin + (pathname + search)
    .replace(/%(?![0-9a-f]{2})/gi, '%25')
    .replace(/[^0-9A-Za-z;,/?:@&=+$\-_.!~*'()#%]/g, encodeURIComponent);
}

/** What to fetch: the same request with its signature added. `options` stays as it was. */
export async function signAwsRequest(
  url: string,
  options: RequestInit,
  credentials: AwsCredentials,
): Promise<[url: string, options: RequestInit]> {
  const sentUrl = signableUrl(url);
  const { host, pathname, search } = new URL(sentUrl);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.headers as Record<string, string>)) {
    headers[name.toLowerCase()] = value;
  }
  // fetch sends the host of the URL, whatever the file says.
  delete headers.host;

  // A form gets its boundary when it is turned into bytes, so that happens here
  // rather than inside fetch, with the content type fetch would have given it. Bytes
  // of no known type are named as such, or aws4 would call them a form.
  let body: Buffer | undefined;
  if (options.body !== undefined && options.body !== null) {
    const encoded = new Response(options.body);
    body = Buffer.from(await encoded.arrayBuffer());
    headers['content-type'] ??= encoded.headers.get('content-type') ?? 'application/octet-stream';
  }

  const request = {
    method: options.method,
    host,
    path: pathname + search,
    headers,
    body,
    service: credentials.service,
    region: credentials.region,
    // fetch works out the first and may add to the second.
    extraHeadersToIgnore: { 'content-length': true, 'accept-encoding': true },
  };
  // Lower-case names above tell the caller's headers from the two added here, which
  // fetch sends on its own.
  const { Host: _host, 'Content-Length': _length, ...signed } = aws4.sign(request, credentials).headers ?? {};
  return [sentUrl, { ...options, headers: signed as Record<string, string>, ...(body ? { body: new Uint8Array(body) } : {}) }];
}
