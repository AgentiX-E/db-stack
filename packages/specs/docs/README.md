# db-specs

Type-only contract layer. Every declaration is a `type` or `interface`; there are no imports, no runtime values and no implementation dependencies.

Consumers re-export these declarations through their own `src/specs.ts`.
