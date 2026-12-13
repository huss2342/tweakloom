import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  workers: 1,
  timeout: 60_000,
  reporter: 'list',
  outputDir: '../../.workbench/workbench-tests',
  use: {
    viewport: { width: 1440, height: 940 },
    headless: true,
  },
});
