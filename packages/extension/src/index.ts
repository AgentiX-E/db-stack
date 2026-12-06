/** Minimal extension registry surface: names bound to opaque payloads. */
export interface ExtensionRegistry<T = unknown> {
  register(name: string, extension: T): void;
  resolve(name: string): T | undefined;
  list(): readonly string[];
}
