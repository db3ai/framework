import { runCompatibilityGate } from './compatibility-gate.mjs';

await runCompatibilityGate('auth', { installedProbes: true });
