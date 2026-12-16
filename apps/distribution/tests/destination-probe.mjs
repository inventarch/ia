/**
 * Opens one registry in its own process, which is what Node's environment proxy and extra certificate authorities need:
 * both are read when the process starts. The scenario is JSON in the first argument; the outcome is one JSON line.
 */
import { createDestinationPolicy, openRegistry, registryChooser } from '../dist/registry.js';

const { url, root, flag, home, answers = {}, offline = false } = JSON.parse(process.argv[2]);
const asked = [],
  pinned = [],
  real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  pinned.push(init?.dispatcher !== undefined);
  // A public address is never really contacted: the transport stops here and answers for it.
  return offline && init?.dispatcher !== undefined
    ? Promise.resolve(new Response(JSON.stringify({ format: 'ia.registry.v1', name: 'Offline' })))
    : real(input, init);
};
const destination = createDestinationPolicy({
  env: process.env,
  home,
  flag,
  resolve: async (host) => {
    asked.push(host);
    const answer = (answers[host] ?? [])[asked.filter((name) => name === host).length - 1] ?? answers[host]?.at(-1);
    if (answer === undefined)
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND', hostname: host });
    return answer.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  },
});
let outcome;
try {
  const base =
    root === undefined
      ? { kind: 'https', url }
      : registryChooser({ root, env: process.env, home, cwd: root })('acme/x').base;
  outcome = { name: (await openRegistry(base, { destination })).info.name };
} catch (error) {
  outcome = { code: error.code, message: error.message };
}
console.log(JSON.stringify({ ...outcome, asked, pinned }));
