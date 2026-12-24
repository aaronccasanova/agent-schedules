export function parseHttpEndpoint(config) {
  // Check the original authority before URL normalizes alternative IPv4 spellings.
  const authority = /^https?:\/\/([^/]+)(?:\/|$)/i.exec(config.url)?.[1];

  if (!authority || authority.includes("@") || authority.endsWith(":") || config.url.length > 2_048
    || /[^!-~]|[\\?#]/.test(config.url)) {
    throw new TypeError("Invalid HTTP destination.");
  }

  const endpoint = new URL(config.url);

  if (endpoint.port === "0" || endpoint.username || endpoint.password) {
    throw new TypeError("Invalid HTTP authority.");
  }

  if (endpoint.protocol === "https:") return endpoint;

  if (config.allowInsecureLoopback !== true || !/^(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/.test(authority)) {
    throw new TypeError("Plain HTTP requires explicit permission and a literal loopback address.");
  }

  return endpoint;
}
