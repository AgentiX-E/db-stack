/**
 * The package an extension may not import, in one place.
 *
 * Its own module rather than a constant in `ExtensionContext` because two modules need it
 * and neither may import the other: the static scanner lives in the loader, the runtime
 * guard lives beside it, and a constant shared through one of them would make the two
 * import each other. Nothing else about the name belongs here — it is a string, and the
 * rules that use it are in the modules that do.
 *
 * @module @agentix-e/db-node/extension/core-name
 */

/** The package an extension may not import to construct its own registries. */
export const CORE_PACKAGE = '@agentix-e/db-node';
