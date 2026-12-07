/**
 * Runtime seam for the guest proxy's HTTP client. The host build inlines this module, because
 * an installed plugin bundle has no node_modules of its own in which `undici` could resolve.
 */
export { Agent, ProxyAgent, fetch as undiciFetch } from 'undici'
