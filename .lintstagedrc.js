const path = require('path');

// lint-staged passes absolute paths; convert to repo-relative first, then
// strip the package prefix so eslint receives paths relative to its cwd.
const relativeTo = (prefix) => (filenames) =>
  filenames
    .map((f) => path.relative(process.cwd(), f))
    .map((f) => (f.startsWith(`${prefix}/`) ? f.slice(prefix.length + 1) : f))
    .map((f) => `"${f}"`)
    .join(' ');

module.exports = {
  'api/**/*.ts': (filenames) =>
    `cd api && npx eslint --fix --max-warnings 0 ${relativeTo('api')(filenames)}`,
  'frontend/**/*.ts': (filenames) =>
    `cd frontend && npx eslint --fix --max-warnings 0 ${relativeTo('frontend')(filenames)}`,
  // shared/ has no eslint config of its own; format-check it with the API's
  // prettier so staged changes there are still gated.
  'shared/**/*.ts': (filenames) =>
    `cd api && npx prettier --check ${filenames
      .map((f) => `"${path.relative(path.join(process.cwd(), 'api'), f)}"`)
      .join(' ')}`,
  'contracts/**/*.rs': ['cd contracts && cargo fmt --check'],
};
