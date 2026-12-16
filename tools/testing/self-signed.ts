import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const der = (tag: number, ...parts: readonly Uint8Array[]): Buffer => {
  const body = Buffer.concat(parts),
    size = body.length;
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
};
const sequence = (...parts: readonly Uint8Array[]): Buffer => der(0x30, ...parts);
const hex = (value: string): Buffer => Buffer.from(value, 'hex');
/** `YYMMDDHHMMSSZ`, `days` from now. */
const time = (days: number): Buffer =>
  der(
    0x17,
    Buffer.from(
      `${new Date(Date.now() + days * 86_400_000)
        .toISOString()
        .replace(/[-:T]|\..*$/g, '')
        .slice(2)}Z`,
    ),
  );
/**
 * A throwaway key and a self-signed certificate for DNS `names`, made in memory so no key is committed and no openssl
 * executable is needed. A process trusts it by naming the certificate in NODE_EXTRA_CA_CERTS.
 */
export function selfSigned(...names: readonly string[]): { readonly key: string; readonly cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' }),
    algorithm = sequence(hex('06082a8648ce3d040302')), // ecdsa-with-SHA256
    subject = sequence(der(0x31, sequence(hex('0603550403'), der(0x0c, Buffer.from(names[0]!))))), // CN
    alternatives = sequence(...names.map((name) => der(0x82, Buffer.from(name))));
  const body = sequence(
    der(0xa0, hex('020102')), // version 3
    der(0x02, Buffer.concat([hex('01'), randomBytes(8)])),
    algorithm,
    subject,
    sequence(time(-1), time(2)),
    subject,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, sequence(sequence(hex('0603551d11'), der(0x04, alternatives)))), // subjectAltName
  );
  const certificate = sequence(body, algorithm, der(0x03, hex('00'), sign('sha256', body, privateKey)));
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64').replace(/.{64}(?!$)/g, '$&\n')}\n-----END CERTIFICATE-----\n`,
  };
}
