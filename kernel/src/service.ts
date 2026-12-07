/**
 * What setup's "Starter services" shares with the kernel: the same starter pack, site
 * endpoints, compiler and danger scan, so a file setup writes is one the kernel would have offered.
 */
export { readCredential } from './credentials.ts'
export { loadGatewayConfig } from './gateway/config.ts'
export { measureEndpoints } from '@daemon/site-probes'
export { Facts } from './sites/facts.ts'
export { checkFile, ProposalRefused } from './watches/proposals.ts'
export { type StarterFile, starterFor } from './watches/starter.ts'
