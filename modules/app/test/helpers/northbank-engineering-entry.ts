// Test-only process entry for restart, source and simulated reply regressions.
import { seedNorthbank } from '../try-diligent.ts';
import { launchNorthbank } from './northbank-launcher.ts';

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (new Set(args).size !== args.length || args.some((arg) => arg !== '--late-replacement' && arg !== '--missing-original')) {
      throw new Error('Use --late-replacement for the fictional late save or --missing-original for the unavailable original.');
    }
    const lateReplacement = args.includes('--late-replacement');
    const missingOriginal = args.includes('--missing-original');
    await launchNorthbank((install, password, morning) => seedNorthbank(install, password, { morning, missingOriginal }), lateReplacement);
  } catch (error) {
    console.error(`Northbank could not start or stop cleanly. ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
