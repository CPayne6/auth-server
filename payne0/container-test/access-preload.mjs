import { readFileSync } from 'node:fs';

// The container runs the real Access verifier. This test-only preload
// substitutes only its remote certificate endpoint with a disposable JWK.
const keys = JSON.parse(readFileSync('/run/payne0-test/public-access.json', 'utf8'));
globalThis.fetch = async url => {
  if (String(url) !== 'https://rehearsal.cloudflareaccess.com/cdn-cgi/access/certs') {
    throw new Error('Unexpected fixture network request');
  }
  return Response.json(keys);
};
