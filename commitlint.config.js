/**
 * Commitlint configuration.
 *
 * Enforces the team commit format: `type(scope): summary (#issue)`
 * (Conventional Commits). The full description lives in the docs repository
 * CONTRIBUTING.md. Merge commits are ignored by commitlint's default ignore
 * rules, so they stay allowed. Same rules as core's commitlint.config.js.
 */
module.exports = {
  extends: ['@commitlint/config-conventional'],
  rules: {
    'type-enum': [
      2,
      'always',
      ['feat', 'fix', 'test', 'docs', 'refactor', 'style', 'chore', 'ci', 'build', 'perf'],
    ],
    // Subjects often start with a name or acronym (CLI, SonarQube, WAV).
    'subject-case': [0],
    // Bodies may hold long links, paths or command lines.
    'body-max-line-length': [0],
    'footer-max-line-length': [0],
  },
};
