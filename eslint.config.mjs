// Lint configuration for `npm run lint`, which CI runs on every pull request.
//
// One rule is an error: no-undef, a name that is used but never declared or
// imported. A missing helper of that kind stopped the publish workflow in
// December 2026 while every test passed, because no test reached the line.
//
// The rule set is kept this small on purpose. Add a rule only when it reports
// real defects in this repository.
import globals from 'globals';

const noUndef = { 'no-undef': 'error' };

export default [
  {
    // Generated files, data and third-party bundles are not linted.
    ignores: [
      'node_modules/**',
      'cache/**',
      'data/**',
      'Linear_Transformation_Lab/**',
    ],
  },
  {
    // ES modules run by Node: the producers, the build, the tools and the tests.
    files: ['**/*.js', '**/*.mjs'],
    ignores: ['workers/**'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: globals.node },
    rules: noUndef,
  },
  {
    // Cloudflare Worker modules run on Cloudflare, not in Node: no process, Buffer or require.
    files: ['workers/**/*.js', 'workers/**/*.mjs'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: globals.serviceworker },
    rules: noUndef,
  },
  {
    // CommonJS scripts run by Node.
    files: ['**/*.cjs'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs', globals: globals.node },
    rules: noUndef,
  },
  {
    // Scripts that run in a web page, not in Node.
    files: ['bubble-game.js', 'seongsigan/**/*.js', 'voice-hotkey/**/*.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: globals.browser },
    rules: noUndef,
  },
  {
    // Only rule violations are reported. An eslint-disable comment for a rule that is not enabled here is not one.
    linterOptions: { reportUnusedDisableDirectives: 'off' },
  },
];
