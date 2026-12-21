// Import this entry point from the synthetic checkout, not the outer suite.
export { coordinate } from '../../src/campaign/coordinator.ts';
export { campaignDirectory, sourceIdentity } from '../../src/campaign/identity.ts';
export { eligibility, verifySource } from '../../src/repair/eligibility.ts';
export { handleDecision } from '../../src/repair/operation.ts';
export { diff, list, status } from '../../src/repair/recovery.ts';
export { runRepair } from '../../src/repair/workflow.ts';
