import { runCompatibilityGate } from './compatibility-gate.mjs';

await runCompatibilityGate('requests', { installedProbes: true });
