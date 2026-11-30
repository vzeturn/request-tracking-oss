// Layer-boundary lint (RT-0367). Deliberately NOT a style linter: the only rules are import boundaries.
//
//  1. web/src may reach into src/ only through `@shared` (src/shared.ts).
//  2. src/services (inner layer) must not import adapters: routes/, mcp/, discord/.
//  3. src/shared.ts and the modules it re-exports (progress, timeline, performanceModel) are
//     platform-free and may import only each other.
import tseslint from 'typescript-eslint';

const restrict = (patterns) => ({ 'no-restricted-imports': ['error', { patterns }] });
const msg = (group, message) => ({ group, message });

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', 'web/dist/**', '.wrangler/**', 'coverage/**', 'test-results/**', 'playwright-report/**'] },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser },
    // Existing `eslint-disable react-hooks/...` comments name a plugin we do not load; ignore them.
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: { 'react-hooks': { rules: { 'exhaustive-deps': { create: () => ({}) } } } },
  },
  {
    files: ['web/src/**/*.{ts,tsx}'],
    rules: restrict([
      msg(['**/src/**', '../**/src/*'], 'web/ may import from src/ only through the @shared alias (src/shared.ts).'),
      msg(['**/src/shared/**'], 'Use the @shared alias.'),
    ]),
  },
  {
    files: ['src/services/**/*.ts'],
    rules: restrict([
      msg(['**/routes/**', '**/mcp/**', '**/discord/**'], 'Services are the inner layer: do not import routes/, mcp/ or discord/ adapters.'),
    ]),
  },
  {
    files: ['src/shared.ts', 'src/progress.ts', 'src/timeline.ts', 'src/performanceModel.ts'],
    rules: restrict([
      msg(
        ['**/services/**', '**/routes/**', '**/mcp/**', '**/discord/**', '**/ai/**', '**/env', '**/auth', '**/index'],
        'The shared kernel must stay platform-free: no services, adapters, AI, env, auth or the app entry.',
      ),
    ]),
  },
);
