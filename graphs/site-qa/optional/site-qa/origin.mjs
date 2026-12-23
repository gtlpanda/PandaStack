// The standalone fixture test embeds this function, so keep it free of module bindings.
export function isFixtureOrigin(url, readOrigin) {
  // A plan's origin getter is only read again after the protocol and host pass.
  return url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)
    && url.origin === readOrigin() && url.port !== ''
}
