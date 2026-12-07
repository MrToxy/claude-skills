# Gate recipes the factory runs against this repo (setup, typecheck, lint, test), from the repo root.
# The only TypeScript package is factory/; see factory/justfile for its own recipes.

setup:
    cd factory && pnpm install --frozen-lockfile

typecheck:
    cd factory && pnpm exec tsc --noEmit

# The factory's ast-grep convention rules, frozen by a run into .factory/conventions/. No-op outside a run.
lint:
    test ! -f .factory/conventions/sgconfig.yml || factory/node_modules/.bin/ast-grep scan --config .factory/conventions/sgconfig.yml

test:
    cd factory && node --import tsx --test src/*.test.ts
